import type {
  AcceleratorStatus,
  AudioProbeResponse,
  LoopbackCalibrationDto,
  TrackArmInput,
} from "../types/audio.js";
import type { GuitarTuningId, TabNoteView } from "../lib/guitarTab.js";
import type { TransportSegment } from "../lib/takeAssembly.js";
import type { TunerReading } from "../lib/pitchDetect.js";

export interface ModelEntryView {
  id: string;
  stage: string;
  accelerator: string;
  format: string;
  locked_and_verified: boolean;
  optional?: boolean;
}

export interface AiHealthPayload {
  accelerators: AcceleratorStatus | null;
  models: ModelEntryView[];
}

export interface ChordSegment {
  startSec: number;
  endSec: number;
  chord: string;
  confidence: number;
}

export interface NoteEvent {
  startSec: number;
  endSec: number;
  midi: number;
  noteName: string;
  confidence: number;
}

export interface TrackAnalysis {
  durationSec: number;
  sampleRateHz: number;
  bpm: number;
  detectedKey: string;
  waveformPeaks: number[];
  chords: ChordSegment[];
  notes: NoteEvent[];
}

/** Resultado del análisis profundo del sidecar (stems + DSP + Basic Pitch). */
export interface DeepAnalysis {
  version: 2;
  bpm: number;
  beats: number[];
  downbeats: number[];
  beatsPerBar: number;
  key: string;
  tuningCents: number;
  chords: Array<{ startSec: number; endSec: number; chord: string }>;
  notes: Array<{ startSec: number; endSec: number; midi: number; confidence: number }>;
  /** Melodía vocal (una sola línea) transcrita del stem de voz; ausente en análisis antiguos. */
  vocalNotes?: Array<{ startSec: number; endSec: number; midi: number; confidence: number }>;
  stems: { guitar: string; noGuitar: string; vocals?: string } | null;
  missingModels?: string[];
  timings?: Record<string, number>;
}

export type DeepStatus = "idle" | "running" | "done" | "error";

export interface DeepState {
  status: DeepStatus;
  stage: string;
  progress: number;
  error?: string;
}

export interface RecordedTake {
  id: string;
  trackId: string;
  name: string;
  startSec: number;
  durationSec: number;
  /** Solo en el motor del navegador: el audio vive en memoria. En el nativo vive en disco. */
  buffer?: AudioBuffer;
  peakDb: number;
  peaks: number[];
  muted: boolean;
  starred: boolean;
  volume: number;
  exported: boolean;
}

export type ProbeMode = "native" | "sim-4sio" | "sim-4sio-conflict";
export type Screen = "experience" | "prepare" | "play" | "studio";
export type PracticeMix = "original" | "noguitar" | "guitar";
export type ToastKind = "info" | "ok" | "warn" | "error";
export type ModalKind = "diag" | "help" | null;
export type EngineKind = "web" | "native";
export type ChordStyle = "full" | "power" | "octave";

export interface InputDeviceView {
  deviceId: string;
  label: string;
}

export interface Toast {
  id: number;
  text: string;
  kind: ToastKind;
}

