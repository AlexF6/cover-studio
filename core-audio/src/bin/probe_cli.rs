use std::env;
use std::fs;
use std::path::Path;

use core_audio::analyzer::{analyze_mono_audio, read_wav_mono};
use core_audio::dsp::{pitch_shift_semitones, write_wav_pcm16};
use core_audio::guitar_tab::{map_notes_to_guitar_tab, GuitarTuning};
use core_audio::loopback::{generate_calibration_burst, measure_loopback_offset};
use core_audio::midi_export::encode_notes_to_midi_bytes;
use core_audio::playback::{
    validate_dual_arm_setup, CoverTrackRole, MonitoringMode, TrackArmConfig,
};
use core_audio::probe::{
    build_driver_candidates_from_registry, diagnose_pins, estimate_latency, select_best_driver,
    AsioRegistryEntry, AudioChannelPin, AudioDriverInfo, ChannelDirection, PinStatus,
};
use core_audio::{probe_system_audio_drivers, SystemAudioProbeReport};

fn escape_json(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 4);
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 32 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn pin_to_json(pin: &AudioChannelPin) -> String {
    let dir = match pin.direction {
        ChannelDirection::Input => "input",
        ChannelDirection::Output => "output",
    };
    let status = match pin.status {
        PinStatus::Active => "active",
        PinStatus::Inactive => "inactive",
        PinStatus::BlockedByOtherApp => "blocked",
        PinStatus::SyncError => "sync_error",
    };
    format!(
        "{{\"index\":{},\"name\":\"{}\",\"deviceGroup\":\"{}\",\"direction\":\"{}\",\"status\":\"{}\"}}",
        pin.index,
        escape_json(&pin.name),
        escape_json(&pin.device_group),
        dir,
        status
    )
}

fn driver_to_json(d: &AudioDriverInfo) -> String {
    let pins: Vec<String> = d.channels.iter().map(pin_to_json).collect();
    let blocked: Vec<String> = d
        .diagnostic
        .blocked_pins
        .iter()
        .map(|s| format!("\"{}\"", escape_json(s)))
        .collect();
    let rates: Vec<String> = d
        .supported_sample_rates
        .iter()
        .map(|r| r.to_string())
        .collect();
    let bufs: Vec<String> = d
        .supported_buffer_sizes
        .iter()
        .map(|b| b.to_string())
        .collect();

    format!(
        "{{\"id\":\"{}\",\"displayName\":\"{}\",\"matched4sioAlias\":{},\"kind\":\"{}\",\"priority\":{},\"available\":{},\"supportsControlPanel\":{},\"supportedSampleRates\":[{}],\"supportedBufferSizes\":[{}],\"activeSampleRate\":{},\"activeBufferSize\":{},\"channels\":[{}],\"diagnostic\":{{\"hasConflict\":{},\"blockedPins\":[{}],\"summary\":\"{}\",\"suggestedAction\":\"{}\"}},\"latency\":{{\"sampleRateHz\":{},\"bufferSizeSamples\":{},\"inputLatencyMs\":{:.3},\"outputLatencyMs\":{:.3},\"roundTripMs\":{:.3},\"calibratedOffsetSamples\":{}}}}}",
        escape_json(&d.id),
        escape_json(&d.display_name),
        d.matched_4sio_alias,
        d.kind.as_str(),
        d.priority,
        d.available,
        d.supports_control_panel,
        rates.join(","),
        bufs.join(","),
        d.active_sample_rate,
        d.active_buffer_size,
        pins.join(","),
        d.diagnostic.has_conflict,
        blocked.join(","),
        escape_json(&d.diagnostic.summary),
        escape_json(&d.diagnostic.suggested_action),
        d.latency.sample_rate_hz,
        d.latency.buffer_size_samples,
        d.latency.input_latency_ms,
        d.latency.output_latency_ms,
        d.latency.round_trip_ms,
        d.latency.calibrated_offset_samples
    )
}

fn report_to_json(report: &SystemAudioProbeReport) -> String {
    let drivers_json: Vec<String> = report.drivers.iter().map(driver_to_json).collect();
    let selected = match &report.selected_driver_id {
        Some(id) => format!("\"{}\"", escape_json(id)),
        None => String::from("null"),
    };
    format!(
        "{{\"targetOs\":\"{}\",\"detected4sioOrAsio4all\":{},\"selectedDriverId\":{},\"cpalHosts\":[],\"cpalDevices\":[],\"drivers\":[{}]}}",
        escape_json(report.target_os),
        report.detected_4sio_or_asio4all,
        selected,
        drivers_json.join(",")
    )
}

