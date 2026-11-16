use std::f32::consts::PI;
use std::fs::File;
use std::io::Read;
use std::path::Path;

use crate::dsp::BiquadFilter;

const NOTE_NAMES: [&str; 12] = [
    "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B",
];

#[derive(Debug, Clone, PartialEq)]
pub struct ChordSegment {
    pub start_sec: f64,
    pub end_sec: f64,
    pub chord: String,
    pub confidence: f32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct NoteEvent {
    pub start_sec: f64,
    pub end_sec: f64,
    pub midi: u8,
    pub note_name: String,
    pub confidence: f32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TrackAnalysisResult {
    pub duration_sec: f64,
    pub sample_rate_hz: u32,
    pub bpm: f32,
    pub detected_key: String,
    pub waveform_peaks: Vec<f32>,
    pub chords: Vec<ChordSegment>,
    pub notes: Vec<NoteEvent>,
}

/// Lee un archivo WAV PCM (16-bit o 32-bit float) y devuelve muestras mono normalizadas [-1.0, 1.0].
pub fn read_wav_mono(path: &Path) -> Result<(u32, Vec<f32>), String> {
    let mut file = File::open(path).map_err(|e| format!("No se pudo abrir WAV: {}", e))?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .map_err(|e| format!("Error leyendo WAV: {}", e))?;

    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(String::from("El archivo no es un contenedor RIFF/WAVE válido."));
    }

    let mut pos = 12usize;
    let mut audio_format = 1u16;
    let mut channels = 1u16;
    let mut sample_rate = 22050u32;
    let mut bits_per_sample = 16u16;
    let mut data_slice: Option<&[u8]> = None;

    while pos + 8 <= bytes.len() {
        let chunk_id = &bytes[pos..pos + 4];
        let chunk_size = u32::from_le_bytes([
            bytes[pos + 4],
            bytes[pos + 5],
            bytes[pos + 6],
            bytes[pos + 7],
        ]) as usize;
        let payload_start = pos + 8;
        let payload_end = payload_start.saturating_add(chunk_size).min(bytes.len());

        if chunk_id == b"fmt " && payload_end - payload_start >= 16 {
            let f = &bytes[payload_start..payload_end];
            audio_format = u16::from_le_bytes([f[0], f[1]]);
            channels = u16::from_le_bytes([f[2], f[3]]).max(1);
            sample_rate = u32::from_le_bytes([f[4], f[5], f[6], f[7]]).max(1);
            bits_per_sample = u16::from_le_bytes([f[14], f[15]]);
        } else if chunk_id == b"data" {
            data_slice = Some(&bytes[payload_start..payload_end]);
            break;
        }

        let padded = chunk_size + (chunk_size % 2);
        pos = payload_start.saturating_add(padded);
    }

    let raw = data_slice.ok_or_else(|| String::from("WAV sin chunk 'data'."))?;
    let mut mono = Vec::new();

    if audio_format == 1 && bits_per_sample == 16 {
        let frame_bytes = 2 * channels as usize;
        let frame_count = raw.len() / frame_bytes;
        mono.reserve(frame_count);
        for frame in raw.chunks_exact(frame_bytes) {
            let mut acc = 0.0f32;
            for ch in 0..channels as usize {
                let s = i16::from_le_bytes([frame[ch * 2], frame[ch * 2 + 1]]) as f32 / 32768.0;
                acc += s;
            }
            mono.push(acc / channels as f32);
        }
    } else if audio_format == 3 && bits_per_sample == 32 {
        let frame_bytes = 4 * channels as usize;
        let frame_count = raw.len() / frame_bytes;
        mono.reserve(frame_count);
        for frame in raw.chunks_exact(frame_bytes) {
            let mut acc = 0.0f32;
            for ch in 0..channels as usize {
                let off = ch * 4;
                let s =
                    f32::from_le_bytes([frame[off], frame[off + 1], frame[off + 2], frame[off + 3]]);
                acc += s;
            }
            mono.push(acc / channels as f32);
        }
    } else {
        return Err(format!(
            "Formato WAV no soportado directamente (format={}, bits={}).",
            audio_format, bits_per_sample
        ));
    }

    Ok((sample_rate, mono))
}

#[derive(Clone, Copy)]
struct Complex {
    re: f32,
    im: f32,
}

fn fft_radix2(buf: &mut [Complex]) {
    let n = buf.len();
    if n <= 1 {
        return;
    }

    let mut j = 0usize;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if i < j {
            buf.swap(i, j);
        }
    }