export const state = {
  screen: "experience" as Screen,
  engineKind: "web" as EngineKind,
  probeMode: "native" as ProbeMode,
  probe: null as AudioProbeResponse | null,
  ai: { accelerators: null, models: [] } as AiHealthPayload,
  calibration: null as LoopbackCalibrationDto | null,
  modal: null as ModalKind,
  toast: null as Toast | null,

  // Canción
  analyzing: false,
  analyzingModal: false,
  analyzeStage: "",
  analyzeProgress: 0,
  clipInfo: null as { wasClipped: boolean; clipSec: number; originalSec: number } | null,
  trackHash: "",
  trackName: "",
  analysis: null as TrackAnalysis | null,
  deep: { status: "idle", stage: "", progress: 0 } as DeepState,
  deepResult: null as DeepAnalysis | null,
  computedTab: [] as TabNoteView[],
  transpose: 0,
  speed: 1.0,
  practiceMix: "original" as PracticeMix,
  renderingPractice: false,
  /** Duración de la canción a 1x; el motor puede tener cargada otra versión (tono/velocidad). */
  songLoaded: false,
  backingVolume: 0.8,
  karaokeReduce: false,

  // Guitarra
  tuning: "standard" as GuitarTuningId,
  capoMode: "auto" as "auto" | number,
  chordStyle: "full" as ChordStyle,
  a4Hz: 440,
  showTab: false,
  /** Qué línea se muestra en la tablatura: la guitarra original o la melodía de la voz. */
  tabSource: "guitar" as "guitar" | "voice",
  tunedStrings: [false, false, false, false, false, false] as boolean[],

  // Transporte
  playing: false,
  playTimeSec: 0,
  segments: [] as TransportSegment[],
  countInUntilCtx: 0,
  loopEnabled: false,
  loopStartSec: 0,
  loopEndSec: 8,
  metronomeEnabled: false,
  metronomeVolume: 0.6,
  /** BPM corregido a mano (el detector a veces da el doble / la mitad o se desvía). */
  bpmOverride: null as number | null,
  beatOffsetSec: 0,
  countInBars: 1,
  prerollSec: 2,

  // Entrada
  /** Backend del motor nativo ("" = el del sistema; "ASIO" si se compiló con soporte). */
  nativeHost: "",
  nativeHosts: [] as string[],
  /** Lo que el motor nativo abrió de verdad (para mostrarlo en pantalla). */
  engineHostName: "",
  engineInputName: "",
  engineOutputName: "",
  inputDevices: [] as InputDeviceView[],
  /** Salidas del motor nativo (con ASIO la salida es el mismo driver que la entrada). */
  outputDevices: [] as InputDeviceView[],
  outputDeviceId: "",
  inputDeviceId: "",
  inputOpen: false,
  inputOpening: false,
  inputChannels: 1,
  inputSampleRate: 48000,
  inputGainDb: 0,
  inputLatencyMs: 0,
  /** `false` (por defecto) = sonido limpio (WASAPI RAW / sin efectos WebRTC). `true` = permite efectos del sistema/navegador. */
  inputEffectsEnabled: false,
  fxNoiseSuppression: true,
  fxEchoCancellation: true,
  fxAutoGainControl: true,
  fxVoiceIsolation: false,
  monitorVolume: 0.8,
  latencyManualMs: 0,
  latencyCalibrated: false,
  levels: [0, 0] as [number, number],
  clipUntil: [0, 0] as [number, number],
  tuner: null as TunerReading | null,
  livePitchMidi: null as number | null,

  // Grabación
  recording: false,
  punchInSec: 0,
  recordVoice: false,
  takes: [] as RecordedTake[],
  soloTakeId: null as string | null,
  selectedTakeId: null as string | null,
  tracks: [
    {
      trackId: "guitar-main",
      trackName: "Guitarra",
      role: "guitar",
      armed: true,
      inputChannelIndex: 0,
      monitoring: "off",
      activeTakeLane: 1,
    },
    {
      trackId: "voice-main",
      trackName: "Voz",
      role: "voice",
      armed: true,
      inputChannelIndex: 1,
      monitoring: "off",
      activeTakeLane: 1,
    },
  ] as TrackArmInput[],
};

export type StudioState = typeof state;

/** Pistas que graban: la guitarra siempre, la voz solo si se activa. */
export function effectiveTracks(): TrackArmInput[] {
  return state.tracks.filter((t) => t.role === "guitar" || state.recordVoice);
}

export function guitarTrack(): TrackArmInput {
  return state.tracks.find((t) => t.role === "guitar")!;
}

export function songDurationSec(): number {
  return state.analysis?.durationSec ?? 0;
}

/** Longitud visible del timeline: la canción, o un lienzo libre si se graba sin pista. */
export function timelineLengthSec(): number {
  const song = songDurationSec();
  if (song > 0) return song;
  const takesEnd = state.takes.reduce((m, t) => Math.max(m, t.startSec + t.durationSec), 0);
  return Math.max(60, takesEnd + 10, state.playTimeSec + 10);
}

