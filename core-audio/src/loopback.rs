use std::f32::consts::PI;

/// Resultado de la calibración de latencia por loopback.
#[derive(Debug, Clone, PartialEq)]
pub struct LoopbackCalibrationResult {
    pub offset_samples: usize,
    pub offset_ms: f64,
    pub confidence: f32,
    pub valid: bool,
    pub message: String,
}

/// Genera un pulso corto de calibración (chirp senoidal con ventana Hann) para medir latencia real.
///
/// Un barrido corto (250 Hz -> 2500 Hz en 12 ms) tiene autocorrelación muy estrecha,
/// evitando falsos picos periódicos que produciría un tono puro.
pub fn generate_calibration_burst(sample_rate_hz: u32, duration_ms: f32) -> Vec<f32> {
    let sample_count = ((sample_rate_hz as f32 * duration_ms) / 1000.0).round().max(16.0) as usize;
    let mut burst = Vec::with_capacity(sample_count);

    let f0 = 250.0f32;
    let f1 = 2500.0f32;
    let total_t = sample_count as f32 / sample_rate_hz.max(1) as f32;

    for i in 0..sample_count {
        let t = i as f32 / sample_rate_hz.max(1) as f32;
        let phase = 2.0 * PI * (f0 * t + 0.5 * ((f1 - f0) / total_t) * t * t);
        let hann = 0.5 * (1.0 - (2.0 * PI * i as f32 / (sample_count - 1) as f32).cos());
        burst.push(0.75 * hann * phase.sin());
    }

    burst
}

/// Estima el desplazamiento exacto en muestras entre la señal emitida y la grabada por loopback
/// mediante correlación cruzada normalizada.
pub fn measure_loopback_offset(
    reference_burst: &[f32],
    recorded_signal: &[f32],
    sample_rate_hz: u32,
    min_confidence: f32,
) -> LoopbackCalibrationResult {
    if reference_burst.is_empty() || recorded_signal.len() < reference_burst.len() {
        return LoopbackCalibrationResult {
            offset_samples: 0,
            offset_ms: 0.0,
            confidence: 0.0,
            valid: false,
            message: String::from(
                "Señal grabada demasiado corta para ejecutar la calibración loopback.",
            ),
        };
    }

    let ref_energy: f32 = reference_burst.iter().map(|s| s * s).sum();
    if ref_energy <= 1e-9 {
        return LoopbackCalibrationResult {
            offset_samples: 0,
            offset_ms: 0.0,
            confidence: 0.0,
            valid: false,
            message: String::from("El pulso de referencia no contiene energía válida."),
        };
    }

    let n = reference_burst.len();
    let max_lag = recorded_signal.len() - n;

    let mut best_lag = 0usize;
    let mut best_corr = 0.0f32;

    for lag in 0..=max_lag {
        let window = &recorded_signal[lag..lag + n];
        let mut dot = 0.0f32;
        let mut win_energy = 0.0f32;

        for (r, w) in reference_burst.iter().zip(window.iter()) {
            dot += r * w;
            win_energy += w * w;
        }

        let denom = (ref_energy * win_energy).sqrt();
        if denom > 1e-9 {
            let corr = dot / denom;
            if corr > best_corr {
                best_corr = corr;
                best_lag = lag;
            }
        }
    }

    let offset_ms = (best_lag as f64 / sample_rate_hz.max(1) as f64) * 1000.0;
    let valid = best_corr >= min_confidence;

    let message = if valid {
        format!(
            "Calibración completada: offset = {} samples ({:.2} ms), confianza {:.0}%.",
            best_lag,
            offset_ms,
            best_corr * 100.0
        )
    } else {
        format!(
            "No se detectó retorno claro (confianza {:.0}% < {:.0}%). Verifica el cable/micrófono o sube la ganancia.",
            best_corr * 100.0,
            min_confidence * 100.0
        )
    };

    LoopbackCalibrationResult {
        offset_samples: best_lag,
        offset_ms,
        confidence: best_corr,
        valid,
        message,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_exact_sample_delay_even_with_attenuation_and_noise() {
        let sr = 48_000;
        let burst = generate_calibration_burst(sr, 12.0);
        let expected_delay = 317usize;

        let mut recorded = vec![0.0f32; 2048];
        for (i, sample) in burst.iter().enumerate() {
            recorded[expected_delay + i] = sample * 0.45;
        }
        // Pequeño ruido determinístico
        for (idx, sample) in recorded.iter_mut().enumerate() {
            let noise = (((idx * 17) % 29) as f32 - 14.0) * 0.001;
            *sample += noise;
        }

        let res = measure_loopback_offset(&burst, &recorded, sr, 0.75);
        assert!(res.valid);
        assert_eq!(res.offset_samples, expected_delay);
        assert!(res.confidence > 0.95);
    }

    #[test]
    fn rejects_silence_or_uncorrelated_noise() {
        let burst = generate_calibration_burst(48_000, 12.0);
        let silence = vec![0.0f32; 2048];
        let res = measure_loopback_offset(&burst, &silence, 48_000, 0.7);
        assert!(!res.valid);
        assert_eq!(res.confidence, 0.0);
    }
}