    let mut len = 2usize;
    while len <= n {
        let ang = -2.0 * PI / len as f32;
        let wlen = Complex {
            re: ang.cos(),
            im: ang.sin(),
        };
        let half = len / 2;
        for i in (0..n).step_by(len) {
            let mut w = Complex { re: 1.0, im: 0.0 };
            for k in 0..half {
                let u = buf[i + k];
                let t = buf[i + k + half];
                let v = Complex {
                    re: t.re * w.re - t.im * w.im,
                    im: t.re * w.im + t.im * w.re,
                };
                buf[i + k] = Complex {
                    re: u.re + v.re,
                    im: u.im + v.im,
                };
                buf[i + k + half] = Complex {
                    re: u.re - v.re,
                    im: u.im - v.im,
                };
                w = Complex {
                    re: w.re * wlen.re - w.im * wlen.im,
                    im: w.re * wlen.im + w.im * wlen.re,
                };
            }
        }
        len <<= 1;
    }
}

pub fn midi_to_note_name(midi: u8) -> String {
    let pc = (midi % 12) as usize;
    let octave = (midi as i32 / 12) - 1;
    format!("{}{}", NOTE_NAMES[pc], octave)
}

fn freq_to_midi_float(freq_hz: f32) -> f32 {
    69.0 + 12.0 * (freq_hz / 440.0).log2()
}

pub fn compute_waveform_peaks(samples: &[f32], buckets: usize) -> Vec<f32> {
    if samples.is_empty() || buckets == 0 {
        return vec![0.0; buckets];
    }
    let mut peaks = Vec::with_capacity(buckets);
    let step = (samples.len() as f64) / (buckets as f64);
    for b in 0..buckets {
        let start = ((b as f64) * step).floor() as usize;
        let end = (((b + 1) as f64) * step)
            .ceil()
            .min(samples.len() as f64) as usize;
        let mut peak = 0.0f32;
        for &s in &samples[start..end.max(start + 1).min(samples.len())] {
            let a = s.abs();
            if a > peak {
                peak = a;
            }
        }
        peaks.push(peak.min(1.0));
    }
    peaks
}

fn score_template(chroma: &[f32; 12], chroma_norm: f32, template: &[f32; 12]) -> f32 {
    let tpl_norm = template
        .iter()
        .map(|v| v.max(0.0) * v.max(0.0))
        .sum::<f32>()
        .sqrt();
    if tpl_norm <= 1e-8 {
        return 0.0;
    }
    let dot: f32 = chroma.iter().zip(template.iter()).map(|(c, t)| c * t).sum();
    dot / (chroma_norm * tpl_norm)
}

