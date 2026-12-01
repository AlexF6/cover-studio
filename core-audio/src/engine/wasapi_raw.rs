//! Captura WASAPI en modo RAW (`AUDCLNT_STREAMOPTIONS_RAW`) para Windows.
//!
//! `cpal` 0.15 abre WASAPI compartido sin `IAudioClient2::SetClientProperties`, por lo que Windows
//! aplica los efectos APO por defecto del dispositivo (supresión de ruido, cancelación de eco,
//! AGC, Voice Clarity y mejoras del fabricante). Este módulo solicita `AUDCLNT_STREAMOPTIONS_RAW`
//! antes de `Initialize()` para recibir el sonido limpio sin procesamiento del sistema.

use std::ffi::OsString;
use std::mem;
use std::os::windows::ffi::OsStringExt;
use std::ptr;
use std::slice;
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::{self, JoinHandle};

use windows::Win32::Devices::Properties;
use windows::Win32::Foundation::{self, FALSE, HANDLE, WAIT_OBJECT_0};
use windows::Win32::Media::{Audio, KernelStreaming, Multimedia};
use windows::Win32::System::Com::{self, StructuredStorage, STGM_READ};
use windows::Win32::System::Threading;
use windows::Win32::System::Variant::VT_LPWSTR;

enum Cmd {
    Start,
    Stop,
}

pub struct WasapiRawInput {
    tx: Sender<Cmd>,
    cmd_event_raw: isize,
    thread: Option<JoinHandle<()>>,
    channels: u16,
}

impl WasapiRawInput {
    /// Abre el dispositivo WASAPI indicado (o el predeterminado) con `AUDCLNT_STREAMOPTIONS_RAW`.
    /// Si el driver no soporta modo RAW devuelve `Err((state, motivo))` para hacer fallback a `cpal`
    /// sin perder los productores lock-free del canal de captura.
    pub fn open<S, E>(
        device_name: Option<String>,
        sample_rate: u32,
        state: S,
        on_samples: fn(&mut S, &[f32], usize, usize),
        on_error: E,
    ) -> Result<Self, (S, String)>
    where
        S: Send + 'static,
        E: FnMut(String) + Send + 'static,
    {
        let cmd_event = match unsafe { Threading::CreateEventA(None, false, false, windows::core::PCSTR(ptr::null())) } {
            Ok(ev) => ev,
            Err(e) => return Err((state, format!("CreateEventA falló: {}", e))),
        };
        let cmd_event_raw = cmd_event.0;

        let (tx, rx) = mpsc::channel::<Cmd>();
        let (init_tx, init_rx) = mpsc::channel::<Result<u16, (S, String)>>();

        let thread = match thread::Builder::new()
            .name("cover-wasapi-raw-in".into())
            .spawn(move || {
                run_thread(
                    device_name.as_deref(),
                    sample_rate,
                    HANDLE(cmd_event_raw),
                    rx,
                    init_tx,
                    state,
                    on_samples,
                    on_error,
                );
            }) {
            Ok(t) => t,
            Err(e) => {
                unsafe {
                    let _ = Foundation::CloseHandle(HANDLE(cmd_event_raw));
                }
                panic!("No se pudo crear el hilo WASAPI RAW: {}", e);
            }
        };

        match init_rx.recv() {
            Ok(Ok(channels)) => Ok(Self {
                tx,
                cmd_event_raw,
                thread: Some(thread),
                channels,
            }),
            Ok(Err((state, err))) => {
                let _ = thread.join();
                unsafe {
                    let _ = Foundation::CloseHandle(HANDLE(cmd_event_raw));
                }
                Err((state, err))
            }
            Err(_) => {
                let _ = thread.join();
                unsafe {
                    let _ = Foundation::CloseHandle(HANDLE(cmd_event_raw));
                }
                panic!("El hilo WASAPI RAW terminó inesperadamente durante la inicialización");
            }
        }
    }

    pub fn channels(&self) -> u16 {
        self.channels
    }

    pub fn play(&self) -> Result<(), String> {
        self.tx.send(Cmd::Start).map_err(|_| "El hilo WASAPI RAW no responde".to_string())?;
        unsafe {
            Threading::SetEvent(HANDLE(self.cmd_event_raw)).map_err(|e| format!("SetEvent falló: {}", e))?;
        }
        Ok(())
    }
}

impl Drop for WasapiRawInput {
    fn drop(&mut self) {
        let _ = self.tx.send(Cmd::Stop);
        unsafe {
            let _ = Threading::SetEvent(HANDLE(self.cmd_event_raw));
        }
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
        unsafe {
            let _ = Foundation::CloseHandle(HANDLE(self.cmd_event_raw));
        }
    }
}

struct ComGuard(bool);
impl ComGuard {
    fn init() -> Self {
        let hr = unsafe { Com::CoInitializeEx(None, Com::COINIT_MULTITHREADED) };
        Self(hr.is_ok())
    }
}
impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe { Com::CoUninitialize() };
        }
    }
}

struct EventGuard(HANDLE);
impl Drop for EventGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = Foundation::CloseHandle(self.0);
        }
    }
}

