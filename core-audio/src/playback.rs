/// Modo de monitoreo para pistas armadas durante la grabación.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MonitoringMode {
    /// Silenciado por software (ideal para guitarra acústica o micrófono cercano con audífonos abiertos).
    Off,
    /// Retorno por software de baja latencia a través de la cadena DSP (requiere ASIO4ALL <= 128-256 samples).
    SoftwareLowLatency,
}

/// Rol musical de la pista de grabación del cover.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CoverTrackRole {
    Voice,
    Guitar,
    BackingReference,
}

/// Configuración de armado por pista (soporta captura simultánea de Voz + Guitarra en canales distintos).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrackArmConfig {
    pub track_id: String,
    pub track_name: String,
    pub role: CoverTrackRole,
    pub armed: bool,
    pub input_channel_index: usize,
    pub monitoring: MonitoringMode,
    pub active_take_lane: usize,
}

/// Estado global del transporte del editor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportMode {
    Stopped,
    Playing,
    Recording,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TransportState {
    pub mode: TransportMode,
    pub playhead_samples: u64,
    pub sample_rate_hz: u32,
    pub bpm: f32,
    pub loop_enabled: bool,
    pub loop_start_samples: u64,
    pub loop_end_samples: u64,
    pub pre_roll_bars: u8,
    pub metronome_enabled: bool,
    pub transpose_semitones: i8,
    pub speed_ratio: f32,
}

impl Default for TransportState {
    fn default() -> Self {
        Self {
            mode: TransportMode::Stopped,
            playhead_samples: 0,
            sample_rate_hz: 48_000,
            bpm: 120.0,
            loop_enabled: false,
            loop_start_samples: 0,
            loop_end_samples: 48_000 * 8,
            pre_roll_bars: 1,
            metronome_enabled: false,
            transpose_semitones: 0,
            speed_ratio: 1.0,
        }
    }
}

/// Valida que el armado simultáneo (ej. Voz + Guitarra) tenga asignaciones consistentes
/// dentro de los pines activos del driver ASIO4ALL.
pub fn validate_dual_arm_setup(
    tracks: &[TrackArmConfig],
    available_input_channels: usize,
) -> Result<(), String> {
    let armed: Vec<&TrackArmConfig> = tracks.iter().filter(|t| t.armed).collect();
    if armed.is_empty() {
        return Err(String::from(
            "Debes armar al menos una pista (Voz o Guitarra) antes de iniciar la grabación.",
        ));
    }

    let mut used_channels = Vec::new();
    for track in armed {
        if track.input_channel_index >= available_input_channels {
            return Err(format!(
                "La pista '{}' apunta al canal de entrada {}, pero el driver solo expone {} canal(es) activos.",
                track.track_name,
                track.input_channel_index + 1,
                available_input_channels
            ));
        }
        if used_channels.contains(&track.input_channel_index) {
            return Err(format!(
                "Conflicto de entrada: dos pistas armadas están usando el canal {}.",
                track.input_channel_index + 1
            ));
        }
        used_channels.push(track.input_channel_index);
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_simultaneous_voice_and_guitar_on_distinct_asio4all_channels() {
        let tracks = vec![
            TrackArmConfig {
                track_id: "t_voice".into(),
                track_name: "Voz Principal".into(),
                role: CoverTrackRole::Voice,
                armed: true,
                input_channel_index: 0,
                monitoring: MonitoringMode::Off,
                active_take_lane: 1,
            },
            TrackArmConfig {
                track_id: "t_guitar".into(),
                track_name: "Guitarra".into(),
                role: CoverTrackRole::Guitar,
                armed: true,
                input_channel_index: 1,
                monitoring: MonitoringMode::SoftwareLowLatency,
                active_take_lane: 1,
            },
        ];

        assert!(validate_dual_arm_setup(&tracks, 2).is_ok());
    }

    #[test]
    fn rejects_duplicate_channel_assignment_when_both_tracks_armed() {
        let tracks = vec![
            TrackArmConfig {
                track_id: "t_voice".into(),
                track_name: "Voz".into(),
                role: CoverTrackRole::Voice,
                armed: true,
                input_channel_index: 0,
                monitoring: MonitoringMode::Off,
                active_take_lane: 1,
            },
            TrackArmConfig {
                track_id: "t_guitar".into(),
                track_name: "Guitarra".into(),
                role: CoverTrackRole::Guitar,
                armed: true,
                input_channel_index: 0,
                monitoring: MonitoringMode::Off,
                active_take_lane: 1,
            },
        ];

        let err = validate_dual_arm_setup(&tracks, 2).unwrap_err();
        assert!(err.contains("Conflicto de entrada"));
    }
}