fn match_chord_template(chroma: &[f32; 12], allow_extended: bool) -> (String, f32) {
    let norm_sq: f32 = chroma.iter().map(|v| v * v).sum();
    if norm_sq <= 1e-8 {
        return (String::from("N.C."), 0.0);
    }
    let chroma_norm = norm_sq.sqrt();

    let mut best_label = String::from("C");
    let mut best_score = -1.0f32;

    for root in 0..12 {
        // Mayor
        let mut maj = [-0.22f32; 12];
        maj[root] = 1.0;
        maj[(root + 4) % 12] = 0.85;
        maj[(root + 7) % 12] = 0.88;
        let s_maj = score_template(chroma, chroma_norm, &maj);
        if s_maj > best_score {
            best_score = s_maj;
            best_label = NOTE_NAMES[root].to_string();
        }

        // Menor
        let mut min = [-0.22f32; 12];
        min[root] = 1.0;
        min[(root + 3) % 12] = 0.85;
        min[(root + 7) % 12] = 0.88;
        let s_min = score_template(chroma, chroma_norm, &min);
        if s_min > best_score {
            best_score = s_min;
            best_label = format!("{}m", NOTE_NAMES[root]);
        }

        if allow_extended {
            // Power Chord (5) para guitarra eléctrica distorsionada (penaliza ligeramente si existe 3ra clara)
            let mut pow5 = [-0.26f32; 12];
            pow5[root] = 1.0;
            pow5[(root + 7) % 12] = 0.92;
            let s_pow = score_template(chroma, chroma_norm, &pow5) * 0.94;
            if s_pow > best_score {
                best_score = s_pow;
                best_label = format!("{}5", NOTE_NAMES[root]);
            }

            // Dominante 7
            let mut dom7 = [-0.24f32; 12];
            dom7[root] = 1.0;
            dom7[(root + 4) % 12] = 0.80;
            dom7[(root + 7) % 12] = 0.82;
            dom7[(root + 10) % 12] = 0.68;
            let s_dom7 = score_template(chroma, chroma_norm, &dom7) * 0.97;
            if s_dom7 > best_score {
                best_score = s_dom7;
                best_label = format!("{}7", NOTE_NAMES[root]);
            }

            // Menor 7
            let mut min7 = [-0.24f32; 12];
            min7[root] = 1.0;
            min7[(root + 3) % 12] = 0.80;
            min7[(root + 7) % 12] = 0.82;
            min7[(root + 10) % 12] = 0.68;
            let s_min7 = score_template(chroma, chroma_norm, &min7) * 0.97;
            if s_min7 > best_score {
                best_score = s_min7;
                best_label = format!("{}m7", NOTE_NAMES[root]);
            }
        }
    }

    (best_label, best_score.clamp(0.0, 1.0))
}

fn estimate_bpm_from_flux(flux: &[f32], hop_sec: f64) -> f32 {
    if flux.len() < 32 {
        return 120.0;
    }
    let min_lag = ((60.0 / 175.0) / hop_sec).round().max(1.0) as usize;
    let max_lag = ((60.0 / 68.0) / hop_sec).round() as usize;
    if max_lag <= min_lag || max_lag >= flux.len() / 2 {
        return 120.0;
    }

    let mean: f32 = flux.iter().sum::<f32>() / flux.len() as f32;
    let centered: Vec<f32> = flux.iter().map(|v| (v - mean).max(0.0)).collect();

    let mut best_lag = min_lag;
    let mut best_ac = -1.0f32;

    for lag in min_lag..=max_lag {
        let mut acc = 0.0f32;
        for i in 0..(centered.len() - lag) {
            acc += centered[i] * centered[i + lag];
        }
        let bpm = 60.0 / (lag as f64 * hop_sec);
        let weight = if (82.0..=152.0).contains(&bpm) {
            1.12
        } else {
            1.0
        };
        let scored = acc * weight;
        if scored > best_ac {
            best_ac = scored;
            best_lag = lag;
        }
    }

    let bpm = (60.0 / (best_lag as f64 * hop_sec)) as f32;
    if bpm.is_finite() && bpm >= 55.0 && bpm <= 200.0 {
        (bpm * 10.0).round() / 10.0
    } else {
        120.0
    }
}

