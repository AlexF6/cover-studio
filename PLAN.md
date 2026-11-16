# Plan de Arquitectura y Desarrollo: Cover Studio (Editor de Audio para Covers de Voz y Guitarra)

> **Objetivo:** Editor de audio / mini-DAW especializado para grabar covers de **voz y guitarra** en **Windows** con **ASIO4ALL (`4SIO`)**, acelerado por **AMD Radeon RX 6600 (8 GB VRAM)** mediante formatos seguros (**ONNX / GGML / Safetensors**), que separa pistas, extrae letra y notas/acordes, los muestra sincronizados en vivo durante la práctica/grabación y ofrece herramientas completas de edición, mezcla y exportación.

---

## 1. Decisiones de Diseño Confirmadas

| Área | Decisión Acordada |
| :--- | :--- |
| **Driver de Audio (`4SIO`)** | **ASIO4ALL** en **Windows**, con soporte de **dispositivos agregados** (ej. mic/guitarra USB + salida Realtek), selector de canal por pista, detección de conflictos de exclusividad WDM y **WASAPI** como fallback automático. |
| **Entorno Dev vs Target** | Target principal **Windows (`.exe`)** con **Steinberg ASIO SDK** enlazado vía `cpal` (uso privado/personal, sin subir el SDK al repo). Backend Linux ligero (`PipeWire / ALSA`) únicamente para desarrollar y probar UI/pipeline en el entorno Linux actual. |
| **Hardware IA (RX 6600)** | **Sin PyTorch** ni CUDA/ROCm Windows. Todo corre acelerado en **RX 6600** vía **`onnxruntime-directml`** (`DmlExecutionProvider`) y **`whisper.cpp` con backend Vulkan (`ggml-vulkan`)**. |
| **Seguridad y Modelos** | Descarga automática desde **Hugging Face** exclusivamente en formatos seguros (**`.onnx`**, **`.gguf`/`.bin` GGML**, **`.safetensors`**) con **revisión pineada y verificación SHA-256**. Cero archivos Pickle (`.pt`/`.pth`), cero `trust_remote_code`, **cero LLMs** en el pipeline (sin riesgo de *prompt injection* ni RCE). |
| **Instrumentos y Grabación** | Covers de **Voz y Guitarra**. Soporta tanto **overdubbing por capas** (*Take Lanes / Comping* + *Punch-In*) como **armado simultáneo de 2 pistas** (Voz + Guitarra en vivo), con toggle de monitoreo **On/Off** por pista. |
| **Vista en Tiempo Real** | Vista combinada: **Teleprompter palabra por palabra** + **Carril de Acordes (con diagramas de guitarra y cálculo de Capo)** + **Piano Roll melódico** con **afinación en vivo** superpuesta. |
| **Extracción de Letra** | Modo híbrido sin PyTorch: transcripción automática palabra por palabra con **`whisper.cpp` (Vulkan + DTW)** + opción de **pegar letra oficial** y alinearla mediante **ONNX CTC / Viterbi**. |
| **DSP y Efectos** | Cadena DSP integrada ligera (**Afinador cromático, Noise Gate, EQ, Compresor, De-Esser, Reverb/Delay Sends, Limitador Master**) + soporte de plugins **VST3 / CLAP** en Fase 4. |
| **Stack Técnico** | **Tauri v2** (Rust para motor ASIO4ALL/DSP + React/TypeScript/Canvas a 60 FPS) + **Sidecar IA ligero** (Python embebido sin PyTorch con `onnxruntime-directml` + binario `whisper.cpp` Vulkan). |
| **Exportación MVP** | Mixdown estéreo (`WAV 24-bit`, `FLAC`, `MP3` con normalización LUFS), stems individuales, letra sincronizada (`.lrc`) y notas (`.mid`). Render de video karaoke reservado para Fase 5. |

---

## 2. Motor de Audio y Detección Automática de `4SIO` (ASIO4ALL)

### 2.1 Rutina de Descubrimiento (`AudioDriverProbe`)
Al arrancar la app y al conectar/desconectar dispositivos (*hot-plug*):

