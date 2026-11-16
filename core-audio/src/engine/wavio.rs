//! E/S de audio del motor nativo: WAV 24-bit para tomas y mezclas, y decodificación con ffmpeg.

use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::Path;
use std::process::{Command, Stdio};

/// Escribe audio entrelazado como WAV PCM 24-bit.
pub fn write_wav24(path: &Path, interleaved: &[f32], sample_rate: u32, channels: u16) -> Result<(), String> {
    let ch = channels.max(1);
    let data_bytes = (interleaved.len() * 3) as u32;
    let mut w = BufWriter::new(File::create(path).map_err(|e| format!("No se pudo crear {}: {}", path.display(), e))?);
    let block_align = ch * 3;
    let mut header = Vec::with_capacity(44);
    header.extend_from_slice(b"RIFF");
    header.extend_from_slice(&(36 + data_bytes).to_le_bytes());
    header.extend_from_slice(b"WAVEfmt ");
    header.extend_from_slice(&16u32.to_le_bytes());
    header.extend_from_slice(&1u16.to_le_bytes());
    header.extend_from_slice(&ch.to_le_bytes());
    header.extend_from_slice(&sample_rate.to_le_bytes());
    header.extend_from_slice(&(sample_rate * block_align as u32).to_le_bytes());
    header.extend_from_slice(&block_align.to_le_bytes());
    header.extend_from_slice(&24u16.to_le_bytes());
    header.extend_from_slice(b"data");
    header.extend_from_slice(&data_bytes.to_le_bytes());
    w.write_all(&header).map_err(|e| e.to_string())?;
    for &s in interleaved {
        let v = if s < 0.0 { (s.max(-1.0) * 8_388_608.0) as i32 } else { (s.min(1.0) * 8_388_607.0) as i32 };
        w.write_all(&v.to_le_bytes()[..3]).map_err(|e| e.to_string())?;
    }
    w.flush().map_err(|e| e.to_string())
}

/// Decodifica cualquier formato a f32 estéreo entrelazado a `sample_rate` usando ffmpeg.
pub fn decode_with_ffmpeg(path: &Path, sample_rate: u32) -> Result<Vec<f32>, String> {
    let output = Command::new("ffmpeg")
        .args(["-v", "error", "-i"])
        .arg(path)
        .args(["-vn", "-ac", "2", "-ar", &sample_rate.to_string(), "-f", "f32le", "-"])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("No se pudo ejecutar ffmpeg (¿está en el PATH?): {}", e))?;
    if !output.status.success() {
        return Err(format!("ffmpeg no pudo decodificar {}: {}", path.display(), String::from_utf8_lossy(&output.stderr).trim()));
    }
    Ok(output
        .stdout
        .chunks_exact(4)
        .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        .collect())
}

/// Picos normalizados (0..1) para dibujar la forma de onda de una toma.
pub fn compute_peaks(samples: &[f32], buckets: usize) -> Vec<f32> {
    if samples.is_empty() || buckets == 0 {
        return Vec::new();
    }
    let step = samples.len() as f64 / buckets as f64;
    (0..buckets)
        .map(|b| {
            let a = (b as f64 * step) as usize;
            let z = (((b + 1) as f64 * step) as usize).min(samples.len());
            samples[a..z.max(a)].iter().fold(0.0f32, |m, s| m.max(s.abs())).min(1.0)
        })
        .collect()
}

pub fn peak_abs(samples: &[f32]) -> f32 {
    samples.iter().fold(0.0f32, |m, s| m.max(s.abs()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_24bit_header_and_clamps() {
        let path = std::env::temp_dir().join("cover_studio_wav24_test.wav");
        write_wav24(&path, &[0.0, 1.0, -1.0, 2.0], 48_000, 2).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        let _ = std::fs::remove_file(&path);
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(u16::from_le_bytes([bytes[34], bytes[35]]), 24);
        assert_eq!(bytes.len(), 44 + 4 * 3);
        assert_eq!(&bytes[47..50], &[0xff, 0xff, 0x7f]); // 1.0
        assert_eq!(&bytes[50..53], &[0x00, 0x00, 0x80]); // -1.0
        assert_eq!(&bytes[53..56], &[0xff, 0xff, 0x7f]); // 2.0 recortado
    }

    #[test]
    fn peaks_cover_all_samples() {
        assert_eq!(compute_peaks(&[0.1, -0.9, 0.2, 0.3], 2), vec![0.9, 0.3]);
    }
}
