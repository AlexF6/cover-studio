use std::f32::consts::PI;
use std::fs::File;
use std::io::Write;
use std::path::Path;

/// Escribe muestras mono o estéreo en un archivo WAV PCM 16-bit estándar.
pub fn write_wav_pcm16(path: &Path, samples: &[f32], sample_rate_hz: u32, channels: u16) -> Result<(), String> {
    let ch = channels.max(1);
    let data_bytes = (samples.len() * 2) as u32;
    let riff_size = 36 + data_bytes;
    let byte_rate = sample_rate_hz * (ch as u32) * 2;
    let block_align = ch * 2;

    let mut file = File::create(path).map_err(|e| format!("Error creando WAV: {}", e))?;
    let mut header = Vec::with_capacity(44);
    header.extend_from_slice(b"RIFF");
    header.extend_from_slice(&riff_size.to_le_bytes());
    header.extend_from_slice(b"WAVE");
    header.extend_from_slice(b"fmt ");
    header.extend_from_slice(&16u32.to_le_bytes());
    header.extend_from_slice(&1u16.to_le_bytes()); // PCM
    header.extend_from_slice(&ch.to_le_bytes());
    header.extend_from_slice(&sample_rate_hz.to_le_bytes());
    header.extend_from_slice(&byte_rate.to_le_bytes());
    header.extend_from_slice(&block_align.to_le_bytes());
    header.extend_from_slice(&16u16.to_le_bytes());
    header.extend_from_slice(b"data");
    header.extend_from_slice(&data_bytes.to_le_bytes());

    file.write_all(&header)
        .map_err(|e| format!("Error escribiendo cabecera WAV: {}", e))?;

    let mut pcm = Vec::with_capacity(samples.len() * 2);
    for &s in samples {
        let clamped = s.clamp(-1.0, 1.0);
        let q = (clamped * 32767.0).round() as i16;
        pcm.extend_from_slice(&q.to_le_bytes());
    }
    file.write_all(&pcm)
        .map_err(|e| format!("Error escribiendo datos WAV: {}", e))?;
    Ok(())
}

/// Filtro Biquad de segundo orden para EQ paramétrico, paso-alto y paso-bajo en tiempo real.
#[derive(Debug, Clone)]
pub struct BiquadFilter {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    z1: f32,
    z2: f32,
}

