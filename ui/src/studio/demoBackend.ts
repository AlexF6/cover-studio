import { renderPracticeChannels } from "../lib/dspStretch.js";
import { computePeaks, encodeWav } from "../lib/wavEncode.js";
import type { AudioProbeResponse, LoopbackCalibrationDto } from "../types/audio.js";
import type { AiHealthPayload, DeepAnalysis, PracticeMix, ProbeMode, TrackAnalysis } from "./state.js";

/**
 * Backend estático 100 % cliente para la rama `demo` (GitHub Pages / Vercel).
 * Carga la canción de ejemplo (`public/demo/expo.mp3` + análisis generado con `core-audio`)
 * y permite subir canciones propias, cambiar velocidad/tono en cliente (WSOLA), afinar, grabar
 * tomas y exportar WAV 24-bit sin necesidad de servidor Python.
 */

export const DEMO_TRACK_HASH = "demo-expo";
export const DEMO_TRACK_NAME = "expo.mp3";

interface CachedTrack {
  bytes: ArrayBuffer;
  decoded: AudioBuffer | null;
  analysis: TrackAnalysis;
  deep: DeepAnalysis | null;
  stems?: Partial<Record<PracticeMix, ArrayBuffer>>;
}

const tracks = new Map<string, CachedTrack>();
let decodeCtx: AudioContext | null = null;

function assetUrl(relPath: string): string {
  // Compatible con raíz `/` (Vercel) y subruta `/cover-studio/` (GitHub Pages)
  return new URL(relPath, window.location.href).toString();
}

function getDecodeCtx(): AudioContext {
  if (!decodeCtx) decodeCtx = new AudioContext();
  return decodeCtx;
}

async function decodeBuffer(bytes: ArrayBuffer): Promise<AudioBuffer> {
  return getDecodeCtx().decodeAudioData(bytes.slice(0));
}

function extractChannels(buf: AudioBuffer): Float32Array[] {
  const chs: Float32Array[] = [];
  const count = Math.min(2, Math.max(1, buf.numberOfChannels));
  for (let i = 0; i < count; i += 1) chs.push(buf.getChannelData(i));
  return chs;
}

/** Carga la canción de ejemplo preanalizada desde `public/demo/`. */
export async function loadDemoBundle(): Promise<{
  file: File;
  bytes: ArrayBuffer;
  trackHash: string;
  analysis: TrackAnalysis;
  deep: DeepAnalysis | null;
}> {
  const [audioResp, analysisResp, deepResp] = await Promise.all([
    fetch(assetUrl("demo/expo.mp3")),
    fetch(assetUrl("demo/analysis.json")),
    fetch(assetUrl("demo/deep.json")).catch(() => null),
  ]);
  if (!audioResp.ok) throw new Error(`No se encontró demo/expo.mp3 (HTTP ${audioResp.status})`);
  if (!analysisResp.ok) throw new Error(`No se encontró demo/analysis.json (HTTP ${analysisResp.status})`);

  const bytes = await audioResp.arrayBuffer();
  const analysis = (await analysisResp.json()) as TrackAnalysis;
  let deep: DeepAnalysis | null = null;
  if (deepResp && deepResp.ok) {
    try {
      deep = (await deepResp.json()) as DeepAnalysis;
    } catch {
      deep = null;
    }
  }

  tracks.set(DEMO_TRACK_HASH, { bytes, decoded: null, analysis, deep });
  const file = new File([bytes], DEMO_TRACK_NAME, { type: "audio/mpeg" });
  return { file, bytes, trackHash: DEMO_TRACK_HASH, analysis, deep };
}

/** Analiza en cliente cualquier canción que el visitante suba en la demo web. */
export async function demoAnalyzeUpload(
  file: File,
  bytes: ArrayBuffer
): Promise<{ trackHash: string; analysis: TrackAnalysis }> {
  const decoded = await decodeBuffer(bytes);
  const mono = new Float32Array(decoded.length);
  const nCh = decoded.numberOfChannels;
  for (let ch = 0; ch < nCh; ch += 1) {
    const data = decoded.getChannelData(ch);
    for (let i = 0; i < data.length; i += 1) mono[i] += data[i] / nCh;
  }
  const analysis: TrackAnalysis = {
    durationSec: Math.round(decoded.duration * 1000) / 1000,
    sampleRateHz: decoded.sampleRate,
    bpm: 120,
    detectedKey: "",
    waveformPeaks: computePeaks(mono, 320),
    chords: [],
    notes: [],
  };
  const trackHash = `local-${Date.now()}`;
  tracks.set(trackHash, { bytes: bytes.slice(0), decoded, analysis, deep: null });
  return { trackHash, analysis };
}

export function demoGetDeepStatus(trackHash: string): { status: "done" | "idle"; stage: string; progress: number; result?: DeepAnalysis } {
  const entry = tracks.get(trackHash);
  if (entry?.deep) {
    return { status: "done", stage: "done", progress: 1, result: entry.deep };
  }
  return { status: "idle", stage: "done", progress: 1 };
}