fn simulated_windows_4sio_report(with_conflict: bool) -> SystemAudioProbeReport {
    let entries = vec![AsioRegistryEntry {
        key_name: String::from("ASIO4ALL v2"),
        clsid: String::from("{232685C6-6548-49D8-846D-4141A3EF7560}"),
        description: String::from("ASIO4ALL v2"),
        dll_path: Some(String::from("C:\\Program Files\\ASIO4ALL v2\\asio4all64.dll")),
        dll_exists: true,
    }];
    let mut drivers = build_driver_candidates_from_registry(&entries);
    if let Some(asio) = drivers.first_mut() {
        let out_status = if with_conflict {
            PinStatus::BlockedByOtherApp
        } else {
            PinStatus::Active
        };
        let pins = vec![
            AudioChannelPin {
                index: 0,
                name: String::from("Micrófono USB Condenser (Ch 1)"),
                device_group: String::from("USB Audio CODEC"),
                direction: ChannelDirection::Input,
                status: PinStatus::Active,
            },
            AudioChannelPin {
                index: 1,
                name: String::from("Guitarra Hi-Z / USB Link (Ch 2)"),
                device_group: String::from("GuitarLink USB"),
                direction: ChannelDirection::Input,
                status: PinStatus::Active,
            },
            AudioChannelPin {
                index: 2,
                name: String::from("Realtek HD Audio Output 1-2"),
                device_group: String::from("Realtek High Definition Audio"),
                direction: ChannelDirection::Output,
                status: out_status,
            },
        ];
        asio.diagnostic = diagnose_pins(&pins);
        asio.channels = pins;
        asio.latency = estimate_latency(48_000, 128, 128, 0);
    }

    let selected_driver_id = select_best_driver(&drivers).map(|d| d.id.clone());
    let detected = drivers.iter().any(|d| d.available && d.matched_4sio_alias);
    SystemAudioProbeReport {
        target_os: "windows-simulated",
        detected_4sio_or_asio4all: detected,
        selected_driver_id,
        drivers,
    }
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let cmd = args.get(1).map(|s| s.as_str()).unwrap_or("probe");

    match cmd {
        "probe" => {
            let mode = args.get(2).map(|s| s.as_str()).unwrap_or("native");
            let report = match mode {
                "sim-4sio" => simulated_windows_4sio_report(false),
                "sim-4sio-conflict" => simulated_windows_4sio_report(true),
                _ => probe_system_audio_drivers(),
            };
            println!("{}", report_to_json(&report));
        }
        "calibrate" => {
            let sr: u32 = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(48_000);
            let delay: usize = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(288);
            let burst = generate_calibration_burst(sr, 12.0);
            let mut loopback = vec![0.0f32; delay + burst.len() + 512];
            for (i, s) in burst.iter().enumerate() {
                loopback[delay + i] = *s * 0.85;
            }
            let res = measure_loopback_offset(&burst, &loopback, sr, 0.75);
            println!(
                "{{\"offsetSamples\":{},\"offsetMs\":{:.3},\"confidence\":{:.4},\"valid\":{},\"message\":\"{}\"}}",
                res.offset_samples,
                res.offset_ms,
                res.confidence,
                res.valid,
                escape_json(&res.message)
            );
        }
        "validate-dual" => {
            let ch0: usize = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(0);
            let ch1: usize = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(1);
            let max_in: usize = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(2);
            let tracks = vec![
                TrackArmConfig {
                    track_id: String::from("voice"),
                    track_name: String::from("Voz Principal"),
                    role: CoverTrackRole::Voice,
                    armed: true,
                    input_channel_index: ch0,
                    monitoring: MonitoringMode::Off,
                    active_take_lane: 1,
                },
                TrackArmConfig {
                    track_id: String::from("guitar"),
                    track_name: String::from("Guitarra"),
                    role: CoverTrackRole::Guitar,
                    armed: true,
                    input_channel_index: ch1,
                    monitoring: MonitoringMode::Off,
                    active_take_lane: 1,
                },
            ];
            match validate_dual_arm_setup(&tracks, max_in) {
                Ok(()) => println!("{{\"ok\":true,\"message\":\"Validación Rust OK: Voz y Guitarra listas en canales independientes.\"}}"),
                Err(e) => println!("{{\"ok\":false,\"message\":\"{}\"}}", escape_json(&e)),
            }
        }
        "analyze" => {
            let wav_path = match args.get(2) {
                Some(p) => Path::new(p),
                None => {
                    eprintln!("Uso: probe_cli analyze <archivo.wav> [standard|dropd|eb]");
                    std::process::exit(1);
                }
            };
            let tuning = match args.get(3).map(|s| s.as_str()) {
                Some("dropd") => GuitarTuning::DropD,
                Some("eb") => GuitarTuning::HalfStepDown,
                _ => GuitarTuning::StandardE,
            };
            match read_wav_mono(wav_path) {
                Ok((sr, samples)) => {
                    let res = analyze_mono_audio(&samples, sr);
                    let tab = map_notes_to_guitar_tab(&res.notes, tuning, 0);
                    let peaks: Vec<String> =
                        res.waveform_peaks.iter().map(|v| format!("{:.3}", v)).collect();
                    let chords: Vec<String> = res
                        .chords
                        .iter()
                        .map(|c| {
                            format!(
                                "{{\"startSec\":{:.3},\"endSec\":{:.3},\"chord\":\"{}\",\"confidence\":{:.3}}}",
                                c.start_sec,
                                c.end_sec,
                                escape_json(&c.chord),
                                c.confidence
                            )
                        })
                        .collect();
                    let notes: Vec<String> = res
                        .notes
                        .iter()
                        .map(|n| {
                            format!(
                                "{{\"startSec\":{:.3},\"endSec\":{:.3},\"midi\":{},\"noteName\":\"{}\",\"confidence\":{:.3}}}",
                                n.start_sec,
                                n.end_sec,
                                n.midi,
                                escape_json(&n.note_name),
                                n.confidence
                            )
                        })
                        .collect();
                    let tab_json: Vec<String> = tab
                        .iter()
                        .map(|t| {
                            format!(
                                "{{\"startSec\":{:.3},\"endSec\":{:.3},\"midi\":{},\"noteName\":\"{}\",\"stringIdx\":{},\"fret\":{},\"confidence\":{:.3}}}",
                                t.start_sec,
                                t.end_sec,
                                t.midi,
                                escape_json(&t.note_name),
                                t.string_idx,
                                t.fret,
                                t.confidence
                            )
                        })
                        .collect();

                    println!(
                        "{{\"durationSec\":{:.3},\"sampleRateHz\":{},\"bpm\":{:.1},\"detectedKey\":\"{}\",\"waveformPeaks\":[{}],\"chords\":[{}],\"notes\":[{}],\"guitarTab\":[{}]}}",
                        res.duration_sec,
                        res.sample_rate_hz,
                        res.bpm,
                        escape_json(&res.detected_key),
                        peaks.join(","),
                        chords.join(","),
                        notes.join(","),
                        tab_json.join(",")
                    );
                }
                Err(e) => {
                    eprintln!("{}", e);
                    std::process::exit(1);
                }
            }
        }
        "export-midi" => {
            let wav_path = match args.get(2) {
                Some(p) => Path::new(p),
                None => std::process::exit(1),
            };
            let out_mid = match args.get(3) {
                Some(p) => Path::new(p),
                None => std::process::exit(1),
            };
            let transpose: i8 = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(0);
            match read_wav_mono(wav_path) {
                Ok((sr, samples)) => {
                    let mut res = analyze_mono_audio(&samples, sr);
                    if transpose != 0 {
                        for n in &mut res.notes {
                            n.midi = (n.midi as i16 + transpose as i16).clamp(0, 127) as u8;
                        }
                    }
                    let midi_bytes = encode_notes_to_midi_bytes(&res.notes, res.bpm);
                    if let Err(e) = fs::write(out_mid, midi_bytes) {
                        eprintln!("{}", e);
                        std::process::exit(1);
                    }
                    println!("{{\"ok\":true,\"notesCount\":{},\"bpm\":{:.1}}}", res.notes.len(), res.bpm);
                }
                Err(e) => {
                    eprintln!("{}", e);
                    std::process::exit(1);
                }
            }
        }
        "pitch-shift" => {
            let in_wav = match args.get(2) {
                Some(p) => Path::new(p),
                None => std::process::exit(1),
            };
            let out_wav = match args.get(3) {
                Some(p) => Path::new(p),
                None => std::process::exit(1),
            };
            let semitones: i8 = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(0);
            match read_wav_mono(in_wav) {
                Ok((sr, samples)) => {
                    let shifted = pitch_shift_semitones(&samples, sr, semitones);
                    if let Err(e) = write_wav_pcm16(out_wav, &shifted, sr, 1) {
                        eprintln!("{}", e);
                        std::process::exit(1);
                    }
                    println!("{{\"ok\":true,\"semitones\":{},\"samples\":{}}}", semitones, shifted.len());
                }
                Err(e) => {
                    eprintln!("{}", e);
                    std::process::exit(1);
                }
            }
        }
        _ => {
            eprintln!("Comando desconocido: {}", cmd);
            std::process::exit(1);
        }
    }
}
