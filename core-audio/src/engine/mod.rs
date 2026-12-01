//! Motor de audio nativo para grabar covers de guitarra.
//!
//! Las piezas puras (`mixer`, `assemble`, `pitch`, `wavio`) se compilan y prueban en cualquier
//! plataforma; la capa de dispositivos (`native`, cpal: WASAPI / ASIO / ALSA) va tras la feature
//! `native-engine`.

pub mod assemble;
pub mod calibration;
pub mod mixer;
pub mod pitch;
pub mod rates;
pub mod wavio;

#[cfg(feature = "native-engine")]
pub mod native;
#[cfg(all(feature = "native-engine", target_os = "windows"))]
mod wasapi_raw;
