use crate::analyzer::NoteEvent;

fn push_vlq(out: &mut Vec<u8>, mut value: u32) {
    let mut buffer = [0u8; 5];
    let mut idx = 0usize;
    buffer[idx] = (value & 0x7F) as u8;
    value >>= 7;
    while value > 0 {
        idx += 1;
        buffer[idx] = ((value & 0x7F) | 0x80) as u8;
        value >>= 7;
    }
    for i in (0..=idx).rev() {
        out.push(buffer[i]);
    }
}

/// Exporta una lista de notas a un archivo Standard MIDI File (SMF Format 0) listo para Guitar Pro / DAW.
pub fn encode_notes_to_midi_bytes(notes: &[NoteEvent], bpm: f32) -> Vec<u8> {
    const PPQ: u16 = 480;
    let clamped_bpm = if bpm.is_finite() && bpm >= 40.0 && bpm <= 240.0 {
        bpm
    } else {
        120.0
    };
    let us_per_quarter = (60_000_000.0 / clamped_bpm).round() as u32;
    let ticks_per_sec = (PPQ as f64) * (clamped_bpm as f64 / 60.0);

    #[derive(Clone, Copy)]
    struct MidiEv {
        tick: u32,
        status: u8,
        data1: u8,
        data2: u8,
    }

    let mut events = Vec::with_capacity(notes.len() * 2);
    for n in notes {
        let on_tick = (n.start_sec.max(0.0) * ticks_per_sec).round() as u32;
        let off_tick = (n.end_sec.max(n.start_sec + 0.05) * ticks_per_sec).round() as u32;
        let velocity = ((n.confidence.clamp(0.25, 1.0)) * 115.0).round() as u8;
        let pitch = n.midi.min(127);

        events.push(MidiEv {
            tick: on_tick,
            status: 0x90,
            data1: pitch,
            data2: velocity,
        });
        events.push(MidiEv {
            tick: off_tick.max(on_tick + 1),
            status: 0x80,
            data1: pitch,
            data2: 0,
        });
    }

    // Ordenar cronológicamente; en el mismo tick procesar Note Off antes que Note On
    events.sort_by_key(|e| (e.tick, if e.status == 0x80 { 0u8 } else { 1u8 }, e.data1));

    let mut track = Vec::new();
    // Meta Tempo event (delta=0, FF 51 03 tt tt tt)
    track.extend_from_slice(&[
        0x00,
        0xFF,
        0x51,
        0x03,
        ((us_per_quarter >> 16) & 0xFF) as u8,
        ((us_per_quarter >> 8) & 0xFF) as u8,
        (us_per_quarter & 0xFF) as u8,
    ]);
    // Program Change a Guitarra Eléctrica Limpia (GM Program 27 = Electric Guitar Clean)
    track.extend_from_slice(&[0x00, 0xC0, 27]);

    let mut last_tick = 0u32;
    for ev in events {
        let delta = ev.tick.saturating_sub(last_tick);
        last_tick = ev.tick;
        push_vlq(&mut track, delta);
        track.push(ev.status);
        track.push(ev.data1);
        track.push(ev.data2);
    }

    // End of Track meta event
    track.extend_from_slice(&[0x00, 0xFF, 0x2F, 0x00]);

    let mut smf = Vec::with_capacity(14 + 8 + track.len());
    // MThd header (Format 0, 1 track, 480 PPQ)
    smf.extend_from_slice(b"MThd");
    smf.extend_from_slice(&6u32.to_be_bytes());
    smf.extend_from_slice(&0u16.to_be_bytes());
    smf.extend_from_slice(&1u16.to_be_bytes());
    smf.extend_from_slice(&PPQ.to_be_bytes());

    // MTrk chunk
    smf.extend_from_slice(b"MTrk");
    smf.extend_from_slice(&(track.len() as u32).to_be_bytes());
    smf.extend_from_slice(&track);

    smf
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_valid_smf_midi_header_and_note_events() {
        let notes = vec![
            NoteEvent {
                start_sec: 0.0,
                end_sec: 0.5,
                midi: 40,
                note_name: String::from("E2"),
                confidence: 0.9,
            },
            NoteEvent {
                start_sec: 0.5,
                end_sec: 1.0,
                midi: 43,
                note_name: String::from("G2"),
                confidence: 0.85,
            },
        ];

        let bytes = encode_notes_to_midi_bytes(&notes, 120.0);
        assert_eq!(&bytes[0..4], b"MThd");
        assert_eq!(&bytes[14..18], b"MTrk");
        // Termina con End of Track FF 2F 00
        assert_eq!(&bytes[bytes.len() - 3..], &[0xFF, 0x2F, 0x00]);
    }
}
