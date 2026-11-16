#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod engine_cmds;

use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};

use core_audio::loopback::{generate_calibration_burst, measure_loopback_offset};
use core_audio::playback::{
    validate_dual_arm_setup, CoverTrackRole, MonitoringMode, TrackArmConfig,
};
use core_audio::probe::{
    AudioChannelPin, AudioDriverInfo, ChannelDirection, LatencyBreakdown, PinStatus,
};
use core_audio::probe_system_audio_drivers;
use cpal::traits::{DeviceTrait, HostTrait};
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ChannelPinDto {
    index: usize,
    name: String,
    device_group: String,
    direction: &'static str,
    status: &'static str,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExclusivityDiagnosticDto {
    has_conflict: bool,
    blocked_pins: Vec<String>,
    summary: String,
    suggested_action: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LatencyBreakdownDto {
    sample_rate_hz: u32,
    buffer_size_samples: u32,
    input_latency_ms: f64,
    output_latency_ms: f64,
    round_trip_ms: f64,
    calibrated_offset_samples: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AudioDriverDto {
    id: String,
    display_name: String,
    matched_4sio_alias: bool,
    kind: &'static str,
    priority: u8,
    available: bool,
    supports_control_panel: bool,
    supported_sample_rates: Vec<u32>,
    supported_buffer_sizes: Vec<u32>,
    active_sample_rate: u32,
    active_buffer_size: u32,
    channels: Vec<ChannelPinDto>,
    diagnostic: ExclusivityDiagnosticDto,
    latency: LatencyBreakdownDto,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AudioProbeResponse {
    target_os: &'static str,
    detected_4sio_or_asio4all: bool,
    selected_driver_id: Option<String>,
    cpal_hosts: Vec<String>,
    cpal_devices: Vec<String>,
    drivers: Vec<AudioDriverDto>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrackArmInput {
    track_id: String,
    track_name: String,
    role: String,
    armed: bool,
    input_channel_index: usize,
    monitoring: String,
    active_take_lane: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LoopbackCalibrationDto {
    offset_samples: usize,
    offset_ms: f64,
    confidence: f32,
    valid: bool,
    message: String,
}

fn map_pin(pin: &AudioChannelPin) -> ChannelPinDto {
    ChannelPinDto {
        index: pin.index,
        name: pin.name.clone(),
        device_group: pin.device_group.clone(),
        direction: match pin.direction {
            ChannelDirection::Input => "input",
            ChannelDirection::Output => "output",
        },
        status: match pin.status {
            PinStatus::Active => "active",
            PinStatus::Inactive => "inactive",
            PinStatus::BlockedByOtherApp => "blocked",
            PinStatus::SyncError => "sync_error",
        },
    }
}

fn map_latency(lat: &LatencyBreakdown) -> LatencyBreakdownDto {
    LatencyBreakdownDto {
        sample_rate_hz: lat.sample_rate_hz,
        buffer_size_samples: lat.buffer_size_samples,
        input_latency_ms: lat.input_latency_ms,
        output_latency_ms: lat.output_latency_ms,
        round_trip_ms: lat.round_trip_ms,
        calibrated_offset_samples: lat.calibrated_offset_samples,
    }
}

fn map_driver(d: &AudioDriverInfo) -> AudioDriverDto {
    AudioDriverDto {
        id: d.id.clone(),
        display_name: d.display_name.clone(),
        matched_4sio_alias: d.matched_4sio_alias,
        kind: d.kind.as_str(),
        priority: d.priority,
        available: d.available,
        supports_control_panel: d.supports_control_panel,
        supported_sample_rates: d.supported_sample_rates.clone(),
        supported_buffer_sizes: d.supported_buffer_sizes.clone(),
        active_sample_rate: d.active_sample_rate,
        active_buffer_size: d.active_buffer_size,
        channels: d.channels.iter().map(map_pin).collect(),
        diagnostic: ExclusivityDiagnosticDto {
            has_conflict: d.diagnostic.has_conflict,
            blocked_pins: d.diagnostic.blocked_pins.clone(),
            summary: d.diagnostic.summary.clone(),
            suggested_action: d.diagnostic.suggested_action.clone(),
        },
        latency: map_latency(&d.latency),
    }
}

#[tauri::command]
fn probe_audio_drivers() -> AudioProbeResponse {
    let report = probe_system_audio_drivers();
    let cpal_hosts: Vec<String> = cpal::available_hosts()
        .iter()
        .map(|h| format!("{:?}", h))
        .collect();

    let mut cpal_devices = Vec::new();
    let host = cpal::default_host();
    if let Ok(devices) = host.devices() {
        for dev in devices {
            if let Ok(name) = dev.name() {
                cpal_devices.push(name);
            }
        }
    }

    AudioProbeResponse {
        target_os: report.target_os,
        detected_4sio_or_asio4all: report.detected_4sio_or_asio4all,
        selected_driver_id: report.selected_driver_id,
        cpal_hosts,
        cpal_devices,
        drivers: report.drivers.iter().map(map_driver).collect(),
    }
}

#[tauri::command]
fn validate_recording_setup(
    tracks: Vec<TrackArmInput>,
    available_input_channels: usize,
) -> Result<String, String> {
    let configs: Vec<TrackArmConfig> = tracks
        .into_iter()
        .map(|t| TrackArmConfig {
            track_id: t.track_id,
            track_name: t.track_name,
            role: match t.role.as_str() {
                "voice" => CoverTrackRole::Voice,
                "guitar" => CoverTrackRole::Guitar,
                _ => CoverTrackRole::BackingReference,
            },
            armed: t.armed,
            input_channel_index: t.input_channel_index,
            monitoring: if t.monitoring == "software" {
                MonitoringMode::SoftwareLowLatency
            } else {
                MonitoringMode::Off
            },
            active_take_lane: t.active_take_lane,
        })
        .collect();

    validate_dual_arm_setup(&configs, available_input_channels)?;
    Ok(String::from("Configuración de grabación verificada sin conflictos de canal."))
}

#[tauri::command]
fn run_loopback_calibration(
    sample_rate_hz: u32,
    simulated_delay_samples: Option<usize>,
) -> LoopbackCalibrationDto {
    // En Fase 0 permite probar el algoritmo sobre una señal simulada o captura loopback directa.
    let burst = generate_calibration_burst(sample_rate_hz, 12.0);
    let delay = simulated_delay_samples.unwrap_or(256);
    let mut loopback = vec![0.0f32; delay + burst.len() + 512];
    for (idx, sample) in burst.iter().enumerate() {
        loopback[delay + idx] = *sample * 0.85;
    }

    let result = measure_loopback_offset(&burst, &loopback, sample_rate_hz, 0.75);
    LoopbackCalibrationDto {
        offset_samples: result.offset_samples,
        offset_ms: result.offset_ms,
        confidence: result.confidence,
        valid: result.valid,
        message: result.message,
    }
}

#[tauri::command]
fn open_asio_control_panel() -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        let candidates = [
            "C:\\Program Files (x86)\\ASIO4ALL v2\\a4apanel64.exe",
            "C:\\Program Files\\ASIO4ALL v2\\a4apanel64.exe",
        ];
        for path in candidates {
            if std::path::Path::new(path).exists() {
                Command::new(path)
                    .spawn()
                    .map_err(|e| format!("No se pudo abrir ASIO4ALL Panel: {}", e))?;
                return Ok(String::from("Panel de control ASIO4ALL abierto."));
            }
        }
        return Err(String::from(
            "No se encontró el ejecutable del panel ASIO4ALL en las rutas estándar; usa el icono de bandeja o inicia un stream ASIO activo.",
        ));
    }

    #[cfg(not(target_os = "windows"))]
    {
        Err(String::from(
            "El panel nativo de ASIO4ALL solo está disponible al ejecutar en Windows.",
        ))
    }
}

#[tauri::command]
fn check_ai_worker_health() -> Result<serde_json::Value, String> {
    let worker_path = PathBuf::from("../ai-worker/worker.py");
    let resolved = if worker_path.exists() {
        worker_path
    } else {
        PathBuf::from("ai-worker/worker.py")
    };

    let python_bin = if cfg!(target_os = "windows") {
        "python"
    } else {
        "python3"
    };

    let mut child = Command::new(python_bin)
        .arg(&resolved)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("No se pudo iniciar ai-worker: {}", e))?;

    {
        let stdin = child
            .stdin
            .as_mut()
            .ok_or_else(|| String::from("stdin no disponible en ai-worker"))?;
        writeln!(
            stdin,
            "{{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"check_accelerators\",\"params\":{{}}}}"
        )
        .map_err(|e| format!("Error enviando JSON-RPC a ai-worker: {}", e))?;
    }

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| String::from("stdout no disponible en ai-worker"))?;
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    reader
        .read_line(&mut line)
        .map_err(|e| format!("Error leyendo respuesta de ai-worker: {}", e))?;

    let _ = child.wait();
    serde_json::from_str(&line)
        .map_err(|e| format!("Respuesta inválida desde ai-worker: {} ({})", e, line))
}

fn main() {
    let backend = std::sync::Arc::new((
        std::sync::Mutex::new(engine_cmds::BackendInner::default()),
        std::sync::Condvar::new(),
    ));
    engine_cmds::spawn_backend(backend.clone());

    let app = tauri::Builder::default()
        .manage(engine_cmds::EngineState(std::sync::Arc::new(
            core_audio::engine::native::NativeEngine::start(),
        )))
        .manage(engine_cmds::BackendState(backend))
        .invoke_handler(tauri::generate_handler![
            probe_audio_drivers,
            validate_recording_setup,
            run_loopback_calibration,
            open_asio_control_panel,
            check_ai_worker_health,
            engine_cmds::backend_url,
            engine_cmds::engine_list_devices,
            engine_cmds::engine_open,
            engine_cmds::engine_close,
            engine_cmds::engine_load_song,
            engine_cmds::engine_unload_song,
            engine_cmds::engine_play,
            engine_cmds::engine_stop,
            engine_cmds::engine_sync,
            engine_cmds::engine_status,
            engine_cmds::engine_record_start,
            engine_cmds::engine_record_stop,
            engine_cmds::engine_delete_take,
            engine_cmds::engine_export_mix,
            engine_cmds::engine_export_take,
            engine_cmds::engine_calibrate
        ])
        .build(tauri::generate_context!())
        .expect("error al iniciar Cover Studio");

    app.run(|handle, event| {
        if let tauri::RunEvent::Exit = event {
            use tauri::Manager;
            engine_cmds::kill_backend(&handle.state::<engine_cmds::BackendState>());
        }
    });
}