async function resolveStemBytes(entry: CachedTrack, mix: PracticeMix): Promise<ArrayBuffer> {
  if (mix === "original") return entry.bytes;
  if (entry.stems?.[mix]) return entry.stems[mix]!;
  const stemPath = mix === "guitar" ? entry.deep?.stems?.guitar : entry.deep?.stems?.noGuitar;
  if (!stemPath) return entry.bytes;
  const resp = await fetch(assetUrl(stemPath));
  if (!resp.ok) return entry.bytes;
  const buf = await resp.arrayBuffer();
  entry.stems = { ...entry.stems, [mix]: buf };
  return buf;
}

/** Renderiza tono y velocidad en el navegador (WSOLA) y devuelve WAV PCM 16-bit. */
export async function demoFetchPracticeAudio(
  trackHash: string,
  semitones: number,
  speed: number,
  mix: PracticeMix
): Promise<ArrayBuffer> {
  const entry = tracks.get(trackHash);
  if (!entry) throw new Error("No hay canción cargada en la demo.");
  const srcBytes = await resolveStemBytes(entry, mix);
  if (semitones === 0 && Math.abs(speed - 1) < 0.001) {
    return srcBytes.slice(0);
  }
  const buf = mix === "original" && entry.decoded ? entry.decoded : await decodeBuffer(srcBytes);
  if (mix === "original") entry.decoded = buf;
  const shifted = renderPracticeChannels(extractChannels(buf), buf.sampleRate, semitones, speed);
  return encodeWav(shifted, buf.sampleRate, 16);
}

export function demoMidiExportUrl(trackHash: string): string {
  return trackHash === DEMO_TRACK_HASH ? assetUrl("demo/expo.mid") : "#";
}

export function demoProbeDrivers(mode: ProbeMode): AudioProbeResponse {
  const hasConflict = mode === "sim-4sio-conflict";
  return {
    targetOs: "web-demo",
    detected4sioOrAsio4all: true,
    selectedDriverId: "asio:ASIO4ALL v2",
    cpalHosts: ["Asio (simulado en demo web)", "Wasapi (simulado en demo web)"],
    cpalDevices: ["ASIO4ALL v2", "Web Audio (navegador)"],
    drivers: [
      {
        id: "asio:ASIO4ALL v2",
        displayName: "ASIO4ALL v2 (4SIO · vista previa)",
        matched4sioAlias: true,
        kind: "asio4all",
        priority: 100,
        available: true,
        supportsControlPanel: false,
        supportedSampleRates: [44100, 48000],
        supportedBufferSizes: [64, 128, 256],
        activeSampleRate: 48000,
        activeBufferSize: 128,
        channels: [
          { index: 0, name: "Guitarra Hi-Z / Interfaz (Ch 1)", deviceGroup: "USB Audio CODEC", direction: "input", status: "active" },
          { index: 1, name: "Micrófono Condensador (Ch 2)", deviceGroup: "USB Audio CODEC", direction: "input", status: "active" },
          {
            index: 2,
            name: "Salida Monitores / Auriculares 1-2",
            deviceGroup: "Realtek HD Audio",
            direction: "output",
            status: hasConflict ? "blocked" : "active",
          },
        ],
        diagnostic: {
          hasConflict,
          blockedPins: hasConflict ? ["Salida Monitores / Auriculares 1-2"] : [],
          summary: hasConflict
            ? "Conflicto simulado: otra app mantiene el pin de salida ocupado en WDM."
            : "Demo web activa con Web Audio. En Windows (Tauri) el motor nativo usa ASIO / WASAPI RAW.",
          suggestedAction: hasConflict ? "Cierra pestañas con audio exclusivo o cambia a WASAPI." : "",
        },
        latency: {
          sampleRateHz: 48000,
          bufferSizeSamples: 128,
          inputLatencyMs: 2.67,
          outputLatencyMs: 5.33,
          roundTripMs: 8.0,
          calibratedOffsetSamples: 0,
        },
      },
    ],
  };
}

export function demoAiHealth(): AiHealthPayload {
  return {
    accelerators: {
      os: "web-demo",
      pytorch_installed: false,
      onnxruntime_available: false,
      onnxruntime_providers: ["WebAudio", "Rust core-audio (precalculado)"],
      directml_ready: false,
      preferred_ort_provider: "WebDemo (en Windows usa DmlExecutionProvider / RX 6600)",
      whisper_cpp_binary: null,
      ffmpeg_binary: null,
    },
    models: [
      { id: "core-audio-analyzer", stage: "tempo/acordes/notas", accelerator: "Rust (precalculado)", format: "native", locked_and_verified: true },
      { id: "htdemucs_6s", stage: "separación 6 stems", accelerator: "DirectML / CPU (app escritorio)", format: "onnx", locked_and_verified: true },
      { id: "basic-pitch", stage: "transcripción guitarra y voz", accelerator: "DirectML / CPU (app escritorio)", format: "onnx", locked_and_verified: true },
    ],
  };
}

export function demoLoopbackSelfTest(sampleRate: number): LoopbackCalibrationDto {
  const offsetSamples = 288;
  return {
    offsetSamples,
    offsetMs: Math.round((offsetSamples / sampleRate) * 1000 * 10) / 10,
    confidence: 0.99,
    valid: true,
    message: "Autoprueba simulada en demo web. Usa «Calibrar» en tarjeta 4 para medir tu latencia real.",
  };
}
