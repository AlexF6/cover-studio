use crate::analyzer::NoteEvent;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GuitarTuning {
    /// E2 A2 D3 G3 B3 E4
    StandardE,
    /// D2 A2 D3 G3 B3 E4
    DropD,
    /// Eb2 Ab2 Db3 Gb3 Bb3 Eb4
    HalfStepDown,
}

impl GuitarTuning {
    /// Cuerdas desde la 6ta (más grave, índice 0) hasta la 1ra (más aguda, índice 5).
    pub fn open_midis(&self) -> [u8; 6] {
        match self {
            GuitarTuning::StandardE => [40, 45, 50, 55, 59, 64],
            GuitarTuning::DropD => [38, 45, 50, 55, 59, 64],
            GuitarTuning::HalfStepDown => [39, 44, 49, 54, 58, 63],
        }
    }

    pub fn string_labels(&self) -> [&'static str; 6] {
        match self {
            GuitarTuning::StandardE => ["E", "A", "D", "G", "B", "e"],
            GuitarTuning::DropD => ["D", "A", "D", "G", "B", "e"],
            GuitarTuning::HalfStepDown => ["Eb", "Ab", "Db", "Gb", "Bb", "eb"],
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct TabNoteEvent {
    pub start_sec: f64,
    pub end_sec: f64,
    pub midi: u8,
    pub note_name: String,
    /// Índice de cuerda: 0 = 6ta grave (E), 5 = 1ra aguda (e).
    pub string_idx: u8,
    pub fret: u8,
    pub confidence: f32,
}

/// Genera todas las posiciones válidas `(string_idx, fret)` en el diapasón (trastes 0..=22) para un MIDI.
pub fn candidate_positions(midi: u8, tuning: GuitarTuning, max_fret: u8) -> Vec<(u8, u8)> {
    let opens = tuning.open_midis();
    let mut candidates = Vec::new();
    for (s_idx, &open_midi) in opens.iter().enumerate() {
        if midi >= open_midi {
            let fret = midi - open_midi;
            if fret <= max_fret {
                candidates.push((s_idx as u8, fret));
            }
        }
    }
    candidates
}

fn clamp_to_guitar_range(midi: u8, tuning: GuitarTuning, max_fret: u8) -> u8 {
    let opens = tuning.open_midis();
    let min_midi = opens[0];
    let max_midi = opens[5] + max_fret;
    let mut m = midi;
    while m < min_midi {
        m = m.saturating_add(12);
    }
    while m > max_midi {
        m = m.saturating_sub(12);
    }
    m
}

/// Mapea una secuencia de notas MIDI a posiciones ergonómicas de tablatura usando programación dinámica
/// para evitar saltos innecesarios de mano por el mástil.
pub fn map_notes_to_guitar_tab(
    notes: &[NoteEvent],
    tuning: GuitarTuning,
    transpose_semitones: i8,
) -> Vec<TabNoteEvent> {
    if notes.is_empty() {
        return Vec::new();
    }

    const MAX_FRET: u8 = 22;
    let mut layer_candidates: Vec<Vec<(u8, u8, u8)>> = Vec::with_capacity(notes.len());

    for n in notes {
        let shifted = (n.midi as i16 + transpose_semitones as i16).clamp(24, 108) as u8;
        let playable_midi = clamp_to_guitar_range(shifted, tuning, MAX_FRET);
        let cands = candidate_positions(playable_midi, tuning, MAX_FRET);
        let with_midi: Vec<(u8, u8, u8)> = if cands.is_empty() {
            vec![(0, 0, playable_midi)]
        } else {
            cands.into_iter().map(|(s, f)| (s, f, playable_midi)).collect()
        };
        layer_candidates.push(with_midi);
    }

    // DP hacia adelante: costo por distancia de traste + cambio de cuerda + preferencia leve zona cómoda (0..12)
    let n_len = layer_candidates.len();
    let mut dp_cost: Vec<Vec<f32>> = Vec::with_capacity(n_len);
    let mut dp_prev: Vec<Vec<usize>> = Vec::with_capacity(n_len);

    let first_costs: Vec<f32> = layer_candidates[0]
        .iter()
        .map(|&(_s, f, _)| {
            let high_fret_penalty = if f > 12 { (f - 12) as f32 * 0.45 } else { 0.0 };
            let open_bonus = if f == 0 { -0.5 } else { 0.0 };
            (f as f32) * 0.15 + high_fret_penalty + open_bonus
        })
        .collect();
    dp_cost.push(first_costs);
    dp_prev.push(vec![0; layer_candidates[0].len()]);

    for i in 1..n_len {
        let prev_cands = &layer_candidates[i - 1];
        let curr_cands = &layer_candidates[i];
        let mut cur_costs = Vec::with_capacity(curr_cands.len());
        let mut cur_prev = Vec::with_capacity(curr_cands.len());

        for &(cs, cf, _) in curr_cands {
            let mut best_cost = f32::MAX;
            let mut best_p = 0usize;
            for (p_idx, &(ps, pf, _)) in prev_cands.iter().enumerate() {
                let fret_jump = if cf == 0 || pf == 0 {
                    0.8
                } else {
                    (cf as f32 - pf as f32).abs()
                };
                let string_jump = (cs as f32 - ps as f32).abs() * 0.65;
                let high_penalty = if cf > 14 { (cf - 14) as f32 * 0.3 } else { 0.0 };
                let cost = dp_cost[i - 1][p_idx] + fret_jump + string_jump + high_penalty;
                if cost < best_cost {
                    best_cost = cost;
                    best_p = p_idx;
                }
            }
            cur_costs.push(best_cost);
            cur_prev.push(best_p);
        }

        dp_cost.push(cur_costs);
        dp_prev.push(cur_prev);
    }

    // Backtracking
    let mut chosen_indices = vec![0usize; n_len];
    let mut best_last = 0usize;
    let mut best_last_cost = f32::MAX;
    for (idx, &c) in dp_cost[n_len - 1].iter().enumerate() {
        if c < best_last_cost {
            best_last_cost = c;
            best_last = idx;
        }
    }
    chosen_indices[n_len - 1] = best_last;
    for i in (1..n_len).rev() {
        chosen_indices[i - 1] = dp_prev[i][chosen_indices[i]];
    }

    notes
        .iter()
        .enumerate()
        .map(|(i, n)| {
            let (string_idx, fret, playable_midi) = layer_candidates[i][chosen_indices[i]];
            TabNoteEvent {
                start_sec: n.start_sec,
                end_sec: n.end_sec,
                midi: playable_midi,
                note_name: crate::analyzer::midi_to_note_name(playable_midi),
                string_idx,
                fret,
                confidence: n.confidence,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_rock_riff_ergonomically_along_low_strings() {
        // Riff E2 (40) -> G2 (43) -> A2 (45) -> B2 (47) -> A2 (45) -> G2 (43)
        let midis = [40u8, 43, 45, 47, 45, 43];
        let notes: Vec<NoteEvent> = midis
            .iter()
            .enumerate()
            .map(|(i, &m)| NoteEvent {
                start_sec: i as f64 * 0.25,
                end_sec: (i + 1) as f64 * 0.25,
                midi: m,
                note_name: crate::analyzer::midi_to_note_name(m),
                confidence: 0.9,
            })
            .collect();

        let tab = map_notes_to_guitar_tab(&notes, GuitarTuning::StandardE, 0);
        assert_eq!(tab.len(), 6);
        assert_eq!((tab[0].string_idx, tab[0].fret), (0, 0)); // E2 al aire en 6ta
        assert_eq!((tab[1].string_idx, tab[1].fret), (0, 3)); // G2 traste 3 en 6ta
        // Ningún salto absurdo > 5 trastes en este riff
        for w in tab.windows(2) {
            assert!((w[0].fret as i16 - w[1].fret as i16).abs() <= 5);
        }
    }
}
