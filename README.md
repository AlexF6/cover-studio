# Cover Studio

Estudio para grabar covers de **guitarra** (con voz opcional) en **Windows**, con motor nativo **WASAPI / ASIO (ASIO4ALL `4SIO`)** y análisis acelerado en **AMD RX 6600** (DirectML, sin PyTorch). Especificación completa en [PLAN.md](./PLAN.md).

La app tiene tres modos:

- **Preparar**: canción (tempo, tonalidad, capo, mezcla «Original / Sin guitarra / Solo guitarra»), interfaz y nivel, afinador por cuerdas y calibración de latencia.
- **Tocar**: modo atril legible a 1–2 m: acorde actual y siguiente con diagrama, carril de acordes, cuenta previa, transporte grande.
- **Estudio**: timeline con carriles de tomas, loop por arrastre, elegir la mejor pasada y exportar (mezcla, stem de guitarra o tomas).

## Estructura

- `ui/`: React + TypeScript (Vite). Una sola UI para navegador y Tauri.
  - `src/screens/`: `Prepare`, `Play`, `Studio`. `src/components/common.tsx`: piezas compartidas.
  - `src/studio/`: estado (`state.ts`), lógica (`actions.ts`), dibujo (`draw.ts`), bucle por frame (`hooks.ts`), cliente del backend (`api.ts`) y motores con la interfaz común `StudioEngine`:
    - `webEngine.ts`: Web Audio + AudioWorklet (navegador o WebView).
    - `nativeEngine.ts`: motor Rust vía comandos de Tauri.
  - `src/lib/`: lógica pura y testeada (afinador YIN, rejilla, ensamblado de tomas, WAV, acordes/capo/cejillas, tablatura).
- `core-audio/`: Rust. Sondeo de drivers ASIO/WASAPI y `engine/`:
  - `mixer.rs` (tiempo real: loop exacto al sample, cuenta previa, metrónomo, tomas, monitoreo), `assemble.rs`, `calibration.rs`, `pitch.rs`, `wavio.rs`: puros y testeados.
  - `native.rs` (feature `native-engine`): streams cpal, colas lock-free `rtrb`, hilo anfitrión.
- `src-tauri/`: host Tauri v2. Comandos del motor (`engine_cmds.rs`) y arranque del backend de análisis en un puerto local.
- `ai-worker/`: sidecar Python **sin PyTorch**.
  - `analysis.py`: separación **htdemucs_6s** (ONNX) → stems guitarra / sin guitarra; **Basic Pitch** (ONNX) sobre la guitarra separada.
  - `music_dsp.py`: tempo + pulsos (DP de Ellis), compás, cromagrama con afinación estimada, acordes con HMM/Viterbi (incluye power chords y séptimas) y tonalidad.
  - También transcribe la **melodía de la voz** (Basic Pitch sobre el stem de voz, una sola línea): se ve en Tocar como tablatura de guitarra («Melodía de la voz») y se exporta a MIDI.
  - `fetch_models.py`: descarga los modelos desde URLs fijadas por commit y verifica SHA-256 (`models.lock.json`).
- `scripts/dev_preview_server.py`: backend HTTP de análisis (sirve también el build de la UI).

## Puesta en marcha en WSL (desarrollo, audio por el navegador de Windows)

```bash
# Una vez
python3 -m venv ai-worker/.venv && ai-worker/.venv/bin/pip install -r ai-worker/requirements.txt
ai-worker/.venv/bin/python ai-worker/fetch_models.py      # htdemucs_6s (258 MB) + Basic Pitch
cargo build -p core-audio --bin probe_cli
(cd ui && npm install)

# Cada vez
(cd ui && npm run build)
COVER_PROBE_CLI=$PWD/target/debug/probe_cli python3 scripts/dev_preview_server.py
# Abre http://127.0.0.1:4173 en Chrome/Edge de Windows
```

Para iterar en la UI con recarga en caliente: `cd ui && npm run dev` (puerto 1420, con el servidor de arriba en 4173).

Requisitos: `ffmpeg` en el PATH (con `rubberband` si está disponible, para cambiar tempo y tono con más calidad). La separación de pistas necesita unos **6 GB de RAM en CPU** (unos 2 min por canción en WSL); con DirectML en Windows va a la VRAM de la RX 6600.

## App de escritorio en Windows (motor nativo)

1. Instala Rust (`stable-x86_64-pc-windows-msvc`), Node 22+, Python 3.11+, ffmpeg y WebView2.
2. En el repo (PowerShell):
   ```powershell
   python -m venv ai-worker\.venv; ai-worker\.venv\Scripts\pip install -r ai-worker\requirements.txt
   ai-worker\.venv\Scripts\python ai-worker\fetch_models.py
   cargo build -p core-audio --bin probe_cli
   cargo install tauri-cli --version "^2"
   cd ui; npm install; cd ..\src-tauri
   cargo tauri dev                       # WASAPI
   cargo tauri dev --features windows-asio   # ASIO (requiere CPAL_ASIO_DIR con el Steinberg ASIO SDK)
   ```
3. En **Preparar → Interfaz** elige el motor «Nativo (ASIO / WASAPI)», el driver y el dispositivo.

La app arranca el backend de análisis automáticamente con el Python del venv. Las exportaciones se guardan en `Descargas\Cover Studio`.

## Pruebas

```bash
cargo test -p core-audio                                    # Rust: motor, mezclador, tomas, calibración, YIN
ai-worker/.venv/bin/python -m unittest discover -s ai-worker/tests   # Sidecar: seguridad, DSP, acordes, decodificador de notas
cd ui && npx tsc -p tsconfig.core.json && node --test tests/core.test.mjs   # Lógica pura de la UI
cd ui && npx tsc --noEmit -p .                              # Typecheck de la UI completa
cargo check -p cover-studio --target x86_64-pc-windows-msvc # Compila la app Windows desde Linux (necesita llvm-rc)
```

## Atajos

`Espacio` reproducir · `R` grabar · `L` loop · `A`/`B` puntos del loop · `←`/`→` ±5 s (Mayús: un compás) · `K` metrónomo · `T` entrada · `1`/`2`/`3` Preparar/Tocar/Estudio · `?` ayuda.