1. **En Windows (Objetivo principal):**
   - Leer `HKLM\SOFTWARE\ASIO\*` (y `WOW6432Node`) para enumerar los drivers registrados por `CLSID` y verificar que la DLL exista en disco.
   - Priorizar automáticamente **`ASIO4ALL`** (identificando nombres/alias `ASIO4ALL`, `ASIO4ALL v2`, `4SIO`) y también listar drivers ASIO nativos si los hubiera, dejando **WASAPI Exclusivo / Compartido** como respaldo automático.
   - **Soporte de Dispositivos Agregados en ASIO4ALL:** enumerar todos los pines/canales de entrada y salida que ASIO4ALL expone (por ejemplo: `Input 1-2: Micrófono USB` + `Input 3: Adaptador Guitarra` + `Output 1-2: Realtek Audio`), permitiendo asignar **entradas independientes por cada pista armada**.
2. **En Linux (Solo entorno de desarrollo y pruebas):**
   - Backend ligero vía `cpal` sobre **PipeWire / ALSA** para validar reproducción, timeline, grabación de prueba y UI a 60 FPS dentro del workspace actual antes de compilar el `.exe` en Windows.

### 2.2 Diagnóstico, Conflictos y Calibración
- **Handshake asíncrono:** la inicialización y sondeo de `ASIO4ALL` se ejecuta fuera del hilo de la UI para no congelar la interfaz.
- **Indicador permanente en la barra superior:**
  - Badge en vivo: `4SIO / ASIO4ALL v2 • 48 kHz • 128 smp • 5.3 ms` + contador de *xruns* / cortes.
  - Botón directo **"Panel ASIO4ALL"** (`ASIOControlPanel()`) para activar/desactivar dispositivos WDM agregados sin cerrar el editor.
- **Detección de conflictos de exclusividad WDM:**
  - Problema típico de ASIO4ALL: si Chrome/YouTube/Spotify o el modo exclusivo de Windows bloquean el dispositivo Realtek o el micrófono, ASIO4ALL muestra pines con una "X" roja o falla al abrir el stream.
  - La app detecta el fallo específico de apertura de canal, informa qué entrada/salida quedó bloqueada y ofrece reintentar o conmutar temporalmente a WASAPI Compartido para escuchar referencias.
- **Asistente de Calibración de Latencia (Loopback Test):**
  - Mide el retardo real ida y vuelta del hardware + búfer ASIO4ALL (especialmente importante al agregar dispositivos USB + placa integrada, que pueden variar en *latency offset*) y guarda la **compensación automática de grabación** en samples.

---

## 3. Pipeline de IA Seguro y Acelerado en AMD RX 6600 (Sin PyTorch)