impl BiquadFilter {
    pub fn high_pass(sample_rate: f32, cutoff_hz: f32, q: f32) -> Self {
        let w0 = 2.0 * PI * (cutoff_hz / sample_rate.max(1.0));
        let alpha = w0.sin() / (2.0 * q.max(0.1));
        let cos_w0 = w0.cos();
        let a0 = 1.0 + alpha;
        Self {
            b0: ((1.0 + cos_w0) * 0.5) / a0,
            b1: -(1.0 + cos_w0) / a0,
            b2: ((1.0 + cos_w0) * 0.5) / a0,
            a1: (-2.0 * cos_w0) / a0,
            a2: (1.0 - alpha) / a0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    pub fn low_pass(sample_rate: f32, cutoff_hz: f32, q: f32) -> Self {
        let w0 = 2.0 * PI * (cutoff_hz / sample_rate.max(1.0));
        let alpha = w0.sin() / (2.0 * q.max(0.1));
        let cos_w0 = w0.cos();
        let a0 = 1.0 + alpha;
        Self {
            b0: ((1.0 - cos_w0) * 0.5) / a0,
            b1: (1.0 - cos_w0) / a0,
            b2: ((1.0 - cos_w0) * 0.5) / a0,
            a1: (-2.0 * cos_w0) / a0,
            a2: (1.0 - alpha) / a0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    pub fn process_sample(&mut self, x: f32) -> f32 {
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y
    }
}

/// Noise Gate + Compresor + Limitador suave para cadena de Voz y Guitarra en tiempo real.
#[derive(Debug, Clone)]
pub struct ChannelStripDsp {
    pub gate_threshold: f32,
    pub comp_threshold: f32,
    pub comp_ratio: f32,
    pub makeup_gain: f32,
    env: f32,
    hpf: BiquadFilter,
}

impl ChannelStripDsp {
    pub fn new(sample_rate: f32, gate_threshold: f32, comp_threshold: f32, comp_ratio: f32) -> Self {
        Self {
            gate_threshold,
            comp_threshold,
            comp_ratio: comp_ratio.max(1.0),
            makeup_gain: 1.0,
            env: 0.0,
            hpf: BiquadFilter::high_pass(sample_rate, 75.0, 0.707),
        }
    }

    pub fn process_buffer(&mut self, samples: &mut [f32]) {
        for s in samples.iter_mut() {
            let clean = self.hpf.process_sample(*s);
            let abs = clean.abs();
            let coeff = if abs > self.env { 0.08 } else { 0.004 };
            self.env += coeff * (abs - self.env);

            if self.env < self.gate_threshold {
                *s = clean * 0.12;
                continue;
            }

            let gain_comp = if self.env > self.comp_threshold {
                let over = self.env / self.comp_threshold;
                over.powf((1.0 / self.comp_ratio) - 1.0)
            } else {
                1.0
            };

            // Limitador tanh suave para evitar clipping digital
            *s = (clean * gain_comp * self.makeup_gain).tanh();
        }
    }
}

/// Time-Stretch por WSOLA (Waveform Similarity Overlap-Add) preservando forma de onda.
pub fn time_stretch_wsola(samples: &[f32], sample_rate_hz: u32, speed_ratio: f32) -> Vec<f32> {
    if samples.is_empty() || (speed_ratio - 1.0).abs() < 0.005 {
        return samples.to_vec();
    }
    let ratio = speed_ratio.clamp(0.5, 2.0) as f64;
    let win_len = ((sample_rate_hz as f64 * 0.045) as usize).max(256);
    let win_even = win_len + (win_len % 2);
    let syn_hop = win_even / 2;
    let ana_hop = (syn_hop as f64 * ratio).round().max(1.0) as usize;
    let search_radius = (syn_hop / 3).max(16);

    let hann: Vec<f32> = (0..win_even)
        .map(|i| 0.5 * (1.0 - (2.0 * PI * i as f32 / (win_even - 1) as f32).cos()))
        .collect();

    let out_len = ((samples.len() as f64) / ratio).ceil() as usize + win_even;
    let mut out = vec![0.0f32; out_len];
    let mut norm = vec![0.0f32; out_len];

    let mut in_pos = 0usize;
    let mut out_pos = 0usize;

    while in_pos + win_even < samples.len() && out_pos + win_even < out_len {
        let mut best_offset = 0isize;
        if out_pos > 0 {
            let mut best_corr = f32::NEG_INFINITY;
            let lo = -(search_radius as isize);
            let hi = search_radius as isize;
            for delta in lo..=hi {
                let cand = in_pos as isize + delta;
                if cand < 0 || (cand as usize + syn_hop) >= samples.len() {
                    continue;
                }
                let c_idx = cand as usize;
                let mut dot = 0.0f32;
                for k in 0..syn_hop {
                    dot += out[out_pos + k] * samples[c_idx + k];
                }
                if dot > best_corr {
                    best_corr = dot;
                    best_offset = delta;
                }
            }
        }

        let aligned_in = (in_pos as isize + best_offset).max(0) as usize;
        if aligned_in + win_even >= samples.len() {
            break;
        }
        for k in 0..win_even {
            let w = hann[k];
            out[out_pos + k] += samples[aligned_in + k] * w;
            norm[out_pos + k] += w;
        }

        in_pos += ana_hop;
        out_pos += syn_hop;
    }

    for (o, &n) in out.iter_mut().zip(norm.iter()) {
        if n > 1e-4 {
            *o /= n;
        }
    }
    let final_len = ((samples.len() as f64) / ratio).round() as usize;
    out.truncate(final_len.min(out.len()));
    out
}

/// Transpone el tono de la señal en semitonos sin cambiar su duración:
/// combina Time-Stretch WSOLA + re-muestreo cúbico/lineal.
pub fn pitch_shift_semitones(samples: &[f32], sample_rate_hz: u32, semitones: i8) -> Vec<f32> {
    if samples.is_empty() || semitones == 0 {
        return samples.to_vec();
    }
    let pitch_factor = 2.0f64.powf(semitones as f64 / 12.0);
    // Para subir pitch manteniendo duración: estirar por 1/pitch_factor y luego resamplear acelerando por pitch_factor
    let stretched = time_stretch_wsola(samples, sample_rate_hz, (1.0 / pitch_factor) as f32);
    let target_len = samples.len();
    let mut shifted = Vec::with_capacity(target_len);

    for i in 0..target_len {
        let src_pos = (i as f64) * pitch_factor;
        let idx = src_pos.floor() as usize;
        let frac = (src_pos - idx as f64) as f32;
        if idx + 1 < stretched.len() {
            let s0 = stretched[idx];
            let s1 = stretched[idx + 1];
            shifted.push(s0 + (s1 - s0) * frac);
        } else if idx < stretched.len() {
            shifted.push(stretched[idx]);
        } else {
            shifted.push(0.0);
        }
    }

    shifted
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::analyzer::{analyze_mono_audio, read_wav_mono};

    #[test]
    fn pitch_shifts_440hz_up_two_semitones_preserving_duration() {
        let sr = 22_050;
        let len = sr; // 1 segundo
        let a4: Vec<f32> = (0..len)
            .map(|i| (2.0 * PI * 440.0 * i as f32 / sr as f32).sin() * 0.5)
            .collect();

        let b4 = pitch_shift_semitones(&a4, sr, 2);
        assert_eq!(b4.len(), a4.len());

        let analysis = analyze_mono_audio(&b4, sr);
        // A4 (69) + 2 st = B4 (71)
        assert!(
            analysis.notes.iter().any(|n| n.midi == 71),
            "expected B4 (71), got {:?}",
            analysis.notes
        );
    }

    #[test]
    fn writes_and_reads_back_pcm16_wav_roundtrip() {
        let dir = std::env::temp_dir();
        let path = dir.join("cover_studio_dsp_roundtrip_test.wav");
        let sig: Vec<f32> = (0..1000).map(|i| (i as f32 * 0.02).sin() * 0.5).collect();
        write_wav_pcm16(&path, &sig, 22_050, 1).expect("write wav");
        let (sr, read_back) = read_wav_mono(&path).expect("read wav");
        let _ = std::fs::remove_file(&path);
        assert_eq!(sr, 22_050);
        assert_eq!(read_back.len(), sig.len());
    }
}
