use std::fmt;

/// Tipo de backend/driver de audio detectado en el sistema.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DriverKind {
    /// ASIO4ALL o alias literal "4SIO".
    Asio4All,
    /// Driver ASIO nativo de fabricante (Focusrite, Audient, Steinberg, etc.).
    AsioNative,
    /// WineASIO (puente ASIO sobre JACK en Linux/Wine).
    WineAsio,
    /// WASAPI en modo exclusivo (respaldo de baja latencia en Windows).
    WasapiExclusive,
    /// WASAPI en modo compartido (respaldo seguro si otro programa bloquea ASIO4ALL).
    WasapiShared,
    /// PipeWire (entorno de desarrollo Linux).
    PipeWire,
    /// JACK (baja latencia en Linux).
    Jack,
    /// ALSA directo (entorno de desarrollo Linux).
    Alsa,
}

impl DriverKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            DriverKind::Asio4All => "asio4all",
            DriverKind::AsioNative => "asio_native",
            DriverKind::WineAsio => "wineasio",
            DriverKind::WasapiExclusive => "wasapi_exclusive",
            DriverKind::WasapiShared => "wasapi_shared",
            DriverKind::PipeWire => "pipewire",
            DriverKind::Jack => "jack",
            DriverKind::Alsa => "alsa",
        }
    }

    pub fn is_low_latency(&self) -> bool {
        matches!(
            self,
            DriverKind::Asio4All
                | DriverKind::AsioNative
                | DriverKind::WineAsio
                | DriverKind::WasapiExclusive
                | DriverKind::PipeWire
                | DriverKind::Jack
        )
    }
}

impl fmt::Display for DriverKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Dirección física del pin/canal dentro del dispositivo de audio.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelDirection {
    Input,
    Output,
}

/// Estado operativo de un pin WDM agregado dentro de ASIO4ALL.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PinStatus {
    /// Activo y listo para captura/reproducción.
    Active,
    /// Disponible pero deshabilitado en el panel de ASIO4ALL.
    Inactive,
    /// Bloqueado por otra aplicación (ej. navegador o audio exclusivo de Windows).
    BlockedByOtherApp,
    /// Error de sincronización o estado "Beyond Logic" en ASIO4ALL.
    SyncError,
}

/// Canal o pin individual expuesto por el driver (soporta dispositivos agregados en ASIO4ALL).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioChannelPin {
    pub index: usize,
    pub name: String,
    pub device_group: String,
    pub direction: ChannelDirection,
    pub status: PinStatus,
}

/// Entrada consultada del Registro de Windows (`HKLM\SOFTWARE\ASIO\*`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AsioRegistryEntry {
    pub key_name: String,
    pub clsid: String,
    pub description: String,
    pub dll_path: Option<String>,
    pub dll_exists: bool,
}

/// Diagnóstico de conflicto de exclusividad WDM típico de ASIO4ALL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExclusivityDiagnostic {
    pub has_conflict: bool,
    pub blocked_pins: Vec<String>,
    pub summary: String,
    pub suggested_action: String,
}

/// Desglose de latencia estimado + compensación calibrada.
#[derive(Debug, Clone, PartialEq)]
pub struct LatencyBreakdown {
    pub sample_rate_hz: u32,
    pub buffer_size_samples: u32,
    pub input_latency_ms: f64,
    pub output_latency_ms: f64,
    pub round_trip_ms: f64,
    pub calibrated_offset_samples: i64,
}

/// Reporte completo de un driver/dispositivo sondeado por `AudioDriverProbe`.
#[derive(Debug, Clone, PartialEq)]
pub struct AudioDriverInfo {
    pub id: String,
    pub display_name: String,
    pub matched_4sio_alias: bool,
    pub kind: DriverKind,
    pub priority: u8,
    pub available: bool,
    pub supports_control_panel: bool,
    pub supported_sample_rates: Vec<u32>,
    pub supported_buffer_sizes: Vec<u32>,
    pub active_sample_rate: u32,
    pub active_buffer_size: u32,
    pub channels: Vec<AudioChannelPin>,
    pub diagnostic: ExclusivityDiagnostic,
    pub latency: LatencyBreakdown,
}

/// Resultado de clasificación para un nombre de driver o dispositivo.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DriverClassification {
    pub kind: DriverKind,
    pub priority: u8,
    pub matched_4sio_alias: bool,
}