### 3.1 Arquitectura de Seguridad (Hugging Face + RX 6600)
- **Descarga segura de artefactos:**
  - Manifiesto interno (`models.lock.json`) con URL de repositorio Hugging Face, **commit hash exacto** y **SHA-256** esperado de cada archivo.
  - Descarga en carpeta local versionada (`%LOCALAPPDATA%\CoverStudio\models\`) verificando el SHA-256 antes de cargar cualquier archivo.
  - **Prohibición estricta** de formatos ejecutables/Pickle (`.pt`, `.pth`, `.ckpt`, `.pkl`) y de ejecución de código remoto (`trust_remote_code`). Solo se admiten **`.onnx`**, **`.gguf`/`.bin` (GGML)** y **`.safetensors`**.
- **Blindaje contra *Prompt Injection*:**
  - El pipeline es **100% determinista/acústico** (sin LLMs).
  - Toda salida de texto (transcripción Whisper), archivo de letra importado (`.txt`/`.lrc`) y tag ID3/metadato del archivo de audio se valida como UTF-8 plano, se sanitiza y se renderiza como datos inertes en React/Canvas (nunca se interpola en shells, comandos ni prompts).

### 3.2 Etapas del Análisis Offline (con Caché por Hash del Audio)
Todo análisis pesado corre en segundo plano en el *sidecar* (`whisper.cpp` Vulkan + Python embebido con `onnxruntime-directml`, `numpy`, `scipy`, `soundfile`, `ffmpeg`):

1. **Etapa 1 — Separación de Stems (`onnxruntime-directml` en RX 6600):**
   - Modelos ONNX de **`Demucs v4 (htdemucs_ft.onnx)`** o **`BS-RoFormer / MDX-Net (.onnx)`** vía `audio-separator` / `demucs-onnx` con `providers=["DmlExecutionProvider", "CPUExecutionProvider"]`.
   - Genera 4 pistas cacheadas en WAV: `Vocals`, `Drums`, `Bass`, `Other` (guitarras/teclados/armonía).
2. **Etapa 2 — Extracción y Alineación de Letra (Modo Híbrido sin PyTorch):**
   - **Transcripción automática:** **`whisper.cpp` compilado con Vulkan (`ggml-vulkan`)** sobre el stem `Vocals` limpio, usando pesos GGML (ej. `ggml-large-v3-turbo-q5_0.bin` o `medium`) y **DTW (`--dtw`)** para obtener timestamps por palabra.
   - **Modo Letra Pegada (*Forced Alignment*):** el usuario puede pegar la letra oficial (o importar `.txt`/`.lrc`) y un alineador basado en **`wav2vec2` en formato ONNX (`DmlExecutionProvider`) + decodificación CTC / Viterbi en NumPy** ajusta el tiempo exacto de cada palabra al audio vocal cantado.
3. **Etapa 3 — Notas, Melodía, Acordes y Tempo (`onnxruntime-directml` + DSP NumPy):**
   - **Melodía Vocal / Monofónica (`Vocals` stem):** **`RMVPE.onnx` / `FCPE.onnx`** en DirectML -> curva continua de $f_0$ (cada 10 ms) + cuantización a notas MIDI limpias.
   - **Notas Polifónicas (`Bass` y `Other` stems):** **`Basic Pitch` (`model.onnx`)** en DirectML -> notas MIDI para guitarra/bajo con filtro por umbral de confianza y limpieza de notas fantasma.
   - **BPM, Beat Grid y Acordes:** análisis DSP sobre stems `Drums`, `Bass` y `Other` (onset envelope + CQT chromagram + HMM Viterbi en NumPy/SciPy) para obtener compases, tonalidad global y progresión de acordes sincronizada.

---

## 4. Vista Sincronizada en Tiempo Real (Voz y Guitarra)

Renderizada en **HTML5 Canvas / WebGL a 60 FPS** para lectura cómoda mientras cantas o tocas la guitarra:

```text
+---------------------------------------------------------------------------------------+
| [Play|Rec|Loop A-B|Pre-roll] [BPM:120 4/4] [Tone:-2 st|Capo:2] [Speed:0.85x]          |
| [4SIO/ASIO4ALL v2 • 48kHz • 128smp • 5.3ms | Xruns:0] [Panel 4SIO] [Calibrar]         |
+---------------------------------------------------------------------------------------+
| TELEPROMPTER (Palabra x Palabra)   | ACORDES (Guitarra) & PIANO ROLL + PITCH EN VIVO  |
| ---------------------------------- | ------------------------------------------------ |
| (pasada) Y en la noche recuerdo    | Acorde: [ Am ] (x02210)  ->  Proximo: [ F ]      |
| [ACTIVA] todo lo que *NUNCA* di... | C5 |-------[======]                              |
| (prox.)  cuando empieza a soplar   | A4 |  [=======]      ~~~~(tu voz en vivo)       |
| [Entrada vocal en: 3.. 2.. 1..]    | E4 |                 +3 cents (Afinado)         |
+------------------------------------+--------------------------------------------------+
| TIMELINE MULTI-PISTA (DAW)                                                            |
| Secciones: | Intro        | Verso 1                | Coro 1                         | |
| [M][S] Voz Original  ~~~~~--~~~~~~~~~----~~~~~~~~~~~ (Vol: 15% Guia)                  |
| [M][S] Instrumental  ||||||||||||||||||||||||||||||| (Drums + Bass + Other)           |
| [R][M][S][Mon:OFF] Guitarra T1  ----|||||||||------- (In: Ch1 USB | Take Lane 1/2)    |
| [R][M][S][Mon:ON ] Mi Voz T1    ----~~~~~~~--------- (In: Ch2 Mic | Take Lane 1/3)    |
+---------------------------------------------------------------------------------------+
| RACK DSP PISTA ACTIVA + MEZCLADOR                                                     |
| [Afinador] [Gate] -> [EQ 4-Band] -> [Compresor] -> [De-Esser] -> [Reverb/Delay]       |
+---------------------------------------------------------------------------------------+
```

### Componentes Visuales Clave
1. **Teleprompter Sincronizado:**
   - Resaltado palabra por palabra ligado al playhead, con editor rápido inline (para corregir una palabra o arrastrar su borde temporal) y cuenta regresiva visual en pausas instrumentales.
   - Botón de **Modo Pantalla Completa / Atril** (aumenta el tamaño de letra y diagramas de acordes para grabar de pie con guitarra).
2. **Carril de Acordes para Guitarra:**
   - Muestra acorde actual y acorde siguiente con **diagrama de trastes (voicing estándar)**.
   - **Cálculo automático de Capo (Cejilla):** si transpones la canción o buscas acordes más cómodos (ej. pasar de `F#m - D - A - E` a `Em - C - G - D` con `Capo Traste 2`), la vista actualiza los diagramas automáticamente.
3. **Piano Roll + Monitor de Afinación en Vivo:**
   - Muestra las notas extraídas de la canción (voz y/o guitarra/bajo) editables manualmente (mover nota, borrar falsos positivos, cambiar duración).
   - **Live Pitch Overlay:** detector de frecuencia fundamental en Rust (<10 ms) ejecutándose sobre la pista armada (voz o guitarra) para dibujar en tiempo real la línea de tu afinación encima de las notas objetivo, indicando desviación en *cents*.

---

## 5. Funcionalidades de Editor / DAW para Covers

### 5.1 Grabación Multi-Pista y Monitoreo
- **Overdubbing + Grabación Simultánea (2 pistas):**
  - Puedes grabar primero Guitarra y luego Voz sobre *Take Lanes* (*comping*), o armar **Voz + Guitarra a la vez** en pistas distintas asignando diferentes canales de entrada de `ASIO4ALL`.
- **Toggle de Monitoreo por Pista (`Mon: ON / OFF`):**
  - `OFF` por defecto al grabar guitarra acústica o cantar con audífonos abiertos (evita eco/doble escucha).
  - `ON` para monitorear con baja latencia a través de la cadena DSP (reverb/EQ o guitarra por línea).
- **Loop A-B, Cycle Recording y Punch-In/Out:** pre-roll de 1 o 2 compases con metrónomo vinculado al *Beat Grid* detectado.

### 5.2 Edición No Destructiva y Práctica
- **Edición de clips:** `Split`, `Trim`, `Move` (con *Snap to Grid* conmutable), duplicar, **Fades / Crossfades** visuales para unir tomas (*comping*), `Clip Gain`, normalización y `Undo / Redo` multinivel.
- **Práctica adaptativa en tiempo real:**
  - **Transpose (`-12` a `+12` semitonos)** y **Time-Stretch (`0.5x` a `1.5x`)** vía `signalsmith-stretch` sobre las pistas de referencia, sincronizados con el carril de acordes y Piano Roll.

### 5.3 Mezcla, DSP y Proyectos
- **Cadena DSP integrada en Rust (tiempo real):**
  - **Afinador cromático** siempre disponible en la barra lateral/superior.
  - **Noise Gate**, **EQ Paramétrico de 4 bandas (+ HPF/LPF)**, **Compresor**, **De-Esser**, envíos auxiliares de **Reverb y Delay**, y **Limitador Master**.
  - Presets rápidos orientados a covers (*"Voz Pop/Balada"*, *"Voz Acústica Cálida"*, *"Guitarra Acústica"*, *"Guitarra Limpia DI"*).
- **Plugins externos:** soporte **VST3 / CLAP** planificado para Fase 4 (para usar simuladores de ampli tipo Neural/NAM o efectos externos).
- **Proyecto (`.coverproj`) y Exportación MVP:**
  - Carpeta de proyecto con `project.json`, tomas WAV en `audio/`, `stems/` cacheados y `analysis/` (`lyrics.json`, `notes.mid`, `f0.bin`, `chords.json`, `beats.json`).
  - Exportación MVP: **Mixdown estéreo** (`WAV 24-bit`, `FLAC`, `MP3` con opción de target `-14 LUFS`), **stems individuales**, **`.lrc` extendido** y **`.mid`**.

---

## 6. Arquitectura Técnica y Compilación Cruzada (Linux Dev -> Windows `.exe`)

```mermaid
flowchart LR
    UI["UI Desktop: Tauri v2 + React/TS + Canvas 60fps"]
    RUST["Core Audio y DSP: Rust (CPAL ASIO4ALL/WASAPI + PipeWire dev + RingBuf + Signalsmith)"]
    AI_W["Sidecar Whisper: whisper.cpp Vulkan (GGML + DTW)"]
    AI_P["Sidecar ONNX: Python Embebido sin PyTorch (onnxruntime-directml + NumPy/SciPy)"]
    HF["Hugging Face Hub (Solo ONNX/GGML/Safetensors + SHA-256)"]

    UI <-->|"IPC Tauri + WebSocket binario (Peaks, Pitch Live, Playhead)"| RUST
    RUST <-->|"Hilo Real-Time Lock-Free"| HW["ASIO4ALL (4SIO) / RX 6600 Windows"]
    RUST <-->|"JSON-RPC + Cache WAV/JSON/MIDI"| AI_W
    RUST <-->|"JSON-RPC + Cache WAV/JSON/MIDI"| AI_P
    HF -.->|"Descarga verificada SHA-256"| AI_W
    HF -.->|"Descarga verificada SHA-256"| AI_P
```

### Detalle Clave de Compilación con Steinberg ASIO SDK
- El código fuente del repositorio **no incluye** archivos del SDK propietario de Steinberg.
- En el `Cargo.toml` del motor de audio:
  - Feature por defecto (`desktop-dev`): compila con backend estándar (`PipeWire/ALSA` en Linux, `WASAPI` en Windows) para desarrollo y pruebas rápidas.
  - Feature `windows-asio` (`cpal/asio`): requiere la variable de entorno `CPAL_ASIO_DIR` apuntando al Steinberg ASIO SDK local en la máquina Windows o runner de compilación privado para generar el `.exe` con soporte nativo **ASIO4ALL**.

---

## 7. Roadmap de Implementación por Fases

### Fase 0 — Esqueleto Multiplataforma y Detección `4SIO` / ASIO4ALL (Semanas 1-2)
- [ ] Inicializar workspace del proyecto (`src-tauri/` Rust, `src/` React+TS, `ai-worker/` Python + binarios `whisper.cpp`).
- [ ] Implementar `AudioDriverProbe`:
  - Módulo Windows (`windows` crate + `cpal` feature `asio`): lectura del Registro `HKLM\SOFTWARE\ASIO\*`, priorización de `ASIO4ALL`/`4SIO`, listado de canales agregados, apertura de `ASIOControlPanel()`, detección de error por exclusividad WDM y fallback a WASAPI.
  - Módulo Linux dev (`cpal` PipeWire/ALSA): abstracción común `AudioBackend` para ejecutar y probar el editor aquí.
- [ ] Implementar barra de estado `4SIO / ASIO4ALL`, selector de canales IN/OUT por pista y **Calibración de Latencia Loopback**.
- **Criterio de éxito:** En Windows detecta ASIO4ALL, lista sus dispositivos agregados, muestra la latencia real en ms y reproduce/captura audio estable a 128 samples; en Linux compila y reproduce con la misma UI.

### Fase 1 — Editor Multi-Pista, Grabación Dual y Edición No Destructiva (Semanas 3-5)
- [ ] Decodificación de audio (`symphonia` / `ffmpeg`) y caché de *waveform mipmaps*.
- [ ] Timeline Canvas a 60 FPS (zoom, scroll, rejilla, transporte, Loop A-B, Pre-roll, Metrónomo).
- [ ] Grabación multi-pista lock-free (`ringbuf` -> escritor en disco): soporta **armado simultáneo de 2 pistas** (Voz + Guitarra) y **Take Lanes**.
- [ ] Toggle de monitoreo `On/Off` por pista y compensación automática del offset calibrado.
- [ ] Edición no destructiva (`Split`, `Trim`, `Move`, `Fades`, `Crossfades`, `Clip Gain`, `Mute/Solo/Pan`, `Undo/Redo`).
- **Criterio de éxito:** Puedes grabar guitarra y voz (simultáneamente o por capas), elegir tomas en Take Lanes, hacer crossfades y reproducir sin glitches.

### Fase 2 — Sidecar Seguro IA (RX 6600 DirectML + Vulkan) + Teleprompter (Semanas 6-8)
- [ ] Implementar gestor de descarga segura desde Hugging Face (`models.lock.json` con commit pineado + SHA-256, rechazo estricto de `.pt`/`.pth`/Pickle).
- [ ] Empaquetar *sidecar* Python embebido ligero (`onnxruntime-directml`, `numpy`, `scipy`, `soundfile`) + binario `whisper.cpp` Vulkan.
- [ ] Integrar **Separación de Stems** (`Demucs` / `BS-RoFormer` ONNX en RX 6600) creando subpistas mezclables.
- [ ] Integrar **Letra Híbrida**: `whisper.cpp` (Vulkan + DTW) + modo **"Pegar letra y alinear"** con `wav2vec2` ONNX CTC/Viterbi.
- [ ] Construir **Vista Teleprompter palabra por palabra** + editor rápido de corrección inline + Modo Atril/Pantalla Completa.
- **Criterio de éxito:** Importas una canción, la RX 6600 separa los stems y genera la letra sincronizada sin depender de PyTorch ni arriesgar código arbitrario.

### Fase 3 — Notas, Acordes de Guitarra y Monitor de Afinación en Vivo (Semanas 9-11)
- [ ] Integrar **RMVPE / FCPE ONNX** (melodía vocal $f_0$ + MIDI) y **Basic Pitch ONNX** (notas de bajo/guitarra) sobre DirectML.
- [ ] Integrar detección DSP de **BPM / Beat Grid**, tonalidad y **progresión de acordes**.
- [ ] Construir **Carril de Acordes con diagramas de guitarra + cálculo de Capo** y **Piano Roll interactivo** (edición/limpieza de notas).
- [ ] Implementar detector de pitch de baja latencia en Rust (<10 ms) para **Afinador Cromático** y **Live Pitch Overlay** en voz/guitarra.
- **Criterio de éxito:** Mientras cantas o tocas la guitarra ves la letra, el acorde con diagrama/capo, las notas guía y tu afinación en tiempo real.

### Fase 4 — Práctica Adaptativa, DSP Vocal/Guitarra, VST3 y Exportación MVP (Semanas 12-14)
- [ ] Integrar **Transpose** y **Time-Stretch** en tiempo real (`signalsmith-stretch`) acoplados al carril de acordes y Piano Roll.
- [ ] Integrar **Cadena DSP** en Rust (`Gate`, `EQ 4-band`, `Compresor`, `De-Esser`, `Reverb/Delay`, `Limitador`) + presets de Voz y Guitarra.
- [ ] Integrar **Punch-In / Punch-Out** automático y soporte inicial de host **VST3 / CLAP** (para simuladores de amplificador externos).
- [ ] Implementar proyecto `.coverproj` y exportador MVP (`WAV 24-bit`, `FLAC`, `MP3` LUFS, stems, `.lrc`, `.mid`).
- **Criterio de éxito:** Flujo completo de cover terminado y exportado en audio de calidad listo para publicar.

### Fase 5 — Expansión Post-MVP
- [ ] Exportador de video karaoke (MP4 vertical/horizontal vía `ffmpeg` con letra animada para TikTok/Reels/YouTube).
- [ ] Estimación de tablatura de guitarra editable a partir de líneas melódicas (`MusicXML` / tab view).
- [ ] Corrección ligera de afinación offline por bloques sobre tomas vocales grabadas.