/// Detector de pitch temporal MPM (McLeod Pitch Method / NSDF) con interpolación parabólica.
/// Preciso desde E2 (82 Hz) hasta E6 (1318 Hz) sin errores de octava en riffs de guitarra eléctrica.
fn estimate_pitch_mpm(window: &[f32], sample_rate: u32) -> Option<(u8, f32)> {
    let n = window.len();
    if n < 256 {
        return None;
    }

    let rms = (window.iter().map(|&s| s * s).sum::<f32>() / n as f32).sqrt();
    if rms < 0.012 {
        return None;
    }

    let min_lag = (sample_rate as f32 / 1320.0).floor().max(4.0) as usize;
    let max_lag = (sample_rate as f32 / 72.0).ceil().min((n / 2) as f32) as usize;
    if max_lag <= min_lag + 2 {
        return None;
    }

    let mut nsdf = vec![0.0f32; max_lag + 1];
    for lag in 1..=max_lag {
        let mut acf = 0.0f32;
        let mut m = 0.0f32;
        for i in 0..(n - lag) {
            let a = window[i];
            let b = window[i + lag];
            acf += a * b;
            m += a * a + b * b;
        }
        nsdf[lag] = if m > 1e-9 { (2.0 * acf) / m } else { 0.0 };
    }

    // MPM requiere cruzar primero la pendiente positiva inicial (desde lag=0) hacia negativo
    let mut passed_first_negative = false;
    let mut peaks: Vec<(usize, f32)> = Vec::new();
    let mut in_pos = false;
    let mut cur_best_lag = 0usize;
    let mut cur_best_val = f32::NEG_INFINITY;

    for lag in 1..=max_lag {
        let v = nsdf[lag];
        if !passed_first_negative {
            if v < 0.0 {
                passed_first_negative = true;
            }
            continue;
        }
        if lag < min_lag {
            continue;
        }
        if v > 0.0 {
            if !in_pos {
                in_pos = true;
                cur_best_lag = lag;
                cur_best_val = v;
            } else if v > cur_best_val {
                cur_best_val = v;
                cur_best_lag = lag;
            }
        } else if in_pos {
            peaks.push((cur_best_lag, cur_best_val));
            in_pos = false;
        }
    }
    if in_pos {
        peaks.push((cur_best_lag, cur_best_val));
    }

    let global_max = peaks.iter().map(|p| p.1).fold(0.0f32, f32::max);
    if global_max < 0.48 {
        return None;
    }

    // Elegir el primer pico que supere 0.85 * global_max (evita subarmónicos de octava baja)
    let threshold = global_max * 0.85;
    let (best_lag, clarity) = peaks
        .into_iter()
        .find(|&(_, val)| val >= threshold)
        .unwrap_or((min_lag, 0.0));

    // Interpolación parabólica alrededor de best_lag
    let refined_lag = if best_lag > min_lag && best_lag < max_lag {
        let y0 = nsdf[best_lag - 1];
        let y1 = nsdf[best_lag];
        let y2 = nsdf[best_lag + 1];
        let denom = 2.0 * (y0 - 2.0 * y1 + y2);
        if denom.abs() > 1e-6 {
            let delta = ((y0 - y2) / denom).clamp(-0.5, 0.5);
            best_lag as f32 + delta
        } else {
            best_lag as f32
        }
    } else {
        best_lag as f32
    };

    let freq_hz = sample_rate as f32 / refined_lag.max(1.0);
    let midi = freq_to_midi_float(freq_hz).round().clamp(36.0, 96.0) as u8;
    Some((midi, clarity.clamp(0.0, 1.0)))
}