/// Clasifica un nombre de driver detectado y detecta explícitamente alias `4SIO` / `ASIO4ALL`.
pub fn classify_driver_name(name: &str) -> DriverClassification {
    let lower = name.trim().to_ascii_lowercase();

    if lower.contains("asio4all") || lower.contains("4sio") {
        return DriverClassification {
            kind: DriverKind::Asio4All,
            priority: 100,
            matched_4sio_alias: true,
        };
    }

    if lower.contains("wineasio") {
        return DriverClassification {
            kind: DriverKind::WineAsio,
            priority: 85,
            matched_4sio_alias: true,
        };
    }

    if lower.contains("asio") {
        return DriverClassification {
            kind: DriverKind::AsioNative,
            priority: 90,
            matched_4sio_alias: false,
        };
    }

    if lower.contains("wasapi") && lower.contains("excl") {
        return DriverClassification {
            kind: DriverKind::WasapiExclusive,
            priority: 60,
            matched_4sio_alias: false,
        };
    }

    if lower.contains("wasapi") {
        return DriverClassification {
            kind: DriverKind::WasapiShared,
            priority: 40,
            matched_4sio_alias: false,
        };
    }

    if lower.contains("pipewire") {
        return DriverClassification {
            kind: DriverKind::PipeWire,
            priority: 75,
            matched_4sio_alias: false,
        };
    }

    if lower.contains("jack") {
        return DriverClassification {
            kind: DriverKind::Jack,
            priority: 70,
            matched_4sio_alias: false,
        };
    }

    DriverClassification {
        kind: DriverKind::Alsa,
        priority: 30,
        matched_4sio_alias: false,
    }
}

/// Calcula el desglose de latencia en milisegundos a partir del tamaño de búfer y tasa de muestreo.
pub fn estimate_latency(
    sample_rate_hz: u32,
    buffer_size_samples: u32,
    safety_margin_samples: u32,
    calibrated_offset_samples: i64,
) -> LatencyBreakdown {
    let sr = sample_rate_hz.max(1) as f64;
    let buf = buffer_size_samples as f64;
    let safety = safety_margin_samples as f64;

    let input_latency_ms = (buf / sr) * 1000.0;
    let output_latency_ms = ((buf + safety) / sr) * 1000.0;
    let round_trip_ms = input_latency_ms + output_latency_ms;

    LatencyBreakdown {
        sample_rate_hz,
        buffer_size_samples,
        input_latency_ms,
        output_latency_ms,
        round_trip_ms,
        calibrated_offset_samples,
    }
}

/// Evalúa los pines agregados de ASIO4ALL y construye un diagnóstico accionable de conflictos WDM.
pub fn diagnose_pins(pins: &[AudioChannelPin]) -> ExclusivityDiagnostic {
    let mut blocked = Vec::new();
    let mut sync_errors = Vec::new();
    let mut active_inputs = 0usize;
    let mut active_outputs = 0usize;

    for pin in pins {
        match pin.status {
            PinStatus::BlockedByOtherApp => blocked.push(pin.name.clone()),
            PinStatus::SyncError => sync_errors.push(pin.name.clone()),
            PinStatus::Active => match pin.direction {
                ChannelDirection::Input => active_inputs += 1,
                ChannelDirection::Output => active_outputs += 1,
            },
            PinStatus::Inactive => {}
        }
    }

    if !blocked.is_empty() {
        return ExclusivityDiagnostic {
            has_conflict: true,
            blocked_pins: blocked.clone(),
            summary: format!(
                "ASIO4ALL detectó dispositivos bloqueados por otro programa ({}).",
                blocked.join(", ")
            ),
            suggested_action: String::from(
                "Cierra navegadores/reproductores (YouTube, Spotify) o desmarca 'Permitir que las aplicaciones tomen el control exclusivo' en Propiedades de sonido de Windows y pulsa Reintentar.",
            ),
        };
    }

    if !sync_errors.is_empty() {
        return ExclusivityDiagnostic {
            has_conflict: true,
            blocked_pins: sync_errors.clone(),
            summary: format!(
                "Error de sincronización (Beyond Logic) en pines: {}.",
                sync_errors.join(", ")
            ),
            suggested_action: String::from(
                "Abre el Panel ASIO4ALL, ajusta la tasa a 48 kHz en todos los dispositivos agregados y sube el búfer a 256 samples.",
            ),
        };
    }

    if active_inputs == 0 || active_outputs == 0 {
        return ExclusivityDiagnostic {
            has_conflict: true,
            blocked_pins: Vec::new(),
            summary: format!(
                "Faltan canales activos en ASIO4ALL (Entradas activas: {}, Salidas activas: {}).",
                active_inputs, active_outputs
            ),
            suggested_action: String::from(
                "Abre el Panel ASIO4ALL y enciende al menos una entrada (Micrófono/Guitarra) y una salida (Audífonos/Realtek).",
            ),
        };
    }

    ExclusivityDiagnostic {
        has_conflict: false,
        blocked_pins: Vec::new(),
        summary: format!(
            "ASIO4ALL listo: {} entrada(s) y {} salida(s) activas sin conflictos.",
            active_inputs, active_outputs
        ),
        suggested_action: String::new(),
    }
}

/// Selecciona automáticamente el mejor driver disponible priorizando `4SIO / ASIO4ALL` y validez de DLL.
pub fn select_best_driver<'a>(drivers: &'a [AudioDriverInfo]) -> Option<&'a AudioDriverInfo> {
    drivers
        .iter()
        .filter(|d| d.available)
        .max_by_key(|d| {
            let no_conflict_bonus = if d.diagnostic.has_conflict { 0u16 } else { 10u16 };
            (d.priority as u16) * 20 + no_conflict_bonus
        })
}

