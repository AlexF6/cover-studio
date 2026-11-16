/// Clip de audio no destructivo dentro de la línea de tiempo (Fase 1).
#[derive(Debug, Clone, PartialEq)]
pub struct AudioClip {
    pub id: String,
    pub track_id: String,
    pub take_lane: usize,
    pub start_sample: u64,
    pub source_offset_samples: u64,
    pub length_samples: u64,
    pub fade_in_samples: u64,
    pub fade_out_samples: u64,
    pub clip_gain: f32,
}

/// Estado completo de clips del proyecto para soportar Undo/Redo multinivel.
#[derive(Debug, Clone, PartialEq)]
pub struct TimelineProject {
    pub clips: Vec<AudioClip>,
    undo_stack: Vec<Vec<AudioClip>>,
    redo_stack: Vec<Vec<AudioClip>>,
}

impl TimelineProject {
    pub fn new(clips: Vec<AudioClip>) -> Self {
        Self {
            clips,
            undo_stack: Vec::new(),
            redo_stack: Vec::new(),
        }
    }

    fn push_undo_snapshot(&mut self) {
        self.undo_stack.push(self.clips.clone());
        self.redo_stack.clear();
    }

    pub fn split_clip(&mut self, clip_id: &str, split_sample_timeline: u64) -> Result<(), String> {
        let pos = self
            .clips
            .iter()
            .position(|c| c.id == clip_id)
            .ok_or_else(|| format!("Clip no encontrado: {}", clip_id))?;

        let orig = &self.clips[pos];
        let clip_end = orig.start_sample + orig.length_samples;
        if split_sample_timeline <= orig.start_sample || split_sample_timeline >= clip_end {
            return Err(String::from("El punto de corte debe caer dentro del clip."));
        }

        self.push_undo_snapshot();
        let orig = self.clips.remove(pos);
        let left_len = split_sample_timeline - orig.start_sample;
        let right_len = orig.length_samples - left_len;

        let left = AudioClip {
            id: format!("{}_a", orig.id),
            track_id: orig.track_id.clone(),
            take_lane: orig.take_lane,
            start_sample: orig.start_sample,
            source_offset_samples: orig.source_offset_samples,
            length_samples: left_len,
            fade_in_samples: orig.fade_in_samples.min(left_len),
            fade_out_samples: 0,
            clip_gain: orig.clip_gain,
        };
        let right = AudioClip {
            id: format!("{}_b", orig.id),
            track_id: orig.track_id,
            take_lane: orig.take_lane,
            start_sample: split_sample_timeline,
            source_offset_samples: orig.source_offset_samples + left_len,
            length_samples: right_len,
            fade_in_samples: 0,
            fade_out_samples: orig.fade_out_samples.min(right_len),
            clip_gain: orig.clip_gain,
        };

        self.clips.insert(pos, right);
        self.clips.insert(pos, left);
        Ok(())
    }

    pub fn move_clip(&mut self, clip_id: &str, new_start_sample: u64) -> Result<(), String> {
        let idx = self
            .clips
            .iter()
            .position(|c| c.id == clip_id)
            .ok_or_else(|| format!("Clip no encontrado: {}", clip_id))?;
        self.push_undo_snapshot();
        self.clips[idx].start_sample = new_start_sample;
        Ok(())
    }

    pub fn set_fades(
        &mut self,
        clip_id: &str,
        fade_in_samples: u64,
        fade_out_samples: u64,
    ) -> Result<(), String> {
        let idx = self
            .clips
            .iter()
            .position(|c| c.id == clip_id)
            .ok_or_else(|| format!("Clip no encontrado: {}", clip_id))?;
        self.push_undo_snapshot();
        let max_len = self.clips[idx].length_samples;
        self.clips[idx].fade_in_samples = fade_in_samples.min(max_len);
        self.clips[idx].fade_out_samples = fade_out_samples.min(max_len);
        Ok(())
    }

    pub fn undo(&mut self) -> bool {
        if let Some(prev) = self.undo_stack.pop() {
            self.redo_stack.push(self.clips.clone());
            self.clips = prev;
            true
        } else {
            false
        }
    }

    pub fn redo(&mut self) -> bool {
        if let Some(next) = self.redo_stack.pop() {
            self.undo_stack.push(self.clips.clone());
            self.clips = next;
            true
        } else {
            false
        }
    }
}

/// Evalúa la ganancia aplicada por fades lineales y `clip_gain` en una muestra relativa al inicio del clip.
pub fn sample_envelope_gain(clip: &AudioClip, rel_sample: u64) -> f32 {
    if rel_sample >= clip.length_samples {
        return 0.0;
    }
    let mut env = 1.0f32;
    if clip.fade_in_samples > 0 && rel_sample < clip.fade_in_samples {
        env *= rel_sample as f32 / clip.fade_in_samples as f32;
    }
    let rem = clip.length_samples - 1 - rel_sample;
    if clip.fade_out_samples > 0 && rem < clip.fade_out_samples {
        env *= rem as f32 / clip.fade_out_samples as f32;
    }
    env * clip.clip_gain
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_moves_and_undoes_clip_edits_cleanly() {
        let initial = AudioClip {
            id: String::from("clip1"),
            track_id: String::from("guitar"),
            take_lane: 1,
            start_sample: 0,
            source_offset_samples: 0,
            length_samples: 48_000,
            fade_in_samples: 1000,
            fade_out_samples: 1000,
            clip_gain: 1.0,
        };
        let mut proj = TimelineProject::new(vec![initial]);
        proj.split_clip("clip1", 24_000).expect("split");
        assert_eq!(proj.clips.len(), 2);
        assert_eq!(proj.clips[1].source_offset_samples, 24_000);

        proj.move_clip("clip1_b", 30_000).expect("move");
        assert_eq!(proj.clips[1].start_sample, 30_000);

        assert!(proj.undo());
        assert_eq!(proj.clips[1].start_sample, 24_000);
        assert!(proj.undo());
        assert_eq!(proj.clips.len(), 1);
        assert!(proj.redo());
        assert_eq!(proj.clips.len(), 2);
    }
}
