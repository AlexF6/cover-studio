//! Detector de frecuencia fundamental YIN (de Cheveigné & Kawahara) para el afinador nativo.
//! Misma lógica que `ui/src/lib/pitchDetect.ts`, para que ambos motores lean igual.

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PitchEstimate {
    pub freq_hz: f32,
    /// 0..1, 1 = periodicidad perfecta.
    pub clarity: f32,
    pub rms: f32,
}

pub fn detect_pitch_yin(buf: &[f32], sample_rate: f32) -> Option<PitchEstimate> {
    const MIN_FREQ: f32 = 60.0;
    const MAX_FREQ: f32 = 1400.0;
    const THRESHOLD: f32 = 0.12;
    const MIN_RMS: f32 = 0.008;

    if buf.is_empty() {
        return None;
    }
    let rms = (buf.iter().map(|x| x * x).sum::<f32>() / buf.len() as f32).sqrt();
    if rms < MIN_RMS {
        return None;
    }
    let max_lag = ((sample_rate / MIN_FREQ) as usize).min(buf.len() / 2);
    let min_lag = ((sample_rate / MAX_FREQ) as usize).max(2);
    if max_lag <= min_lag {
        return None;
    }
    let win = buf.len() - max_lag;

    let mut cmndf = vec![1.0f32; max_lag + 1];
    let mut running = 0.0f32;
    for lag in 1..=max_lag {
        let mut sum = 0.0f32;
        for i in 0..win {
            let d = buf[i] - buf[i + lag];
            sum += d * d;
        }
        running += sum;
        cmndf[lag] = if running > 0.0 { sum * lag as f32 / running } else { 1.0 };
    }

    let mut tau = None;
    let mut lag = min_lag;
    while lag <= max_lag {
        if cmndf[lag] < THRESHOLD {
            while lag < max_lag && cmndf[lag + 1] < cmndf[lag] {
                lag += 1;
            }
            tau = Some(lag);
            break;
        }
        lag += 1;
    }
    let tau = tau?;

    let mut better = tau as f32;
    if tau > 1 && tau < max_lag {
        let (s0, s1, s2) = (cmndf[tau - 1], cmndf[tau], cmndf[tau + 1]);
        let denom = 2.0 * (2.0 * s1 - s2 - s0);
        if denom.abs() > 1e-12 {
            better = tau as f32 + (s2 - s0) / denom;
        }
    }
    Some(PitchEstimate {
        freq_hz: sample_rate / better,
        clarity: (1.0 - cmndf[tau]).max(0.0),
        rms,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::PI;

    fn tone(freq: f32, sr: f32, n: usize, harmonics: &[f32]) -> Vec<f32> {
        (0..n)
            .map(|i| {
                harmonics
                    .iter()
                    .enumerate()
                    .map(|(h, a)| a * (2.0 * PI * freq * (h as f32 + 1.0) * i as f32 / sr).sin())
                    .sum::<f32>()
                    * 0.3
            })
            .collect()
    }

    #[test]
    fn finds_low_e_with_dominant_second_harmonic() {
        let est = detect_pitch_yin(&tone(82.41, 48_000.0, 2048, &[0.6, 1.0, 0.5, 0.3]), 48_000.0).unwrap();
        assert!((est.freq_hz - 82.41).abs() < 0.5, "{}", est.freq_hz);
    }

    #[test]
    fn ignores_silence() {
        assert!(detect_pitch_yin(&vec![0.0; 2048], 48_000.0).is_none());
    }
}
