//! Medición de la latencia ida y vuelta a partir de clics emitidos y su llegada a la entrada.

use super::assemble::CapturedBlock;
use super::wavio::peak_abs;

/// Retardo mediano (ms) entre cada clic emitido y su llegada a la entrada.
pub fn measure_click_delays(blocks: &[CapturedBlock], clicks: &[u64], sr: f64) -> Result<f64, String> {
    let global = blocks.iter().map(|b| peak_abs(&b.samples)).fold(0.0f32, f32::max);
    if global < 0.02 {
        return Err("No llegó señal a la entrada. Conecta la salida a la entrada (o acerca el micro) y repite.".into());
    }
    let threshold = (global * 0.35).max(0.02);
    let window = (sr * 0.35) as u64;
    let mut delays: Vec<f64> = Vec::new();
    for &c in clicks {
        'search: for b in blocks {
            let frames = (b.samples.len() / b.channels) as u64;
            if b.out_frame + frames < c || b.out_frame > c + window {
                continue;
            }
            for i in 0..frames {
                let f = b.out_frame + i;
                if f < c {
                    continue;
                }
                if f > c + window {
                    break;
                }
                let base = i as usize * b.channels;
                if b.samples[base..base + b.channels].iter().any(|s| s.abs() >= threshold) {
                    delays.push((f - c) as f64);
                    break 'search;
                }
            }
        }
    }
    delays.sort_by(|a, b| a.total_cmp(b));
    if delays.len() < 5 || delays[delays.len() - 2] - delays[1] > 0.006 * sr {
        return Err("Los clics no se detectaron de forma estable. Sube el volumen y repite.".into());
    }
    Ok(delays[delays.len() / 2] / sr * 1000.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn measures_median_click_delay_from_captured_blocks() {
        let sr = 48_000.0;
        let clicks: Vec<u64> = (0..8).map(|i| 10_000 + i * 19_200).collect();
        // Cada clic vuelve 576 frames (12 ms) después
        let total = 10_000 + 8 * 19_200 + 1000;
        let mut samples = vec![0.0f32; total * 2];
        for &c in &clicks {
            let f = (c + 576) as usize;
            samples[f * 2] = 0.8;
        }
        let blocks = vec![CapturedBlock { out_frame: 0, samples, channels: 2 }];
        let ms = measure_click_delays(&blocks, &clicks, sr).unwrap();
        assert!((ms - 12.0).abs() < 0.01, "{}", ms);
    }
}
