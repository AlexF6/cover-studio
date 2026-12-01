//! Capa de dispositivos del motor nativo (cpal: WASAPI / ASIO en Windows, ALSA en Linux).
//!
//! Hilos:
//! - Callback de salida: ejecuta el `Mixer` (sin bloqueos ni reservas de memoria).
//! - Callback de entrada: aplica ganancia, mide picos y empuja audio a dos colas lock-free
//!   (captura y monitoreo).
//! - Hilo anfitrión: posee los streams, recibe órdenes de la UI, vacía las colas, ensambla tomas,
//!   calcula el afinador y libera la memoria que el callback devuelve.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample, StreamConfig};

use super::assemble::{assemble_passes, trim_to_punch, CapturedBlock, TransportSegment};
use super::calibration::measure_click_delays;
use super::rates::{describe, pick_common_rate};
use super::mixer::{MixParams, Mixer, MixerCommand, MixerEvent, TakeVoice};
use super::pitch::detect_pitch_yin;
use super::wavio::{compute_peaks, decode_with_ffmpeg, peak_abs, write_wav24};

const REPLY_TIMEOUT: Duration = Duration::from_secs(20);
const MIX_CHUNK: usize = 1024;

// ——— Tipos públicos ———————————————————————————————————————————————————————

#[derive(Debug, Clone)]
pub struct DeviceDesc {
    pub name: String,
    pub channels: u16,
    pub default_sample_rate: u32,
}

#[derive(Debug, Clone)]
pub struct DeviceList {
    pub hosts: Vec<String>,
    pub host: String,
    pub inputs: Vec<DeviceDesc>,
    pub outputs: Vec<DeviceDesc>,
}

#[derive(Debug, Clone)]
pub struct OpenRequest {
    pub host: Option<String>,
    pub input: Option<String>,
    pub output: Option<String>,
    /// `true` solicita WASAPI RAW (`AUDCLNT_STREAMOPTIONS_RAW`) para sonido limpio sin efectos APO.
    pub raw_input: bool,
}

impl Default for OpenRequest {
    fn default() -> Self {
        Self { host: None, input: None, output: None, raw_input: true }
    }
}

