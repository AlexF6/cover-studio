//! Comandos Tauri del motor de audio nativo (cpal) y del backend de análisis local.

use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use core_audio::engine::native::{
    ExportKind, NativeEngine, OpenRequest, RecordRequest, SyncParams, TakeGain, TakeInfo,
};
use serde::{Deserialize, Serialize};
use tauri::State;

pub struct EngineState(pub Arc<NativeEngine>);

// ——— DTOs ———

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceDto {
    name: String,
    channels: u16,
    default_sample_rate: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceListDto {
    hosts: Vec<String>,
    host: String,
    inputs: Vec<DeviceDto>,
    outputs: Vec<DeviceDto>,
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenDto {
    host: Option<String>,
    input: Option<String>,
    output: Option<String>,
    #[serde(default = "default_true")]
    raw_input: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineInfoDto {
    host: String,
    input: Option<String>,
    output: String,
    sample_rate: u32,
    input_channels: u16,
    output_channels: u16,
    warning: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusDto {
    open: bool,
    playing: bool,
    recording: bool,
    song_sec: f64,
    count_in_beats_left: u32,
    levels: [f32; 2],
    tuner_freq: Option<f32>,
    segments: usize,
    sample_rate: u32,
    input_block: u32,
    output_block: u32,
    error: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TakeGainDto {
    id: u64,
    gain: f32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncDto {
    loop_enabled: bool,
    loop_start_sec: f64,
    loop_end_sec: f64,
    metronome_enabled: bool,
    bpm: f64,
    beat_offset_sec: f64,
    metronome_volume: f32,
    backing_volume: f32,
    karaoke: bool,
    monitor: [bool; 2],
    monitor_volume: f32,
    input_gain_db: f32,
    tuner_channel: usize,
    takes: Vec<TakeGainDto>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArmedDto {
    track_id: String,
    channel: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordDto {
    start_sec: f64,
    punch_sec: f64,
    count_in_beats: u32,
    bpm: f64,
    armed: Vec<ArmedDto>,
    latency_ms: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TakeDto {
    id: u64,
    track_id: String,
    start_sec: f64,
    duration_sec: f64,
    peak_db: f32,
    peaks: Vec<f32>,
    path: String,
}

impl From<TakeInfo> for TakeDto {
    fn from(t: TakeInfo) -> Self {
        Self {
            id: t.id,
            track_id: t.track_id,
            start_sec: t.start_sec,
            duration_sec: t.duration_sec,
            peak_db: t.peak_db,
            peaks: t.peaks,
            path: t.path.display().to_string(),
        }
    }
}

// ——— Rutas ———

fn cache_dir() -> PathBuf {
    std::env::var_os("COVER_CACHE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir().join("cover_studio_cache"))
}

fn exports_dir() -> PathBuf {
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from);
    home.map(|h| h.join("Downloads"))
        .filter(|d| d.is_dir())
        .unwrap_or_else(|| cache_dir().join("exports"))
        .join("Cover Studio")
}

/// Nombre de archivo seguro y sin colisiones dentro de la carpeta de exportación.
fn export_path(file_name: &str) -> PathBuf {
    let clean: String = file_name
        .chars()
        .map(|c| if c.is_alphanumeric() || matches!(c, ' ' | '_' | '-' | '.' | '#') { c } else { '_' })
        .collect();
    let clean = clean.trim_start_matches('.').to_string();
    let dir = exports_dir();
    let candidate = dir.join(&clean);
    if !candidate.exists() {
        return candidate;
    }
    let stem = Path::new(&clean).file_stem().and_then(|s| s.to_str()).unwrap_or("cover").to_string();
    let ext = Path::new(&clean).extension().and_then(|s| s.to_str()).unwrap_or("wav").to_string();
    (2..1000)
        .map(|n| dir.join(format!("{} ({}).{}", stem, n, ext)))
        .find(|p| !p.exists())
        .unwrap_or(candidate)
}

/// Solo se cargan audios de la caché del backend (la UI no puede pedir rutas arbitrarias).
fn ensure_in_cache(path: &str) -> Result<PathBuf, String> {
    let p = PathBuf::from(path).canonicalize().map_err(|e| format!("Ruta inválida: {}", e))?;
    let base = cache_dir().canonicalize().map_err(|e| e.to_string())?;
    if p.starts_with(&base) {
        Ok(p)
    } else {
        Err("Solo se pueden cargar audios de la caché de Cover Studio.".into())
    }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

// ——— Comandos del motor ———

#[tauri::command]
pub async fn engine_list_devices(state: State<'_, EngineState>, host: Option<String>) -> Result<DeviceListDto, String> {
    let eng = state.0.clone();
    blocking(move || {
        let list = eng.list_devices(host)?;
        let map = |d: core_audio::engine::native::DeviceDesc| DeviceDto { name: d.name, channels: d.channels, default_sample_rate: d.default_sample_rate };
        Ok(DeviceListDto {
            hosts: list.hosts,
            host: list.host,
            inputs: list.inputs.into_iter().map(map).collect(),
            outputs: list.outputs.into_iter().map(map).collect(),
        })
    })
    .await
}

#[tauri::command]
pub async fn engine_open(state: State<'_, EngineState>, req: OpenDto) -> Result<EngineInfoDto, String> {
    let eng = state.0.clone();
    blocking(move || {
        let info = eng.open(OpenRequest {
            host: req.host,
            input: req.input,
            output: req.output,
            raw_input: req.raw_input,
        })?;
        Ok(EngineInfoDto {
            host: info.host,
            input: info.input,
            output: info.output,
            sample_rate: info.sample_rate,
            input_channels: info.input_channels,
            output_channels: info.output_channels,
            warning: info.warning,
        })
    })
    .await
}

#[tauri::command]
pub async fn engine_close(state: State<'_, EngineState>) -> Result<(), String> {
    let eng = state.0.clone();
    blocking(move || eng.close()).await
}

#[tauri::command]
pub async fn engine_load_song(state: State<'_, EngineState>, path: String) -> Result<f64, String> {
    let eng = state.0.clone();
    blocking(move || {
        let p = ensure_in_cache(&path)?;
        eng.load_song(&p)
    })
    .await
}

#[tauri::command]
pub fn engine_unload_song(state: State<'_, EngineState>) {
    state.0.unload_song();
}

#[tauri::command]
pub fn engine_play(state: State<'_, EngineState>, from_sec: f64, count_in_beats: u32, bpm: f64) {
    state.0.play(from_sec, count_in_beats, bpm);
}

#[tauri::command]
pub fn engine_stop(state: State<'_, EngineState>) {
    state.0.stop();
}

#[tauri::command]
pub fn engine_sync(state: State<'_, EngineState>, params: SyncDto) {
    state.0.sync(SyncParams {
        loop_enabled: params.loop_enabled,
        loop_start_sec: params.loop_start_sec,
        loop_end_sec: params.loop_end_sec,
        metronome_enabled: params.metronome_enabled,
        bpm: params.bpm,
        beat_offset_sec: params.beat_offset_sec,
        metronome_volume: params.metronome_volume,
        backing_volume: params.backing_volume,
        karaoke: params.karaoke,
        monitor: params.monitor,
        monitor_volume: params.monitor_volume,
        input_gain_db: params.input_gain_db,
        tuner_channel: params.tuner_channel,
        takes: params.takes.into_iter().map(|t| TakeGain { id: t.id, gain: t.gain }).collect(),
    });
}

#[tauri::command]
pub fn engine_status(state: State<'_, EngineState>) -> StatusDto {
    let s = state.0.status();
    StatusDto {
        open: s.open,
        playing: s.playing,
        recording: s.recording,
        song_sec: s.song_sec,
        count_in_beats_left: s.count_in_beats_left,
        levels: s.levels,
        tuner_freq: s.tuner_freq,
        segments: s.segments,
        sample_rate: s.sample_rate,
        input_block: s.input_block,
        output_block: s.output_block,
        error: s.error,
    }
}

#[tauri::command]
pub async fn engine_record_start(state: State<'_, EngineState>, req: RecordDto) -> Result<(), String> {
    let eng = state.0.clone();
    let session = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    blocking(move || {
        eng.record_start(RecordRequest {
            start_sec: req.start_sec,
            punch_sec: req.punch_sec,
            count_in_beats: req.count_in_beats,
            bpm: req.bpm,
            armed: req.armed.into_iter().map(|a| (a.track_id, a.channel)).collect(),
            latency_ms: req.latency_ms,
            takes_dir: cache_dir().join("takes").join(session.to_string()),
        })
    })
    .await
}

#[tauri::command]
pub async fn engine_record_stop(state: State<'_, EngineState>) -> Result<Vec<TakeDto>, String> {
    let eng = state.0.clone();
    blocking(move || Ok(eng.record_stop()?.into_iter().map(TakeDto::from).collect())).await
}

#[tauri::command]
pub fn engine_delete_take(state: State<'_, EngineState>, id: u64) {
    state.0.delete_take(id);
}

#[tauri::command]
pub async fn engine_export_mix(
    state: State<'_, EngineState>,
    kind: String,
    normalize: bool,
    backing_path: Option<String>,
    file_name: String,
) -> Result<String, String> {
    let eng = state.0.clone();
    blocking(move || {
        let kind = match kind.as_str() {
            "mix" => ExportKind::Mix,
            "guitar" => ExportKind::Guitar,
            _ => ExportKind::Takes,
        };
        let backing = backing_path.as_deref().map(ensure_in_cache).transpose()?;
        let out = eng.export_mix(kind, normalize, backing.as_deref(), export_path(&file_name))?;
        Ok(out.display().to_string())
    })
    .await
}

#[tauri::command]
pub async fn engine_export_take(state: State<'_, EngineState>, id: u64, file_name: String) -> Result<String, String> {
    let eng = state.0.clone();
    blocking(move || Ok(eng.export_take(id, export_path(&file_name))?.display().to_string())).await
}

#[tauri::command]
pub async fn engine_calibrate(state: State<'_, EngineState>) -> Result<f64, String> {
    let eng = state.0.clone();
    blocking(move || eng.calibrate()).await
}

// ——— Backend de análisis (servidor Python local) ———

#[derive(Default)]
pub struct BackendInner {
    url: Option<Result<String, String>>,
    child: Option<Child>,
}

pub struct BackendState(pub Arc<(Mutex<BackendInner>, Condvar)>);

fn repo_root() -> PathBuf {
    if let Some(root) = std::env::var_os("COVER_STUDIO_ROOT") {
        return PathBuf::from(root);
    }
    let cwd = std::env::current_dir().unwrap_or_default();
    // `cargo tauri dev` se ejecuta en src-tauri/
    if cwd.join("scripts").is_dir() {
        cwd
    } else {
        cwd.parent().map(Path::to_path_buf).unwrap_or(cwd)
    }
}

fn python_bin(root: &Path) -> PathBuf {
    let venv = if cfg!(windows) {
        root.join("ai-worker/.venv/Scripts/python.exe")
    } else {
        root.join("ai-worker/.venv/bin/python")
    };
    if venv.exists() {
        venv
    } else {
        PathBuf::from(if cfg!(windows) { "python" } else { "python3" })
    }
}

fn probe_cli(root: &Path) -> Option<PathBuf> {
    let exe = if cfg!(windows) { "probe_cli.exe" } else { "probe_cli" };
    ["target/release", "target/debug"].iter().map(|d| root.join(d).join(exe)).find(|p| p.exists())
}

/// Arranca `scripts/dev_preview_server.py` en un puerto libre y espera a que acepte conexiones.
pub fn spawn_backend(state: Arc<(Mutex<BackendInner>, Condvar)>) {
    std::thread::spawn(move || {
        let result = (|| -> Result<(String, Child), String> {
            let root = repo_root();
            let script = root.join("scripts/dev_preview_server.py");
            if !script.exists() {
                return Err(format!("No se encuentra {}", script.display()));
            }
            let port = TcpListener::bind("127.0.0.1:0").and_then(|l| l.local_addr()).map_err(|e| e.to_string())?.port();
            let mut cmd = Command::new(python_bin(&root));
            cmd.arg(&script)
                .env("COVER_PREVIEW_PORT", port.to_string())
                .env("COVER_CACHE_DIR", cache_dir())
                .stdin(Stdio::null());
            if let Some(cli) = probe_cli(&root) {
                cmd.env("COVER_PROBE_CLI", cli);
            }
            let child = cmd.spawn().map_err(|e| format!("No se pudo iniciar Python: {}", e))?;
            let deadline = Instant::now() + Duration::from_secs(20);
            while Instant::now() < deadline {
                if TcpStream::connect(("127.0.0.1", port)).is_ok() {
                    return Ok((format!("http://127.0.0.1:{}", port), child));
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            Err("El backend de análisis no arrancó a tiempo (¿falta probe_cli o ffmpeg?).".into())
        })();
        let (lock, cvar) = &*state;
        let mut inner = lock.lock().unwrap();
        match result {
            Ok((url, child)) => {
                inner.url = Some(Ok(url));
                inner.child = Some(child);
            }
            Err(e) => inner.url = Some(Err(e)),
        }
        cvar.notify_all();
    });
}

pub fn kill_backend(state: &BackendState) {
    if let Ok(mut inner) = state.0 .0.lock() {
        if let Some(mut child) = inner.child.take() {
            let _ = child.kill();
        }
    }
}

#[tauri::command]
pub async fn backend_url(state: State<'_, BackendState>) -> Result<String, String> {
    let shared = state.0.clone();
    blocking(move || {
        let (lock, cvar) = &*shared;
        let guard = lock.lock().map_err(|e| e.to_string())?;
        let (guard, _) = cvar
            .wait_timeout_while(guard, Duration::from_secs(25), |inner| inner.url.is_none())
            .map_err(|e| e.to_string())?;
        guard.url.clone().unwrap_or_else(|| Err("El backend de análisis no respondió.".into()))
    })
    .await
}