struct WaveFormatGuard(*mut Audio::WAVEFORMATEX);
impl Drop for WaveFormatGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { Com::CoTaskMemFree(Some(self.0 as *mut _)) };
        }
    }
}

fn device_friendly_name(device: &Audio::IMMDevice) -> Option<String> {
    unsafe {
        let store = device.OpenPropertyStore(STGM_READ).ok()?;
        let mut val = store
            .GetValue(&Properties::DEVPKEY_Device_FriendlyName as *const _ as *const _)
            .ok()?;
        let raw = &val.as_raw().Anonymous.Anonymous;
        let out = if raw.vt == VT_LPWSTR.0 {
            let ptr_u16 = *(&raw.Anonymous as *const _ as *const *const u16);
            if ptr_u16.is_null() {
                None
            } else {
                let mut len = 0usize;
                while *ptr_u16.add(len) != 0 {
                    len += 1;
                }
                let name = OsString::from_wide(slice::from_raw_parts(ptr_u16, len))
                    .to_string_lossy()
                    .into_owned();
                Some(name)
            }
        } else {
            None
        };
        let _ = StructuredStorage::PropVariantClear(&mut val);
        out
    }
}

fn find_capture_device(target_name: Option<&str>) -> Result<Audio::IMMDevice, String> {
    unsafe {
        let enumerator: Audio::IMMDeviceEnumerator =
            Com::CoCreateInstance(&Audio::MMDeviceEnumerator, None, Com::CLSCTX_ALL)
                .map_err(|e| format!("MMDeviceEnumerator falló: {}", e))?;
        if let Some(wanted) = target_name {
            let collection = enumerator
                .EnumAudioEndpoints(Audio::eCapture, Audio::DEVICE_STATE_ACTIVE)
                .map_err(|e| format!("EnumAudioEndpoints falló: {}", e))?;
            let count = collection.GetCount().map_err(|e| format!("GetCount falló: {}", e))?;
            for i in 0..count {
                if let Ok(dev) = collection.Item(i) {
                    if device_friendly_name(&dev).as_deref() == Some(wanted) {
                        return Ok(dev);
                    }
                }
            }
            return Err(format!("No se encontró el dispositivo WASAPI «{}»", wanted));
        }
        enumerator
            .GetDefaultAudioEndpoint(Audio::eCapture, Audio::eConsole)
            .map_err(|e| format!("GetDefaultAudioEndpoint falló: {}", e))
    }
}

fn channel_mask(channels: u16) -> u32 {
    match channels {
        1 => KernelStreaming::SPEAKER_FRONT_CENTER,
        2 => KernelStreaming::SPEAKER_FRONT_LEFT | KernelStreaming::SPEAKER_FRONT_RIGHT,
        n => ((1u32).checked_shl(n as u32).unwrap_or(0)).wrapping_sub(1),
    }
}

fn make_f32_format(sample_rate: u32, channels: u16) -> Audio::WAVEFORMATEXTENSIBLE {
    let bits_per_sample: u16 = 32;
    let block_align = channels * (bits_per_sample / 8);
    let avg_bytes_per_sec = sample_rate * block_align as u32;
    Audio::WAVEFORMATEXTENSIBLE {
        Format: Audio::WAVEFORMATEX {
            wFormatTag: KernelStreaming::WAVE_FORMAT_EXTENSIBLE as u16,
            nChannels: channels,
            nSamplesPerSec: sample_rate,
            nAvgBytesPerSec: avg_bytes_per_sec,
            nBlockAlign: block_align,
            wBitsPerSample: bits_per_sample,
            cbSize: (mem::size_of::<Audio::WAVEFORMATEXTENSIBLE>() - mem::size_of::<Audio::WAVEFORMATEX>()) as u16,
        },
        Samples: Audio::WAVEFORMATEXTENSIBLE_0 {
            wValidBitsPerSample: bits_per_sample,
        },
        dwChannelMask: channel_mask(channels),
        SubFormat: Multimedia::KSDATAFORMAT_SUBTYPE_IEEE_FLOAT,
    }
}

