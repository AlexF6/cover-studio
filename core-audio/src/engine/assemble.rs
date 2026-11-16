//! Convierte el audio capturado en tomas alineadas a la canción (port de `takeAssembly.ts`).
//!
//! Los tiempos están en frames del reloj de salida: un bloque capturado se etiqueta con el frame de
//! salida en que llegó; cada segmento de transporte dice en qué frame de salida empezó a sonar qué
//! frame de la canción (arranque o vuelta de loop).

#[derive(Debug, Clone)]
pub struct CapturedBlock {
    pub out_frame: u64,
    /// Muestras entrelazadas con `channels` canales.
    pub samples: Vec<f32>,
    pub channels: usize,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TransportSegment {
    pub out_frame: u64,
    pub song_frame: i64,
}

#[derive(Debug, Clone)]
pub struct AssembledPass {
    pub song_start_frame: i64,
    /// Un vector mono por canal de entrada.
    pub channels: Vec<Vec<f32>>,
}

/// `latency_frames`: lo capturado en el frame `t` se tocó al oír el frame `t - latency`.
/// Descarta lo anterior al primer segmento (cuenta previa) y lo posterior a `stop_out_frame`.
pub fn assemble_passes(
    blocks: &[CapturedBlock],
    segments: &[TransportSegment],
    latency_frames: i64,
    stop_out_frame: u64,
    min_pass_frames: usize,
) -> Vec<AssembledPass> {
    if segments.is_empty() || blocks.is_empty() {
        return Vec::new();
    }
    let n_ch = blocks[0].channels.max(1);
    let mut per_seg: Vec<Vec<Vec<f32>>> = segments.iter().map(|_| vec![Vec::new(); n_ch]).collect();
    let mut first: Vec<Option<i64>> = vec![None; segments.len()];

    for block in blocks {
        let frames = block.samples.len() / block.channels.max(1);
        let mut seg_idx = 0usize;
        for i in 0..frames {
            let raw = block.out_frame + i as u64;
            if raw >= stop_out_frame {
                break;
            }
            let t = raw as i64 - latency_frames;
            while seg_idx + 1 < segments.len() && t >= segments[seg_idx + 1].out_frame as i64 {
                seg_idx += 1;
            }
            if t < segments[seg_idx].out_frame as i64 {
                continue;
            }
            if first[seg_idx].is_none() {
                first[seg_idx] = Some(t);
            }
            for ch in 0..n_ch {
                let src_ch = ch.min(block.channels - 1);
                per_seg[seg_idx][ch].push(block.samples[i * block.channels + src_ch]);
            }
        }
    }

    let mut out = Vec::new();
    for (idx, seg) in segments.iter().enumerate() {
        let Some(first_t) = first[idx] else { continue };
        let data = std::mem::take(&mut per_seg[idx]);
        if data[0].len() < min_pass_frames {
            continue;
        }
        out.push(AssembledPass {
            song_start_frame: seg.song_frame + (first_t - seg.out_frame as i64),
            channels: data,
        });
    }
    out
}

/// Recorta el inicio de cada pasada al punto de pinchado (el pre-roll solo sirve de entrada).
pub fn trim_to_punch(passes: Vec<AssembledPass>, punch_frame: i64, min_pass_frames: usize) -> Vec<AssembledPass> {
    passes
        .into_iter()
        .filter_map(|mut p| {
            let skip = punch_frame - p.song_start_frame;
            if skip > 0 {
                let skip = skip as usize;
                for ch in &mut p.channels {
                    ch.drain(..skip.min(ch.len()));
                }
                p.song_start_frame = punch_frame;
            }
            (p.channels[0].len() >= min_pass_frames).then_some(p)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compensates_latency_drops_count_in_and_splits_loop_passes() {
        // 3000 frames estéreo capturados desde el frame de salida 10_000; valor = índice
        let samples: Vec<f32> = (0..3000).flat_map(|i| [i as f32, i as f32]).collect();
        let blocks = vec![CapturedBlock { out_frame: 10_000, samples, channels: 2 }];
        let segments = vec![
            TransportSegment { out_frame: 10_500, song_frame: 20_000 },
            TransportSegment { out_frame: 11_500, song_frame: 20_000 },
        ];
        let passes = assemble_passes(&blocks, &segments, 100, 12_600, 500);
        assert_eq!(passes.len(), 2);
        assert_eq!(passes[0].channels[0][0], 600.0);
        assert_eq!(passes[0].song_start_frame, 20_000);
        assert_eq!(passes[0].channels[0].len(), 1000);
        assert_eq!(passes[1].channels[0][0], 1600.0);
        assert_eq!(passes[1].channels[0].len(), 1000);
    }

    #[test]
    fn trims_preroll_to_punch_point() {
        let pass = AssembledPass { song_start_frame: 1000, channels: vec![(0..500).map(|i| i as f32).collect()] };
        let out = trim_to_punch(vec![pass], 1200, 100);
        assert_eq!(out[0].song_start_frame, 1200);
        assert_eq!(out[0].channels[0][0], 200.0);
        assert_eq!(out[0].channels[0].len(), 300);
    }
}