/// Extrae notas rápidas con detección de ataques de púa (onsets) y tracking MPM de paso corto (512 samples).
fn extract_guitar_melody_notes(samples: &[f32], sample_rate_hz: u32) -> Vec<NoteEvent> {
    let mut hpf = BiquadFilter::high_pass(sample_rate_hz as f32, 72.0, 0.707);
    let mut lpf = BiquadFilter::low_pass(sample_rate_hz as f32, 1350.0, 0.707);
    let filtered: Vec<f32> = samples
        .iter()
        .map(|&s| lpf.process_sample(hpf.process_sample(s)))
        .collect();

    let win = 1024usize;
    let hop = 512usize;
    if filtered.len() < win {
        return Vec::new();
    }

    let hop_sec = hop as f64 / sample_rate_hz as f64;
    let mut prev_rms = 0.0f32;
    let mut notes: Vec<NoteEvent> = Vec::new();
    let mut current: Option<(f64, f64, u8, f32, usize)> = None;

    let mut pos = 0usize;
    while pos + win <= filtered.len() {
        let slice = &filtered[pos..pos + win];
        let rms = (slice.iter().map(|&s| s * s).sum::<f32>() / win as f32).sqrt();
        let t = pos as f64 / sample_rate_hz as f64;

        // Ataque de púa claro si la energía sube > 1.75x respecto al frame anterior
        let is_onset = prev_rms > 0.005 && rms > prev_rms * 1.75 && rms > 0.025;
        prev_rms = rms;

        let pitch_opt = estimate_pitch_mpm(slice, sample_rate_hz);

        if is_onset {
            if let Some((s, e, m, c_sum, cnt)) = current.take() {
                if e - s >= 0.07 {
                    notes.push(NoteEvent {
                        start_sec: s,
                        end_sec: e,
                        midi: m,
                        note_name: midi_to_note_name(m),
                        confidence: c_sum / cnt as f32,
                    });
                }
            }
        }

        match (pitch_opt, current.as_mut()) {
            (Some((midi, conf)), Some(cur)) if cur.2 == midi => {
                cur.1 = t + hop_sec;
                cur.3 += conf;
                cur.4 += 1;
            }
            (Some((midi, conf)), _) => {
                if let Some((s, e, m, c_sum, cnt)) = current.take() {
                    if e - s >= 0.07 {
                        notes.push(NoteEvent {
                            start_sec: s,
                            end_sec: e,
                            midi: m,
                            note_name: midi_to_note_name(m),
                            confidence: c_sum / cnt as f32,
                        });
                    }
                }
                current = Some((t, t + hop_sec, midi, conf, 1));
            }
            (None, _) => {
                if let Some((s, e, m, c_sum, cnt)) = current.take() {
                    if e - s >= 0.07 {
                        notes.push(NoteEvent {
                            start_sec: s,
                            end_sec: e,
                            midi: m,
                            note_name: midi_to_note_name(m),
                            confidence: c_sum / cnt as f32,
                        });
                    }
                }
            }
        }

        pos += hop;
    }

    if let Some((s, e, m, c_sum, cnt)) = current.take() {
        if e - s >= 0.07 {
            notes.push(NoteEvent {
                start_sec: s,
                end_sec: e,
                midi: m,
                note_name: midi_to_note_name(m),
                confidence: c_sum / cnt as f32,
            });
        }
    }

    notes
}

