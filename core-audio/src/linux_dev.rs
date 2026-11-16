use std::fs;
use std::path::Path;

use crate::probe::{
    estimate_latency, AudioChannelPin, AudioDriverInfo, ChannelDirection, DriverKind,
    ExclusivityDiagnostic, PinStatus,
};

/// Parsea `/proc/asound/cards` para enumerar tarjetas ALSA en el entorno Linux de desarrollo.
pub fn parse_proc_asound_cards(contents: &str) -> Vec<(u32, String)> {
    let mut cards = Vec::new();
    for line in contents.lines() {
        let trimmed = line.trim_start();
        let Some(bracket_pos) = trimmed.find('[') else {
            continue;
        };
        let prefix = trimmed[..bracket_pos].trim();
        if let Ok(card_idx) = prefix.parse::<u32>() {
            let label = trimmed[bracket_pos..]
                .split(" - ")
                .nth(1)
                .unwrap_or(trimmed)
                .trim()
                .to_string();
            cards.push((card_idx, label));
        }
    }
    cards
}

/// Sondeo ligero para el entorno Linux de desarrollo (PipeWire / ALSA / detección opcional de WineASIO).
pub fn probe_linux_dev_drivers() -> Vec<AudioDriverInfo> {
    let mut drivers = Vec::new();

    let cards = fs::read_to_string("/proc/asound/cards")
        .map(|s| parse_proc_asound_cards(&s))
        .unwrap_or_default();

    let wineasio_present = Path::new("/usr/lib/x86_64-linux-gnu/wine/wineasio.dll").exists()
        || Path::new("/usr/lib/wine/x86_64-windows/wineasio64.dll").exists();

    if wineasio_present {
        drivers.push(AudioDriverInfo {
            id: String::from("linux:wineasio"),
            display_name: String::from("WineASIO (Puente 4SIO/ASIO en Linux)"),
            matched_4sio_alias: true,
            kind: DriverKind::WineAsio,
            priority: 85,
            available: true,
            supports_control_panel: false,
            supported_sample_rates: vec![44100, 48000],
            supported_buffer_sizes: vec![128, 256, 512],
            active_sample_rate: 48000,
            active_buffer_size: 128,
            channels: Vec::new(),
            diagnostic: ExclusivityDiagnostic {
                has_conflict: false,
                blocked_pins: Vec::new(),
                summary: String::from("WineASIO detectado en entorno Linux."),
                suggested_action: String::new(),
            },
            latency: estimate_latency(48000, 128, 128, 0),
        });
    }

    let mut pins = Vec::new();
    for (idx, (_, card_name)) in cards.iter().enumerate() {
        pins.push(AudioChannelPin {
            index: idx * 2,
            name: format!("{} (Entrada Dev)", card_name),
            device_group: card_name.clone(),
            direction: ChannelDirection::Input,
            status: PinStatus::Active,
        });
        pins.push(AudioChannelPin {
            index: idx * 2 + 1,
            name: format!("{} (Salida Dev)", card_name),
            device_group: card_name.clone(),
            direction: ChannelDirection::Output,
            status: PinStatus::Active,
        });
    }

    if pins.is_empty() {
        pins.push(AudioChannelPin {
            index: 0,
            name: String::from("PipeWire Virtual Input (Dev)"),
            device_group: String::from("PipeWire Dev"),
            direction: ChannelDirection::Input,
            status: PinStatus::Active,
        });
        pins.push(AudioChannelPin {
            index: 1,
            name: String::from("PipeWire Virtual Output (Dev)"),
            device_group: String::from("PipeWire Dev"),
            direction: ChannelDirection::Output,
            status: PinStatus::Active,
        });
    }

    drivers.push(AudioDriverInfo {
        id: String::from("linux:pipewire_dev"),
        display_name: String::from("Linux PipeWire / ALSA (Modo Desarrollo)"),
        matched_4sio_alias: false,
        kind: DriverKind::PipeWire,
        priority: 75,
        available: true,
        supports_control_panel: false,
        supported_sample_rates: vec![44100, 48000],
        supported_buffer_sizes: vec![128, 256, 512],
        active_sample_rate: 48000,
        active_buffer_size: 128,
        channels: pins,
        diagnostic: ExclusivityDiagnostic {
            has_conflict: false,
            blocked_pins: Vec::new(),
            summary: format!(
                "Backend Linux dev activo ({} tarjeta(s) ALSA detectada(s)). El target Windows usará ASIO4ALL (4SIO).",
                cards.len()
            ),
            suggested_action: String::new(),
        },
        latency: estimate_latency(48000, 128, 128, 0),
    });

    drivers
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_proc_asound_cards_format() {
        let sample = "\
 0 [PCH            ]: HDA-Intel - HDA Intel PCH
                      HDA Intel PCH at 0xf7000000 irq 130
 1 [USB            ]: USB-Audio - Focusrite Scarlett Solo
                      Focusrite Scarlett Solo at usb-0000:00:14.0-2, high speed
";
        let parsed = parse_proc_asound_cards(sample);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0], (0, String::from("HDA Intel PCH")));
        assert_eq!(parsed[1], (1, String::from("Focusrite Scarlett Solo")));
    }
}