#[derive(Debug, Clone)]
pub struct EngineInfo {
    pub host: String,
    pub input: Option<String>,
    pub output: String,
    pub sample_rate: u32,
    pub input_channels: u16,
    pub output_channels: u16,
    pub warning: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Status {
    pub open: bool,
    pub playing: bool,
    pub recording: bool,
    pub song_sec: f64,
    pub count_in_beats_left: u32,
    pub levels: [f32; 2],
    pub tuner_freq: Option<f32>,
    pub segments: usize,
    pub sample_rate: u32,
    pub input_block: u32,
    pub output_block: u32,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TakeGain {
    pub id: u64,
    pub gain: f32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SyncParams {
    pub loop_enabled: bool,
    pub loop_start_sec: f64,
    pub loop_end_sec: f64,
    pub metronome_enabled: bool,
    pub bpm: f64,
    pub beat_offset_sec: f64,
    pub metronome_volume: f32,
    pub backing_volume: f32,
    pub karaoke: bool,
    pub monitor: [bool; 2],
    pub monitor_volume: f32,
    pub input_gain_db: f32,
    pub tuner_channel: usize,
    /// Tomas que deben sonar, con su ganancia.
    pub takes: Vec<TakeGain>,
}

#[derive(Debug, Clone)]
pub struct RecordRequest {
    pub start_sec: f64,
    pub punch_sec: f64,
    pub count_in_beats: u32,
    pub bpm: f64,
    /// (id de pista, canal de entrada)
    pub armed: Vec<(String, usize)>,
    pub latency_ms: f64,
    pub takes_dir: PathBuf,
}

#[derive(Debug, Clone)]
pub struct TakeInfo {
    pub id: u64,
    pub track_id: String,
    pub start_sec: f64,
    pub duration_sec: f64,
    pub peak_db: f32,
    pub peaks: Vec<f32>,
    pub path: PathBuf,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExportKind {
    Mix,
    Guitar,
    Takes,
}

// ——— Estado compartido con los callbacks ———————————————————————————————————

struct Shared {
    out_frame: AtomicU64,
    song_frame: AtomicI64,
    playing: AtomicBool,
    count_in_left: AtomicU64,
    peaks: [AtomicU32; 2],
    input_gain_bits: AtomicU32,
    sample_rate: AtomicU32,
    in_block: AtomicU32,
    out_block: AtomicU32,
    open: AtomicBool,
    snapshot: Mutex<Snapshot>,
}

#[derive(Default)]
struct Snapshot {
    tuner_freq: Option<f32>,
    recording: bool,
    segments: usize,
    error: Option<String>,
    first_segment_frame: Option<i64>,
    count_in_beat_frames: u64,
}

impl Shared {
    fn new() -> Self {
        Self {
            out_frame: AtomicU64::new(0),
            song_frame: AtomicI64::new(0),
            playing: AtomicBool::new(false),
            count_in_left: AtomicU64::new(0),
            peaks: [AtomicU32::new(0), AtomicU32::new(0)],
            input_gain_bits: AtomicU32::new(1.0f32.to_bits()),
            sample_rate: AtomicU32::new(48_000),
            in_block: AtomicU32::new(0),
            out_block: AtomicU32::new(0),
            open: AtomicBool::new(false),
            snapshot: Mutex::new(Snapshot::default()),
        }
    }

    fn set_error(&self, msg: String) {
        eprintln!("[native-audio] error de stream: {}", msg);
        if let Ok(mut s) = self.snapshot.try_lock() {
            s.error = Some(msg);
        }
    }
}

// ——— Mensajes al hilo anfitrión ————————————————————————————————————————————

type Reply<T> = Sender<Result<T, String>>;

enum HostMsg {
    ListDevices(Option<String>, Reply<DeviceList>),
    Open(OpenRequest, Reply<EngineInfo>),
    Close(Reply<()>),
    SetSong(Option<Arc<Vec<f32>>>),
    Play { from_sec: f64, count_in_beats: u32, bpm: f64 },
    Stop,
    Sync(SyncParams),
    RecordStart(RecordRequest, Reply<()>),
    RecordStop(Reply<Vec<TakeInfo>>),
    DeleteTake(u64),
    ExportMix { kind: ExportKind, normalize: bool, backing: Option<Arc<Vec<f32>>>, path: PathBuf, reply: Reply<PathBuf> },
    ExportTake { id: u64, path: PathBuf, reply: Reply<PathBuf> },
    Calibrate(Reply<f64>),
}

/// Asa del motor: `Send + Sync`, apta para guardarla en el estado de Tauri.
pub struct NativeEngine {
    tx: Sender<HostMsg>,
    shared: Arc<Shared>,
    song_path: Mutex<Option<PathBuf>>,
}

impl NativeEngine {
    pub fn start() -> Self {
        let shared = Arc::new(Shared::new());
        let (tx, rx) = mpsc::channel();
        let host_shared = shared.clone();
        thread::Builder::new()
            .name("cover-audio-host".into())
            .spawn(move || Host::new(host_shared).run(rx))
            .expect("no se pudo crear el hilo de audio");
        Self { tx, shared, song_path: Mutex::new(None) }
    }

    fn request<T>(&self, make: impl FnOnce(Reply<T>) -> HostMsg) -> Result<T, String> {
        let (rtx, rrx) = mpsc::channel();
        self.tx.send(make(rtx)).map_err(|_| "El hilo de audio no responde".to_string())?;
        rrx.recv_timeout(REPLY_TIMEOUT).map_err(|_| "Tiempo de espera agotado en el motor de audio".to_string())?
    }

    pub fn list_devices(&self, host: Option<String>) -> Result<DeviceList, String> {
        self.request(|r| HostMsg::ListDevices(host, r))
    }

    pub fn open(&self, req: OpenRequest) -> Result<EngineInfo, String> {
        let prev_sr = self.shared.sample_rate.load(Ordering::Relaxed);
        let info = self.request(|r| HostMsg::Open(req, r))?;
        // La canción se decodifica a la frecuencia del dispositivo: si cambió, se vuelve a cargar
        if info.sample_rate != prev_sr {
            if let Some(path) = self.song_path.lock().map_err(|e| e.to_string())?.clone() {
                self.load_song(&path)?;
            }
        }
        Ok(info)
    }

    pub fn close(&self) -> Result<(), String> {
        self.request(HostMsg::Close)
    }

    /// Decodifica (ffmpeg) en el hilo que llama y entrega el audio al mezclador. Devuelve la duración.
    pub fn load_song(&self, path: &Path) -> Result<f64, String> {
        let sr = self.shared.sample_rate.load(Ordering::Relaxed);
        let data = decode_with_ffmpeg(path, sr)?;
        let duration = (data.len() / 2) as f64 / sr as f64;
        *self.song_path.lock().map_err(|e| e.to_string())? = Some(path.to_path_buf());
        self.tx.send(HostMsg::SetSong(Some(Arc::new(data)))).map_err(|e| e.to_string())?;
        Ok(duration)
    }

    pub fn unload_song(&self) {
        if let Ok(mut p) = self.song_path.lock() {
            *p = None;
        }
        let _ = self.tx.send(HostMsg::SetSong(None));
    }

    pub fn play(&self, from_sec: f64, count_in_beats: u32, bpm: f64) {
        let _ = self.tx.send(HostMsg::Play { from_sec, count_in_beats, bpm });
    }

    pub fn stop(&self) {
        let _ = self.tx.send(HostMsg::Stop);
    }

    pub fn sync(&self, params: SyncParams) {
        let _ = self.tx.send(HostMsg::Sync(params));
    }

    pub fn record_start(&self, req: RecordRequest) -> Result<(), String> {
        self.request(|r| HostMsg::RecordStart(req, r))
    }

    pub fn record_stop(&self) -> Result<Vec<TakeInfo>, String> {
        self.request(HostMsg::RecordStop)
    }

    pub fn delete_take(&self, id: u64) {
        let _ = self.tx.send(HostMsg::DeleteTake(id));
    }

    pub fn export_mix(&self, kind: ExportKind, normalize: bool, backing_path: Option<&Path>, path: PathBuf) -> Result<PathBuf, String> {
        let backing = match backing_path {
            Some(p) => Some(Arc::new(decode_with_ffmpeg(p, self.shared.sample_rate.load(Ordering::Relaxed))?)),
            None => None,
        };
        self.request(|reply| HostMsg::ExportMix { kind, normalize, backing, path, reply })
    }

    pub fn export_take(&self, id: u64, path: PathBuf) -> Result<PathBuf, String> {
        self.request(|reply| HostMsg::ExportTake { id, path, reply })
    }

    pub fn calibrate(&self) -> Result<f64, String> {
        self.request(HostMsg::Calibrate)
    }

    pub fn status(&self) -> Status {
        let sh = &self.shared;
        let sr = sh.sample_rate.load(Ordering::Relaxed).max(1);
        let out_block = sh.out_block.load(Ordering::Relaxed);
        let playing = sh.playing.load(Ordering::Relaxed);
        let snap = sh.snapshot.lock().map(|s| {
            (s.tuner_freq, s.recording, s.segments, s.error.clone(), s.first_segment_frame, s.count_in_beat_frames)
        });
        let (tuner_freq, recording, segments, error, first_seg, beat_frames) = snap.unwrap_or((None, false, 0, None, None, 0));
        let count_in_left = sh.count_in_left.load(Ordering::Relaxed);
        // Lo que se oye va un buffer de salida por detrás de lo que se mezcla
        let mut song_frame = sh.song_frame.load(Ordering::Relaxed);
        if playing && count_in_left == 0 {
            song_frame -= 2 * out_block as i64;
            if let Some(first) = first_seg {
                song_frame = song_frame.max(first);
            }
        }
        let take_peak = |i: usize| f32::from_bits(sh.peaks[i].swap(0, Ordering::Relaxed));
        Status {
            open: sh.open.load(Ordering::Relaxed),
            playing,
            recording,
            song_sec: song_frame.max(0) as f64 / sr as f64,
            count_in_beats_left: if count_in_left > 0 && beat_frames > 0 { count_in_left.div_ceil(beat_frames) as u32 } else { 0 },
            levels: [take_peak(0), take_peak(1)],
            tuner_freq,
            segments,
            sample_rate: sr,
            input_block: sh.in_block.load(Ordering::Relaxed),
            output_block: out_block,
            error,
        }
    }
}

impl Drop for NativeEngine {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

// ——— Hilo anfitrión ———————————————————————————————————————————————————————

enum InputStream {
    Cpal(cpal::Stream),
    #[cfg(target_os = "windows")]
    WasapiRaw(super::wasapi_raw::WasapiRawInput),
}

impl InputStream {
    fn play(&self) -> Result<(), String> {
        match self {
            Self::Cpal(s) => s.play().map_err(|e| format!("No se pudo iniciar la entrada: {}", e)),
            #[cfg(target_os = "windows")]
            Self::WasapiRaw(s) => s.play().map_err(|e| format!("No se pudo iniciar la entrada: {}", e)),
        }
    }
}

struct Streams {
    _input: Option<InputStream>,
    _output: cpal::Stream,
    cmd_tx: rtrb::Producer<MixerCommand>,
    ev_rx: rtrb::Consumer<MixerEvent>,
    cap_tags: rtrb::Consumer<(u64, u32)>,
    cap_data: rtrb::Consumer<f32>,
}

struct StoredTake {
    track_id: String,
    samples: Arc<Vec<f32>>,
    start_frame: i64,
}

struct RecState {
    req: RecordRequest,
    blocks: Vec<CapturedBlock>,
}

struct CalibState {
    clicks: Vec<u64>,
    until: u64,
    blocks: Vec<CapturedBlock>,
    reply: Reply<f64>,
}

struct Host {
    shared: Arc<Shared>,
    streams: Option<Streams>,
    /// Última lista de dispositivos. Enumerar drivers ASIO los carga y descarga el que esté sonando,
    /// así que con los streams abiertos se devuelve esta copia en vez de volver a enumerar.
    device_cache: Option<DeviceList>,
    song: Option<Arc<Vec<f32>>>,
    last_sync: Option<SyncParams>,
    mixer_takes: Vec<TakeGain>,
    segments: Vec<TransportSegment>,
    recording: Option<RecState>,
    calib: Option<CalibState>,
    takes: HashMap<u64, StoredTake>,
    next_take_id: u64,
    tuner_buf: Vec<f32>,
    tuner_channel: usize,
    last_tuner: Instant,
}

impl Host {
    fn new(shared: Arc<Shared>) -> Self {
        Self {
            shared,
            streams: None,
            device_cache: None,
            song: None,
            last_sync: None,
            mixer_takes: Vec::new(),
            segments: Vec::new(),
            recording: None,
            calib: None,
            takes: HashMap::new(),
            next_take_id: 1,
            tuner_buf: Vec::with_capacity(8192),
            tuner_channel: 0,
            last_tuner: Instant::now(),
        }
    }

    fn sr(&self) -> f64 {
        self.shared.sample_rate.load(Ordering::Relaxed) as f64
    }

    fn run(mut self, rx: Receiver<HostMsg>) {
        loop {
            match rx.recv_timeout(Duration::from_millis(3)) {
                Ok(msg) => self.handle(msg),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
            self.pump();
        }
    }

    fn send_mixer(&mut self, cmd: MixerCommand) {
        if let Some(s) = &mut self.streams {
            if s.cmd_tx.push(cmd).is_err() {
                self.shared.set_error("Cola de órdenes de audio llena".into());
            }
        }
    }

    fn handle(&mut self, msg: HostMsg) {
        match msg {
            HostMsg::ListDevices(host, reply) => {
                if self.streams.is_some() {
                    // No tocar los drivers mientras suenan (ASIO descargaría el driver activo)
                    let list = self.device_cache.clone().unwrap_or_else(|| DeviceList {
                        hosts: cpal::available_hosts().iter().map(|h| h.name().to_string()).collect(),
                        host: host.unwrap_or_default(),
                        inputs: Vec::new(),
                        outputs: Vec::new(),
                    });
                    eprintln!("[native-audio] list_devices (cache, streams abiertos) -> host={}", list.host);
                    let _ = reply.send(Ok(list));
                    return;
                }
                let res = list_devices(host.as_deref());
                if let Ok(list) = &res {
                    self.device_cache = Some(list.clone());
                } else if let Err(e) = &res {
                    eprintln!("[native-audio] list_devices error: {}", e);
                }
                let _ = reply.send(res);
            }
            HostMsg::Open(req, reply) => {
                self.streams = None;
                let res = open_streams(&req, &self.shared).map(|(streams, info)| {
                    self.streams = Some(streams);
                    info
                });
                if res.is_ok() {
                    self.shared.open.store(true, Ordering::Relaxed);
                    // Reenvía al mezclador nuevo la canción y los parámetros vigentes
                    let song = self.song.clone();
                    self.send_mixer(MixerCommand::SetSong(song));
                    self.mixer_takes.clear();
                    if let Some(sync) = self.last_sync.take() {
                        self.apply_sync(sync);
                    }
                } else if let Err(e) = &res {
                    eprintln!("[native-audio] open fallo: {}", e);
                }
                let _ = reply.send(res);
            }
            HostMsg::Close(reply) => {
                eprintln!("[native-audio] close");
                self.streams = None;
                self.recording = None;
                self.shared.open.store(false, Ordering::Relaxed);
                self.shared.playing.store(false, Ordering::Relaxed);
                let _ = reply.send(Ok(()));
            }
            HostMsg::SetSong(song) => {
                self.song = song.clone();
                self.send_mixer(MixerCommand::SetSong(song));
            }
            HostMsg::Play { from_sec, count_in_beats, bpm } => {
                if self.recording.is_none() {
                    self.segments.clear();
                }
                self.play(from_sec, count_in_beats, bpm);
            }
            HostMsg::Stop => self.send_mixer(MixerCommand::Stop),
            HostMsg::Sync(params) => self.apply_sync(params),
            HostMsg::RecordStart(req, reply) => {
                if self.streams.is_none() {
                    let _ = reply.send(Err("Abre la interfaz de audio antes de grabar.".into()));
                    return;
                }
                self.segments.clear();
                self.send_mixer(MixerCommand::SetKeepRunning(true));
                let (start, count_in, bpm) = (req.start_sec, req.count_in_beats, req.bpm);
                self.recording = Some(RecState { req, blocks: Vec::new() });
                self.play(start, count_in, bpm);
                let _ = reply.send(Ok(()));
            }
            HostMsg::RecordStop(reply) => {
                let _ = reply.send(self.finish_recording());
            }
            HostMsg::DeleteTake(id) => {
                self.takes.remove(&id);
                if let Some(sync) = self.last_sync.clone() {
                    self.apply_sync(sync);
                }
            }
            HostMsg::ExportMix { kind, normalize, backing, path, reply } => {
                let _ = reply.send(self.export_mix(kind, normalize, backing, &path));
            }
            HostMsg::ExportTake { id, path, reply } => {
                let res = match self.takes.get(&id) {
                    Some(t) => path
                        .parent()
                        .map_or(Ok(()), std::fs::create_dir_all)
                        .map_err(|e| e.to_string())
                        .and_then(|_| write_wav24(&path, &t.samples, self.sr() as u32, 1))
                        .map(|_| path),
                    None => Err("La toma ya no existe.".into()),
                };
                let _ = reply.send(res);
            }
            HostMsg::Calibrate(reply) => {
                if self.streams.is_none() {
                    let _ = reply.send(Err("Abre la interfaz de audio antes de calibrar.".into()));
                    return;
                }
                let sr = self.sr();
                let now = self.shared.out_frame.load(Ordering::Relaxed);
                let clicks: Vec<u64> = (0..8).map(|i| now + (sr * (0.3 + 0.4 * i as f64)) as u64).collect();
                for &at in &clicks {
                    self.send_mixer(MixerCommand::ScheduleClick { at_out_frame: at, accent: true });
                }
                let until = clicks[7] + (sr * 0.5) as u64;
                self.calib = Some(CalibState { clicks, until, blocks: Vec::new(), reply });
            }
        }
    }

    fn play(&mut self, from_sec: f64, count_in_beats: u32, bpm: f64) {
        let sr = self.sr();
        let beat_frames = (60.0 / bpm.clamp(20.0, 300.0) * sr) as u32;
        if let Ok(mut s) = self.shared.snapshot.lock() {
            s.count_in_beat_frames = beat_frames as u64;
            s.first_segment_frame = None;
        }
        self.send_mixer(MixerCommand::Play { from_frame: (from_sec * sr) as i64, count_in_beats, beat_frames });
    }

    fn apply_sync(&mut self, p: SyncParams) {
        let sr = self.sr();
        self.shared.input_gain_bits.store(10f32.powf(p.input_gain_db / 20.0).to_bits(), Ordering::Relaxed);
        self.tuner_channel = p.tuner_channel.min(1);
        self.send_mixer(MixerCommand::SetLoop {
            enabled: p.loop_enabled,
            start: (p.loop_start_sec * sr) as i64,
            end: (p.loop_end_sec * sr) as i64,
        });
        self.send_mixer(MixerCommand::SetMetronome {
            enabled: p.metronome_enabled,
            beat_frames: 60.0 / p.bpm.clamp(20.0, 300.0) * sr,
            offset_frames: p.beat_offset_sec * sr,
        });
        let mon = |on: bool| if on { p.monitor_volume } else { 0.0 };
        self.send_mixer(MixerCommand::SetParams(MixParams {
            backing_gain: p.backing_volume,
            karaoke: p.karaoke,
            monitor_gain: [mon(p.monitor[0]), mon(p.monitor[1])],
            metronome_gain: p.metronome_volume,
        }));
        let wanted: Vec<TakeGain> = p.takes.iter().filter(|t| self.takes.contains_key(&t.id)).cloned().collect();
        if wanted != self.mixer_takes {
            let voices: Vec<TakeVoice> = wanted
                .iter()
                .map(|t| {
                    let s = &self.takes[&t.id];
                    TakeVoice { id: t.id, samples: s.samples.clone(), start_frame: s.start_frame, gain: t.gain }
                })
                .collect();
            self.send_mixer(MixerCommand::SetTakes(voices));
            self.mixer_takes = wanted;
        }
        self.last_sync = Some(p);
    }

    /// Vacía las colas del audio: eventos, captura, afinador y calibración.
    fn pump(&mut self) {
        let Some(streams) = &mut self.streams else { return };
        while let Ok(ev) = streams.ev_rx.pop() {
            match ev {
                MixerEvent::Segment(seg) => {
                    // Suelo del tiempo mostrado: el inicio del tramo que está sonando
                    if let Ok(mut s) = self.shared.snapshot.lock() {
                        s.first_segment_frame = Some(seg.song_frame);
                    }
                    self.segments.push(seg);
                }
                MixerEvent::Stopped { .. } | MixerEvent::SongEnded => {}
                MixerEvent::Garbage(g) => drop(g), // la memoria se libera aquí, fuera del callback
            }
        }

        while let Ok((out_frame, n)) = streams.cap_tags.pop() {
            let mut samples = Vec::with_capacity(n as usize * 2);
            for _ in 0..(n as usize * 2) {
                match streams.cap_data.pop() {
                    Ok(v) => samples.push(v),
                    Err(_) => break,
                }
            }
            let ch = self.tuner_channel;
            self.tuner_buf.extend(samples.chunks_exact(2).map(|f| f[ch]));
            if self.tuner_buf.len() > 8192 {
                let excess = self.tuner_buf.len() - 4096;
                self.tuner_buf.drain(..excess);
            }
            let block = CapturedBlock { out_frame, samples, channels: 2 };
            if let Some(c) = &mut self.calib {
                c.blocks.push(block.clone());
            }
            if let Some(r) = &mut self.recording {
                r.blocks.push(block);
            }
        }

        if self.last_tuner.elapsed() >= Duration::from_millis(30) && self.tuner_buf.len() >= 2048 {
            self.last_tuner = Instant::now();
            let tail = &self.tuner_buf[self.tuner_buf.len() - 2048..];
            let est = detect_pitch_yin(tail, self.sr() as f32).filter(|e| e.clarity > 0.8);
            if let Ok(mut s) = self.shared.snapshot.lock() {
                s.tuner_freq = est.map(|e| e.freq_hz);
            }
        }

        let now = self.shared.out_frame.load(Ordering::Relaxed);
        if self.calib.as_ref().is_some_and(|c| now >= c.until) {
            let c = self.calib.take().unwrap();
            let _ = c.reply.send(measure_click_delays(&c.blocks, &c.clicks, self.sr()));
        }

        if let Ok(mut s) = self.shared.snapshot.lock() {
            s.recording = self.recording.is_some();
            s.segments = self.segments.len();
        }
    }

    fn finish_recording(&mut self) -> Result<Vec<TakeInfo>, String> {
        let stop_out = self.shared.out_frame.load(Ordering::Relaxed);
        self.send_mixer(MixerCommand::Stop);
        self.send_mixer(MixerCommand::SetKeepRunning(false));
        // Deja llegar los últimos bloques de entrada anteriores al stop
        let wait_until = Instant::now() + Duration::from_millis(80);
        while Instant::now() < wait_until {
            self.pump();
            thread::sleep(Duration::from_millis(5));
        }
        let Some(rec) = self.recording.take() else {
            return Err("No se estaba grabando.".into());
        };
        let sr = self.sr();
        let min_frames = (sr * 0.5) as usize;
        let latency = (rec.req.latency_ms / 1000.0 * sr) as i64;
        let passes = assemble_passes(&rec.blocks, &self.segments, latency, stop_out, min_frames);
        let passes = trim_to_punch(passes, (rec.req.punch_sec * sr) as i64, min_frames);
        std::fs::create_dir_all(&rec.req.takes_dir).map_err(|e| format!("No se pudo crear la carpeta de tomas: {}", e))?;

        let mut out = Vec::new();
        for pass in passes {
            for (track_id, channel) in &rec.req.armed {
                let samples = pass.channels[(*channel).min(pass.channels.len() - 1)].clone();
                let id = self.next_take_id;
                self.next_take_id += 1;
                let path = rec.req.takes_dir.join(format!("toma_{}_{}.wav", id, track_id));
                write_wav24(&path, &samples, sr as u32, 1)?;
                let peak = peak_abs(&samples);
                out.push(TakeInfo {
                    id,
                    track_id: track_id.clone(),
                    start_sec: pass.song_start_frame as f64 / sr,
                    duration_sec: samples.len() as f64 / sr,
                    peak_db: if peak > 0.0 { 20.0 * peak.log10() } else { -120.0 },
                    peaks: compute_peaks(&samples, 600),
                    path,
                });
                self.takes.insert(id, StoredTake { track_id: track_id.clone(), samples: Arc::new(samples), start_frame: pass.song_start_frame });
            }
        }
        Ok(out)
    }

    fn export_mix(&self, kind: ExportKind, normalize: bool, backing: Option<Arc<Vec<f32>>>, path: &Path) -> Result<PathBuf, String> {
        let sr = self.sr();
        let active: Vec<(&StoredTake, f32)> = self
            .last_sync
            .as_ref()
            .map(|p| p.takes.iter().filter_map(|t| self.takes.get(&t.id).map(|s| (s, t.gain))).collect())
            .unwrap_or_default();
        if kind == ExportKind::Takes {
            let dir = path.with_extension("");
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let mut ids: Vec<_> = self.takes.keys().copied().collect();
            ids.sort_unstable();
            for id in ids {
                let t = &self.takes[&id];
                let start = t.start_frame as f64 / sr;
                write_wav24(&dir.join(format!("toma_{}_{}_{:.1}s.wav", id, t.track_id, start)), &t.samples, sr as u32, 1)?;
            }
            return Ok(dir);
        }
        let takes: Vec<_> = active
            .into_iter()
            .filter(|(t, _)| kind == ExportKind::Mix || t.track_id == "guitar-main")
            .collect();
        if takes.is_empty() {
            return Err("No hay tomas activas para exportar.".into());
        }
        let takes_end = takes.iter().map(|(t, _)| t.start_frame.max(0) as usize + t.samples.len()).max().unwrap_or(0);
        let backing_frames = backing.as_ref().map(|b| b.len() / 2).unwrap_or(0);
        let frames = takes_end.max(backing_frames) + (sr * 0.5) as usize;
        let mut mix = vec![0.0f32; frames * 2];
        if let (Some(b), ExportKind::Mix) = (&backing, kind) {
            let g = self.last_sync.as_ref().map(|p| p.backing_volume).unwrap_or(0.8);
            for (o, s) in mix.iter_mut().zip(b.iter()) {
                *o += s * g;
            }
        }
        for (t, gain) in takes {
            for (i, s) in t.samples.iter().enumerate() {
                let f = t.start_frame + i as i64;
                if f >= 0 && (f as usize) < frames {
                    mix[f as usize * 2] += s * gain;
                    mix[f as usize * 2 + 1] += s * gain;
                }
            }
        }
        let peak = peak_abs(&mix);
        if normalize && peak > 0.891 {
            let k = 0.891 / peak;
            mix.iter_mut().for_each(|s| *s *= k);
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        write_wav24(path, &mix, sr as u32, 2)?;
        Ok(path.to_path_buf())
    }
}

// ——— Dispositivos y streams ————————————————————————————————————————————————

fn pick_host(name: Option<&str>) -> Result<cpal::Host, String> {
    match name {
        Some(n) => {
            let id = cpal::available_hosts()
                .into_iter()
                .find(|id| id.name().eq_ignore_ascii_case(n))
                .ok_or_else(|| format!("El backend de audio {} no está disponible", n))?;
            cpal::host_from_id(id).map_err(|e| e.to_string())
        }
        None => Ok(cpal::default_host()),
    }
}

fn list_devices(host_name: Option<&str>) -> Result<DeviceList, String> {
    let host = pick_host(host_name)?;
    let describe = |d: &cpal::Device, input: bool| -> Option<DeviceDesc> {
        let name = d.name().ok()?;
        let cfg = if input { d.default_input_config().ok()? } else { d.default_output_config().ok()? };
        Some(DeviceDesc { name, channels: cfg.channels(), default_sample_rate: cfg.sample_rate().0 })
    };
    let inputs: Vec<_> = host.input_devices().map_err(|e| e.to_string())?.filter_map(|d| describe(&d, true)).collect();
    let outputs: Vec<_> = host.output_devices().map_err(|e| e.to_string())?.filter_map(|d| describe(&d, false)).collect();
    let hosts: Vec<_> = cpal::available_hosts().iter().map(|h| h.name().to_string()).collect();
    let host_label = host.id().name().to_string();
    eprintln!(
        "[native-audio] list_devices(req={:?}) -> host={} disponibles={:?} inputs={:?} outputs={:?}",
        host_name,
        host_label,
        hosts,
        inputs.iter().map(|d| (&d.name, d.channels, d.default_sample_rate)).collect::<Vec<_>>(),
        outputs.iter().map(|d| (&d.name, d.channels, d.default_sample_rate)).collect::<Vec<_>>(),
    );
    Ok(DeviceList { hosts, host: host_label, inputs, outputs })
}

fn find_device(devices: impl Iterator<Item = cpal::Device>, name: &str) -> Option<cpal::Device> {
    devices.into_iter().find(|d| d.name().map(|n| n == name).unwrap_or(false))
}

fn open_streams(req: &OpenRequest, shared: &Arc<Shared>) -> Result<(Streams, EngineInfo), String> {
    eprintln!(
        "[native-audio] open_streams req: host={:?} input={:?} output={:?} raw_input={}",
        req.host, req.input, req.output, req.raw_input
    );
    let host = pick_host(req.host.as_deref())?;
    let host_name = host.id().name().to_string();
    let is_asio = host_name.eq_ignore_ascii_case("asio");

    let input = match &req.input {
        Some(n) => find_device(host.input_devices().map_err(|e| e.to_string())?, n),
        None => None,
    }
    .or_else(|| host.default_input_device());

    // ASIO es un único driver para entrada y salida: entrada y salida deben compartir el MISMO
    // objeto de dispositivo (clonarlo comparte el driver; cargar dos veces invalidaría el primero).
    let output = if is_asio && input.is_some() {
        input.clone()
    } else {
        match &req.output {
            Some(n) => find_device(host.output_devices().map_err(|e| e.to_string())?, n),
            None => None,
        }
        .or_else(|| host.default_output_device())
    }
    .ok_or("No hay dispositivo de salida")?;

    let in_name_dbg = input.as_ref().and_then(|d| d.name().ok());
    let out_name_dbg = output.name().unwrap_or_default();
    eprintln!("[native-audio] open_streams host={} input={:?} output={}", host_name, in_name_dbg, out_name_dbg);

    let out_ranges: Vec<_> = output.supported_output_configs().map_err(|e| format!("Salida: {}", e))?.collect();
    let out_spans: Vec<(u32, u32)> = out_ranges.iter().map(|r| (r.min_sample_rate().0, r.max_sample_rate().0)).collect();
    let out_default = output.default_output_config().map_err(|e| format!("Salida: {}", e))?;
    let in_ranges: Option<Vec<_>> = input.as_ref().and_then(|d| d.supported_input_configs().ok()).map(|it| it.collect());
    let in_spans: Option<Vec<(u32, u32)>> =
        in_ranges.as_ref().map(|v| v.iter().map(|r| (r.min_sample_rate().0, r.max_sample_rate().0)).collect());

    // Un único reloj: ambos streams a una frecuencia que los dos admitan
    let mut warning = None;
    let mut use_input = input.is_some() && in_ranges.is_some();
    let sr = match pick_common_rate(&out_spans, in_spans.as_deref().filter(|_| use_input), out_default.sample_rate().0) {
        Some(r) => r,
        None => {
            use_input = false;
            let hint = if is_asio {
                "Pon ambas a la misma en el panel de ASIO4ALL y desactiva los dispositivos que no uses."
            } else {
                "Elige una salida que trabaje a la misma frecuencia (o iguala ambas en Sonido de Windows). \
                 Con ASIO la entrada y la salida comparten reloj."
            };
            warning = Some(format!(
                "[{}] La entrada «{}» ({}) y la salida «{}» ({}) no comparten frecuencia. {}",
                host_name,
                in_name_dbg.clone().unwrap_or_default(),
                describe(in_spans.as_deref().unwrap_or(&[])),
                out_name_dbg,
                describe(&out_spans),
                hint
            ));
            out_default.sample_rate().0
        }
    };
    let out_cfg = out_ranges
        .into_iter()
        .filter(|r| r.min_sample_rate().0 <= sr && r.max_sample_rate().0 >= sr)
        .max_by_key(|r| (r.channels().min(2), r.sample_format() == SampleFormat::F32))
        .map(|r| r.with_sample_rate(cpal::SampleRate(sr)))
        .unwrap_or(out_default);
    let in_cfg = if use_input {
        in_ranges.and_then(|v| {
            v.into_iter()
                .filter(|r| r.min_sample_rate().0 <= sr && r.max_sample_rate().0 >= sr)
                .max_by_key(|r| (r.channels().min(2), r.sample_format() == SampleFormat::F32))
                .map(|r| r.with_sample_rate(cpal::SampleRate(sr)))
        })
    } else {
        None
    };

    eprintln!(
        "[native-audio] cfg sr={} out=({}ch, {:?}) in={:?} warning={:?}",
        sr,
        out_cfg.channels(),
        out_cfg.sample_format(),
        in_cfg.as_ref().map(|c| (c.channels(), c.sample_format())),
        warning,
    );

    shared.sample_rate.store(sr, Ordering::Relaxed);
    let (cmd_tx, cmd_rx) = rtrb::RingBuffer::<MixerCommand>::new(256);
    let (ev_tx, ev_rx) = rtrb::RingBuffer::<MixerEvent>::new(256);
    let (mon_tx, mon_rx) = rtrb::RingBuffer::<f32>::new(sr as usize); // 0.5 s estéreo
    let (tag_tx, cap_tags) = rtrb::RingBuffer::<(u64, u32)>::new(4096);
    let (data_tx, cap_data) = rtrb::RingBuffer::<f32>::new(sr as usize * 2 * 8); // 8 s estéreo

    let out_channels = out_cfg.channels();
    let out_stream = {
        let config: StreamConfig = out_cfg.config();
        let mixer = Mixer::new(sr);
        let s = shared.clone();
        match out_cfg.sample_format() {
            SampleFormat::F32 => build_output::<f32>(&output, &config, mixer, cmd_rx, ev_tx, mon_rx, s),
            SampleFormat::I16 => build_output::<i16>(&output, &config, mixer, cmd_rx, ev_tx, mon_rx, s),
            SampleFormat::I32 => build_output::<i32>(&output, &config, mixer, cmd_rx, ev_tx, mon_rx, s),
            SampleFormat::U16 => build_output::<u16>(&output, &config, mixer, cmd_rx, ev_tx, mon_rx, s),
            other => Err(format!("Formato de salida no soportado: {:?}", other)),
        }?
    };

    let (in_stream, in_name, in_channels) = match (input, in_cfg) {
        (Some(dev), Some(cfg)) => {
            let dev_name = dev.name().ok();
            let sink = InputSink { tag_tx, data_tx, mon_tx, shared: shared.clone() };
            #[cfg(target_os = "windows")]
            let (raw_stream, sink) = if req.raw_input && host_name.eq_ignore_ascii_case("wasapi") {
                let err_shared = shared.clone();
                match super::wasapi_raw::WasapiRawInput::open(
                    dev_name.clone(),
                    sr,
                    sink,
                    InputSink::push_f32_or_silence,
                    move |err| err_shared.set_error(err),
                ) {
                    Ok(raw) => {
                        let ch = raw.channels();
                        eprintln!(
                            "[native-audio] entrada WASAPI en modo RAW (sin noise suppression ni efectos APO, {} ch)",
                            ch
                        );
                        (Some((InputStream::WasapiRaw(raw), ch)), None)
                    }
                    Err((recovered, reason)) => {
                        eprintln!("[native-audio] WASAPI RAW no disponible ({}); usando cpal", reason);
                        (None, Some(recovered))
                    }
                }
            } else {
                if !req.raw_input && host_name.eq_ignore_ascii_case("wasapi") {
                    eprintln!("[native-audio] entrada WASAPI estándar (efectos de Windows habilitados)");
                }
                (None, Some(sink))
            };
            #[cfg(not(target_os = "windows"))]
            let (raw_stream, sink): (Option<(InputStream, u16)>, Option<InputSink>) = (None, Some(sink));

            match raw_stream {
                Some((stream, ch)) => (Some(stream), dev_name, ch),
                None => {
                    let config: StreamConfig = cfg.config();
                    let sink = sink.expect("InputSink presente en fallback cpal");
                    let stream = match cfg.sample_format() {
                        SampleFormat::F32 => build_input::<f32>(&dev, &config, sink),
                        SampleFormat::I16 => build_input::<i16>(&dev, &config, sink),
                        SampleFormat::I32 => build_input::<i32>(&dev, &config, sink),
                        SampleFormat::U16 => build_input::<u16>(&dev, &config, sink),
                        other => Err(format!("Formato de entrada no soportado: {:?}", other)),
                    }?;
                    (Some(InputStream::Cpal(stream)), dev_name, cfg.channels())
                }
            }
        }
        _ => (None, None, 0),
    };

    out_stream.play().map_err(|e| format!("No se pudo iniciar la salida: {}", e))?;
    if let Some(s) = &in_stream {
        s.play()?;
    }
    eprintln!("[native-audio] streams iniciados OK (host={}, in_ch={}, out_ch={})", host_name, in_channels, out_channels);

    let info = EngineInfo {
        host: host_name,
        input: in_name,
        output: out_name_dbg,
        sample_rate: sr,
        input_channels: in_channels,
        output_channels: out_channels,
        warning,
    };
    Ok((Streams { _input: in_stream, _output: out_stream, cmd_tx, ev_rx, cap_tags, cap_data }, info))
}

fn build_output<T>(
    device: &cpal::Device,
    config: &StreamConfig,
    mut mixer: Mixer,
    mut cmd_rx: rtrb::Consumer<MixerCommand>,
    mut ev_tx: rtrb::Producer<MixerEvent>,
    mut mon_rx: rtrb::Consumer<f32>,
    shared: Arc<Shared>,
) -> Result<cpal::Stream, String>
where
    T: SizedSample + FromSample<f32>,
{
    let channels = config.channels as usize;
    let mut scratch = vec![0.0f32; MIX_CHUNK * channels.max(1)];
    let mut monitor = vec![0.0f32; MIX_CHUNK * 2];
    let err_shared = shared.clone();
    device
        .build_output_stream(
            config,
            move |data: &mut [T], _info: &cpal::OutputCallbackInfo| {
                let mut emit = |e: MixerEvent| {
                    let _ = ev_tx.push(e);
                };
                while let Ok(cmd) = cmd_rx.pop() {
                    mixer.handle(cmd, &mut emit);
                }
                let frames = data.len() / channels.max(1);
                // Si el monitoreo acumula retraso (entrada más rápida que la salida), se recorta
                let backlog = mon_rx.slots();
                if backlog > frames * 2 * 4 {
                    for _ in 0..(backlog - frames * 2 * 2) {
                        let _ = mon_rx.pop();
                    }
                }
                let mut done = 0;
                while done < frames {
                    let n = (frames - done).min(MIX_CHUNK);
                    let mut m = 0;
                    while m < n * 2 {
                        match mon_rx.pop() {
                            Ok(v) => {
                                monitor[m] = v;
                                m += 1;
                            }
                            Err(_) => break,
                        }
                    }
                    let out = &mut scratch[..n * channels];
                    mixer.process(out, channels, &monitor[..m - (m % 2)], &mut emit);
                    for (dst, src) in data[done * channels..(done + n) * channels].iter_mut().zip(out.iter()) {
                        *dst = T::from_sample(*src);
                    }
                    done += n;
                }
                shared.song_frame.store(mixer.song_frame(), Ordering::Relaxed);
                shared.out_frame.store(mixer.out_frame(), Ordering::Relaxed);
                shared.playing.store(mixer.is_playing(), Ordering::Relaxed);
                shared.count_in_left.store(mixer.count_in_left(), Ordering::Relaxed);
                shared.out_block.store(frames as u32, Ordering::Relaxed);
            },
            move |err| err_shared.set_error(format!("Error de salida: {}", err)),
            None,
        )
        .map_err(|e| format!("No se pudo abrir la salida: {}", e))
}

struct InputSink {
    tag_tx: rtrb::Producer<(u64, u32)>,
    data_tx: rtrb::Producer<f32>,
    mon_tx: rtrb::Producer<f32>,
    shared: Arc<Shared>,
}

impl InputSink {
    fn push_samples<T>(&mut self, data: &[T], channels: usize)
    where
        T: SizedSample,
        f32: FromSample<T>,
    {
        let ch = channels.max(1);
        let frames = data.len() / ch;
        let gain = f32::from_bits(self.shared.input_gain_bits.load(Ordering::Relaxed));
        let out_frame = self.shared.out_frame.load(Ordering::Relaxed);
        let capture = self.data_tx.slots() >= frames * 2 && self.tag_tx.slots() >= 1;
        let (mut pl, mut pr) = (0.0f32, 0.0f32);
        for i in 0..frames {
            let a = data[i * ch].to_sample::<f32>() * gain;
            let b = if ch > 1 { data[i * ch + 1].to_sample::<f32>() * gain } else { a };
            pl = pl.max(a.abs());
            pr = pr.max(b.abs());
            if capture {
                let _ = self.data_tx.push(a);
                let _ = self.data_tx.push(b);
            }
            let _ = self.mon_tx.push(a);
            let _ = self.mon_tx.push(b);
        }
        // Etiqueta después de los datos: el lector nunca ve una etiqueta sin su audio
        if capture {
            let _ = self.tag_tx.push((out_frame, frames as u32));
        }
        self.shared.peaks[0].fetch_max(pl.to_bits(), Ordering::Relaxed);
        self.shared.peaks[1].fetch_max(pr.to_bits(), Ordering::Relaxed);
        self.shared.in_block.store(frames as u32, Ordering::Relaxed);
    }

    #[cfg(target_os = "windows")]
    fn push_f32_or_silence(&mut self, data: &[f32], frames: usize, channels: usize) {
        if !data.is_empty() {
            self.push_samples(data, channels);
            return;
        }
        let out_frame = self.shared.out_frame.load(Ordering::Relaxed);
        let capture = self.data_tx.slots() >= frames * 2 && self.tag_tx.slots() >= 1;
        for _ in 0..frames {
            if capture {
                let _ = self.data_tx.push(0.0);
                let _ = self.data_tx.push(0.0);
            }
            let _ = self.mon_tx.push(0.0);
            let _ = self.mon_tx.push(0.0);
        }
        if capture {
            let _ = self.tag_tx.push((out_frame, frames as u32));
        }
        self.shared.in_block.store(frames as u32, Ordering::Relaxed);
    }
}

fn build_input<T>(
    device: &cpal::Device,
    config: &StreamConfig,
    mut sink: InputSink,
) -> Result<cpal::Stream, String>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    let channels = config.channels as usize;
    let err_shared = sink.shared.clone();
    device
        .build_input_stream(
            config,
            move |data: &[T], _info: &cpal::InputCallbackInfo| {
                sink.push_samples(data, channels);
            },
            move |err| err_shared.set_error(format!("Error de entrada: {}", err)),
            None,
        )
        .map_err(|e| format!("No se pudo abrir la entrada: {}", e))
}