/// Analiza una señal mono completa y extrae waveform, BPM, tonalidad, acordes (incluyendo `5` y `7`) y notas guía rápidas.
pub fn analyze_mono_audio(samples: &[f32], sample_rate_hz: u32) -> TrackAnalysisResult {
    let duration_sec = samples.len() as f64 / sample_rate_hz.max(1) as f64;
    let waveform_peaks = compute_waveform_peaks(samples, 400);

    let fft_size = 4096usize;
    let hop = 2048usize;
    if samples.len() < fft_size {
        return TrackAnalysisResult {
            duration_sec,
            sample_rate_hz,
            bpm: 120.0,
            detected_key: String::from("C"),
            waveform_peaks,
            chords: Vec::new(),
            notes: Vec::new(),
        };
    }

    let hann: Vec<f32> = (0..fft_size)
        .map(|i| 0.5 * (1.0 - (2.0 * PI * i as f32 / (fft_size - 1) as f32).cos()))
        .collect();

    let bin_hz = sample_rate_hz as f32 / fft_size as f32;
    let mut frame_chromas: Vec<[f32; 12]> = Vec::new();
    let mut prev_mag = vec![0.0f32; fft_size / 2];
    let mut spectral_flux: Vec<f32> = Vec::new();
    let mut global_chroma = [0.0f32; 12];

    let mut pos = 0usize;
    while pos + fft_size <= samples.len() {
        let mut fft_buf: Vec<Complex> = samples[pos..pos + fft_size]
            .iter()
            .zip(hann.iter())
            .map(|(&s, &w)| Complex { re: s * w, im: 0.0 })
            .collect();
        fft_radix2(&mut fft_buf);

        let half = fft_size / 2;
        let mut flux = 0.0f32;
        let mut chroma = [0.0f32; 12];

        for b in 0..half {
            let m = (fft_buf[b].re * fft_buf[b].re + fft_buf[b].im * fft_buf[b].im).sqrt();
            let diff = m - prev_mag[b];
            if diff > 0.0 {
                flux += diff;
            }
            prev_mag[b] = m;

            let freq = b as f32 * bin_hz;
            if (65.0..=2100.0).contains(&freq) {
                let midi_f = freq_to_midi_float(freq);
                let pc = ((midi_f.round() as i32).rem_euclid(12)) as usize;
                let band_weight = if freq < 320.0 { 1.35 } else { 1.0 };
                chroma[pc] += m * band_weight;
            }
        }

        for i in 0..12 {
            global_chroma[i] += chroma[i];
        }
        frame_chromas.push(chroma);
        spectral_flux.push(flux);

        pos += hop;
    }

    let hop_sec = hop as f64 / sample_rate_hz as f64;
    let bpm = estimate_bpm_from_flux(&spectral_flux, hop_sec);
    let (detected_key, _) = match_chord_template(&global_chroma, false);

    // Suavizado temporal sobre ventanas de ~0.65 s
    let frames_per_chord = (0.65 / hop_sec).round().max(1.0) as usize;
    let mut chords: Vec<ChordSegment> = Vec::new();

    for (chunk_idx, chunk) in frame_chromas.chunks(frames_per_chord).enumerate() {
        let mut avg = [0.0f32; 12];
        for c in chunk {
            for i in 0..12 {
                avg[i] += c[i];
            }
        }
        let (label, conf) = match_chord_template(&avg, true);
        if label == "N.C." || conf < 0.25 {
            continue;
        }
        let start_sec = (chunk_idx * frames_per_chord) as f64 * hop_sec;
        let end_sec = (((chunk_idx * frames_per_chord) + chunk.len()) as f64 * hop_sec)
            .min(duration_sec);

        if let Some(last) = chords.last_mut() {
            if last.chord == label && (start_sec - last.end_sec).abs() < 0.05 {
                last.end_sec = end_sec;
                last.confidence = (last.confidence + conf) * 0.5;
                continue;
            }
        }
        chords.push(ChordSegment {
            start_sec,
            end_sec,
            chord: label,
            confidence: conf,
        });
    }

    let notes = extract_guitar_melody_notes(samples, sample_rate_hz);

    TrackAnalysisResult {
        duration_sec,
        sample_rate_hz,
        bpm,
        detected_key,
        waveform_peaks,
        chords,
        notes,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synth_chord(freqs: &[f32], sr: u32, secs: f32) -> Vec<f32> {
        let len = (sr as f32 * secs) as usize;
        let mut out = vec![0.0f32; len];
        for (i, slot) in out.iter_mut().enumerate() {
            let t = i as f32 / sr as f32;
            let mut val = 0.0f32;
            for &f in freqs {
                val += (2.0 * PI * f * t).sin();
            }
            *slot = val / freqs.len().max(1) as f32 * 0.6;
        }
        out
    }

    #[test]
    fn detects_am_then_g_chords_and_e5_power_chord() {
        let sr = 22_050;
        let mut audio = synth_chord(&[220.0, 261.63, 329.63], sr, 1.4); // Am
        audio.extend(synth_chord(&[196.0, 246.94, 293.66], sr, 1.4)); // G
        audio.extend(synth_chord(&[82.41, 123.47, 164.81], sr, 1.4)); // E5 (E2 + B2 + E3)

        let res = analyze_mono_audio(&audio, sr);
        assert!(res.chords.iter().any(|c| c.chord == "Am"));
        assert!(res.chords.iter().any(|c| c.chord == "G"));
        assert!(
            res.chords.iter().any(|c| c.chord == "E5"),
            "expected E5 power chord, got {:?}",
            res.chords
        );
    }

    #[test]
    fn tracks_low_e2_and_a4_guitar_notes_accurately_with_mpm() {
        let sr = 22_050;
        let mut sig = synth_chord(&[82.41], sr, 0.4); // E2 (MIDI 40)
        sig.extend(vec![0.0f32; 2000]);
        sig.extend(synth_chord(&[440.0], sr, 0.4)); // A4 (MIDI 69)

        let res = analyze_mono_audio(&sig, sr);
        assert!(
            res.notes.iter().any(|n| n.midi == 40 && n.note_name == "E2"),
            "expected E2 (40), got {:?}",
            res.notes
        );
        assert!(
            res.notes.iter().any(|n| n.midi == 69 && n.note_name == "A4"),
            "expected A4 (69), got {:?}",
            res.notes
        );
    }
}