fn init_raw_client(
    device_name: Option<&str>,
    sample_rate: u32,
) -> Result<(Audio::IAudioClient2, Audio::IAudioCaptureClient, EventGuard, u16), String> {
    unsafe {
        let device = find_capture_device(device_name)?;
        let audio_client: Audio::IAudioClient2 = device
            .Activate(Com::CLSCTX_ALL, None)
            .map_err(|e| format!("Activate(IAudioClient2) falló: {}", e))?;

        let props = Audio::AudioClientProperties {
            cbSize: mem::size_of::<Audio::AudioClientProperties>() as u32,
            bIsOffload: FALSE,
            eCategory: Audio::AudioCategory_Other,
            Options: Audio::AUDCLNT_STREAMOPTIONS_RAW,
        };
        audio_client.SetClientProperties(&props).map_err(|e| {
            if e.code() == Audio::AUDCLNT_E_RAW_MODE_UNSUPPORTED {
                "El dispositivo no admite WASAPI RAW (AUDCLNT_E_RAW_MODE_UNSUPPORTED)".to_string()
            } else {
                format!("SetClientProperties(RAW) falló: {}", e)
            }
        })?;

        let mix_ptr = audio_client
            .GetMixFormat()
            .map_err(|e| format!("GetMixFormat(RAW) falló: {}", e))?;
        let _mix_guard = WaveFormatGuard(mix_ptr);
        let channels = (*mix_ptr).nChannels.max(1);

        let wfex = make_f32_format(sample_rate, channels);
        let base_flags = Audio::AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
        let conv_flags = base_flags
            | Audio::AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
            | Audio::AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;

        if audio_client
            .Initialize(Audio::AUDCLNT_SHAREMODE_SHARED, base_flags, 0, 0, &wfex.Format, None)
            .is_err()
        {
            audio_client
                .Initialize(Audio::AUDCLNT_SHAREMODE_SHARED, conv_flags, 0, 0, &wfex.Format, None)
                .map_err(|e| format!("Initialize(RAW) falló: {}", e))?;
        }

        let capture_event = Threading::CreateEventA(None, false, false, windows::core::PCSTR(ptr::null()))
            .map_err(|e| format!("CreateEventA(capture) falló: {}", e))?;
        let capture_guard = EventGuard(capture_event);
        audio_client
            .SetEventHandle(capture_event)
            .map_err(|e| format!("SetEventHandle falló: {}", e))?;

        let capture_client: Audio::IAudioCaptureClient = audio_client
            .GetService()
            .map_err(|e| format!("GetService(IAudioCaptureClient) falló: {}", e))?;

        Ok((audio_client, capture_client, capture_guard, channels))
    }
}

fn run_thread<S, E>(
    device_name: Option<&str>,
    sample_rate: u32,
    cmd_event: HANDLE,
    rx: Receiver<Cmd>,
    init_tx: Sender<Result<u16, (S, String)>>,
    mut state: S,
    on_samples: fn(&mut S, &[f32], usize, usize),
    mut on_error: E,
) where
    E: FnMut(String),
{
    let _com = ComGuard::init();
    let (audio_client, capture_client, capture_guard, channels) = match init_raw_client(device_name, sample_rate) {
        Ok(v) => v,
        Err(e) => {
            let _ = init_tx.send(Err((state, e)));
            return;
        }
    };
    let ch = channels as usize;
    let _ = init_tx.send(Ok(channels));

    unsafe {
        let _ = Threading::SetThreadPriority(Threading::GetCurrentThread(), Threading::THREAD_PRIORITY_TIME_CRITICAL);
    }

    let handles = [cmd_event, capture_guard.0];
    let mut started = false;

    loop {
        let wait = unsafe { Threading::WaitForMultipleObjectsEx(&handles, false, Threading::INFINITE, false) };
        if wait == Foundation::WAIT_FAILED {
            on_error("WaitForMultipleObjectsEx falló en WASAPI RAW".into());
            break;
        }
        let idx = (wait.0 - WAIT_OBJECT_0.0) as usize;
        if idx == 0 {
            let mut should_exit = false;
            for cmd in rx.try_iter() {
                match cmd {
                    Cmd::Start => {
                        if !started {
                            if let Err(e) = unsafe { audio_client.Start() } {
                                on_error(format!("Error al iniciar entrada WASAPI RAW: {}", e));
                                should_exit = true;
                                break;
                            }
                            started = true;
                        }
                    }
                    Cmd::Stop => {
                        should_exit = true;
                        break;
                    }
                }
            }
            if should_exit {
                break;
            }
        } else if idx == 1 && started {
            loop {
                let next = match unsafe { capture_client.GetNextPacketSize() } {
                    Ok(n) => n,
                    Err(e) => {
                        on_error(format!("Error leyendo entrada WASAPI RAW: {}", e));
                        return;
                    }
                };
                if next == 0 {
                    break;
                }
                let mut data_ptr = ptr::null_mut();
                let mut num_frames = 0u32;
                let mut flags = 0u32;
                if let Err(e) = unsafe { capture_client.GetBuffer(&mut data_ptr, &mut num_frames, &mut flags, None, None) } {
                    on_error(format!("Error en GetBuffer WASAPI RAW: {}", e));
                    return;
                }
                let frames = num_frames as usize;
                if frames > 0 {
                    let silent = (flags & Audio::AUDCLNT_BUFFERFLAGS_SILENT.0 as u32) != 0 || data_ptr.is_null();
                    if silent {
                        on_samples(&mut state, &[], frames, ch);
                    } else {
                        let samples = unsafe { slice::from_raw_parts(data_ptr as *const f32, frames * ch) };
                        on_samples(&mut state, samples, frames, ch);
                    }
                }
                if let Err(e) = unsafe { capture_client.ReleaseBuffer(num_frames) } {
                    on_error(format!("Error en ReleaseBuffer WASAPI RAW: {}", e));
                    return;
                }
            }
        }
    }

    if started {
        unsafe {
            let _ = audio_client.Stop();
        }
    }
}