/// Convierte entradas del Registro ASIO de Windows en candidatos verificados (descartando DLLs huérfanas).
pub fn build_driver_candidates_from_registry(entries: &[AsioRegistryEntry]) -> Vec<AudioDriverInfo> {
    let mut results = Vec::with_capacity(entries.len());

    for entry in entries {
        let label = if entry.description.trim().is_empty() {
            entry.key_name.as_str()
        } else {
            entry.description.as_str()
        };
        let classification = classify_driver_name(label);
        let fallback_class = if classification.matched_4sio_alias {
            classification
        } else {
            let key_class = classify_driver_name(&entry.key_name);
            if key_class.priority > classification.priority {
                key_class
            } else {
                classification
            }
        };

        let diagnostic = if entry.dll_exists {
            ExclusivityDiagnostic {
                has_conflict: false,
                blocked_pins: Vec::new(),
                summary: String::from("Driver ASIO registrado y DLL verificada en disco."),
                suggested_action: String::new(),
            }
        } else {
            ExclusivityDiagnostic {
                has_conflict: true,
                blocked_pins: Vec::new(),
                summary: format!(
                    "Entrada de registro huérfana para '{}': DLL no encontrada.",
                    label
                ),
                suggested_action: String::from(
                    "Reinstala ASIO4ALL v2 o selecciona otro driver de audio disponible.",
                ),
            }
        };

        results.push(AudioDriverInfo {
            id: format!("asio:{}", entry.key_name),
            display_name: if fallback_class.matched_4sio_alias {
                format!("{} (4SIO)", label)
            } else {
                label.to_string()
            },
            matched_4sio_alias: fallback_class.matched_4sio_alias,
            kind: fallback_class.kind,
            priority: fallback_class.priority,
            available: entry.dll_exists,
            supports_control_panel: entry.dll_exists,
            supported_sample_rates: vec![44100, 48000, 96000],
            supported_buffer_sizes: vec![64, 128, 256, 512, 1024],
            active_sample_rate: 48000,
            active_buffer_size: 128,
            channels: Vec::new(),
            diagnostic,
            latency: estimate_latency(48000, 128, 128, 0),
        });
    }

    results.sort_by(|a, b| b.priority.cmp(&a.priority));
    results
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_4sio_and_asio4all_with_highest_priority() {
        let a = classify_driver_name("ASIO4ALL v2");
        assert_eq!(a.kind, DriverKind::Asio4All);
        assert_eq!(a.priority, 100);
        assert!(a.matched_4sio_alias);

        let b = classify_driver_name("Mi Driver 4SIO Personalizado");
        assert_eq!(b.kind, DriverKind::Asio4All);
        assert!(b.matched_4sio_alias);

        let c = classify_driver_name("Focusrite USB ASIO");
        assert_eq!(c.kind, DriverKind::AsioNative);
        assert!(!c.matched_4sio_alias);
        assert!(a.priority > c.priority);
    }

    #[test]
    fn detects_wdm_exclusivity_conflict_on_aggregated_pins() {
        let pins = vec![
            AudioChannelPin {
                index: 0,
                name: "USB Mic Ch1".into(),
                device_group: "USB Condenser".into(),
                direction: ChannelDirection::Input,
                status: PinStatus::Active,
            },
            AudioChannelPin {
                index: 1,
                name: "Realtek HD Audio Out".into(),
                device_group: "Realtek".into(),
                direction: ChannelDirection::Output,
                status: PinStatus::BlockedByOtherApp,
            },
        ];

        let diag = diagnose_pins(&pins);
        assert!(diag.has_conflict);
        assert_eq!(diag.blocked_pins, vec!["Realtek HD Audio Out"]);
        assert!(diag.summary.contains("bloqueados"));
    }

    #[test]
    fn filters_orphan_registry_entries_and_selects_valid_asio4all() {
        let entries = vec![
            AsioRegistryEntry {
                key_name: "BrokenASIO".into(),
                clsid: "{0000}".into(),
                description: "4SIO Broken".into(),
                dll_path: Some("C:\\missing.dll".into()),
                dll_exists: false,
            },
            AsioRegistryEntry {
                key_name: "ASIO4ALL v2".into(),
                clsid: "{1111}".into(),
                description: "ASIO4ALL v2".into(),
                dll_path: Some("C:\\Program Files\\ASIO4ALL v2\\asio4all64.dll".into()),
                dll_exists: true,
            },
        ];

        let drivers = build_driver_candidates_from_registry(&entries);
        assert_eq!(drivers.len(), 2);
        let best = select_best_driver(&drivers).expect("should pick valid driver");
        assert_eq!(best.id, "asio:ASIO4ALL v2");
        assert!(best.matched_4sio_alias);
        assert!(best.available);
    }

    #[test]
    fn estimates_round_trip_latency_accurately() {
        let lat = estimate_latency(48_000, 128, 128, 14);
        assert!((lat.input_latency_ms - 2.666_666_6).abs() < 0.01);
        assert!((lat.output_latency_ms - 5.333_333_3).abs() < 0.01);
        assert!((lat.round_trip_ms - 8.0).abs() < 0.01);
        assert_eq!(lat.calibrated_offset_samples, 14);
    }
}
