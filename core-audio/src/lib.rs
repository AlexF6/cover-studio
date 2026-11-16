pub mod analyzer;
pub mod dsp;
pub mod engine;
pub mod guitar_tab;
pub mod linux_dev;
pub mod loopback;
pub mod midi_export;
pub mod playback;
pub mod probe;
pub mod ringbuf;
pub mod timeline;
pub mod windows_asio;

use probe::{select_best_driver, AudioDriverInfo};

/// Reporte consolidado de sondeo de drivers para la UI.
#[derive(Debug, Clone, PartialEq)]
pub struct SystemAudioProbeReport {
    pub target_os: &'static str,
    pub detected_4sio_or_asio4all: bool,
    pub selected_driver_id: Option<String>,
    pub drivers: Vec<AudioDriverInfo>,
}

/// Ejecuta el sondeo del sistema de audio apropiado según el SO actual.
pub fn probe_system_audio_drivers() -> SystemAudioProbeReport {
    #[cfg(target_os = "windows")]
    let (target_os, drivers) = ("windows", windows_asio::probe_windows_drivers());

    #[cfg(target_os = "linux")]
    let (target_os, drivers) = ("linux", linux_dev::probe_linux_dev_drivers());

    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    let (target_os, drivers) = ("other", Vec::new());

    let detected_4sio_or_asio4all = drivers
        .iter()
        .any(|d| d.available && d.matched_4sio_alias);
    let selected_driver_id = select_best_driver(&drivers).map(|d| d.id.clone());

    SystemAudioProbeReport {
        target_os,
        detected_4sio_or_asio4all,
        selected_driver_id,
        drivers,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_probe_returns_selected_driver_on_linux_dev() {
        let report = probe_system_audio_drivers();
        assert!(!report.drivers.is_empty());
        assert!(report.selected_driver_id.is_some());
    }
}