export function bpm(): number {
  return state.bpmOverride ?? state.deepResult?.bpm ?? state.analysis?.bpm ?? 120;
}

// ——— Suscripción para React (useSyncExternalStore) ———
let version = 0;
const listeners = new Set<() => void>();

export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getVersion(): number {
  return version;
}

let toastSeq = 0;
let toastTimer: ReturnType<typeof setTimeout> | null = null;

export const ui = {
  /** Notifica a React que el estado cambió (agrupado por microtarea). */
  render: (): void => {
    version += 1;
    listeners.forEach((fn) => fn());
  },
  toast: (text: string, kind: ToastKind = "info"): void => {
    state.toast = { id: ++toastSeq, text, kind };
    if (toastTimer) clearTimeout(toastTimer);
    if (kind !== "error") {
      const id = state.toast.id;
      toastTimer = setTimeout(() => {
        if (state.toast?.id === id) {
          state.toast = null;
          ui.render();
        }
      }, kind === "warn" ? 9000 : 5000);
    }
    ui.render();
  },
};

/** Aplica cambios al estado y re-renderiza. */
export function update(fn: (s: StudioState) => void): void {
  fn(state);
  ui.render();
}

// ——— Preferencias persistentes ———
const PREFS_KEY = "cover-studio-prefs-v2";
const PERSISTED = [
  "engineKind",
  "nativeHost",
  "tuning",
  "capoMode",
  "chordStyle",
  "a4Hz",
  "showTab",
  "metronomeVolume",
  "countInBars",
  "prerollSec",
  "inputDeviceId",
  "outputDeviceId",
  "inputGainDb",
  "inputEffectsEnabled",
  "fxNoiseSuppression",
  "fxEchoCancellation",
  "fxAutoGainControl",
  "fxVoiceIsolation",
  "monitorVolume",
  "latencyManualMs",
  "latencyCalibrated",
  "backingVolume",
  "recordVoice",
] as const;

export function loadPrefs(): void {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw) as Record<string, unknown>;
    const target = state as unknown as Record<string, unknown>;
    for (const key of PERSISTED) {
      if (!(key in saved)) continue;
      if (key === "capoMode") {
        if (saved[key] === "auto" || typeof saved[key] === "number") target[key] = saved[key];
      } else if (key === "chordStyle") {
        if (saved[key] === "full" || saved[key] === "power" || saved[key] === "octave") target[key] = saved[key];
      } else if (typeof saved[key] === typeof target[key]) {
        target[key] = saved[key];
      }
    }
    if (Array.isArray(saved.tracks)) {
      for (const t of saved.tracks as Array<Partial<TrackArmInput>>) {
        const track = state.tracks.find((x) => x.trackId === t.trackId);
        if (!track) continue;
        if (typeof t.inputChannelIndex === "number") track.inputChannelIndex = t.inputChannelIndex;
        if (t.monitoring === "off" || t.monitoring === "software") track.monitoring = t.monitoring;
        if (typeof t.armed === "boolean") track.armed = t.armed;
      }
    }
  } catch {
    // Preferencias corruptas o almacenamiento bloqueado: valores por defecto
  }
}

export function savePrefs(): void {
  try {
    const source = state as unknown as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of PERSISTED) out[key] = source[key];
    out.tracks = state.tracks.map(({ trackId, inputChannelIndex, monitoring, armed }) => ({
      trackId,
      inputChannelIndex,
      monitoring,
      armed,
    }));
    localStorage.setItem(PREFS_KEY, JSON.stringify(out));
  } catch {
    // Almacenamiento no disponible: las preferencias solo duran la sesión
  }
}

// ——— Utilidades ———
export function fmtTime(sec: number, withTenths = false): string {
  const safe = Math.max(0, sec);
  const m = Math.floor(safe / 60);
  const s = Math.floor(safe % 60);
  const base = `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return withTenths ? `${base}.${Math.floor((safe % 1) * 10)}` : base;
}

export function baseName(): string {
  return (state.trackName || "cover").replace(/\.[^.]+$/, "").replace(/[^\p{L}\p{N} _-]+/gu, "_");
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
