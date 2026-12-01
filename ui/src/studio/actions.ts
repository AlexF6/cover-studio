import { suggestCapoPosition, toOctaveChord, toPowerChord, transposeChord } from "../lib/chordCapo.js";
import { beatLengthSec, offsetForDownbeatAt } from "../lib/beatGrid.js";
import { midiToName, remapNotesToGuitarTab } from "../lib/guitarTab.js";
import { pickActiveDriver } from "../lib/driverStatus.js";
import * as api from "./api.js";
import { loadDemoBundle } from "./demoBackend.js";
import { engine } from "./engine.js";
import { autoCapo, currentCapo } from "./draw.js";
import {
  baseName,
  bpm,
  guitarTrack,
  savePrefs,
  state,
  timelineLengthSec,
  ui,
  update,
  type ChordStyle,
  type DeepAnalysis,
  type PracticeMix,
  type Screen,
} from "./state.js";

// ——— Diagnóstico ———

export async function loadProbe(): Promise<void> {
  try {
    state.probe = await api.probeDrivers(state.probeMode);
  } catch (err) {
    ui.toast(`Error sondeando core-audio: ${String(err)}`, "error");
  }
  ui.render();
}

export async function loadAiStatus(): Promise<void> {
  try {
    state.ai = await api.aiHealth();
  } catch (err) {
    ui.toast(`Error consultando el sidecar IA: ${String(err)}`, "error");
  }
  ui.render();
}

export async function runRustLoopbackSelfTest(): Promise<void> {
  const active = state.probe ? pickActiveDriver(state.probe) : null;
  try {
    state.calibration = await api.rustLoopbackSelfTest(active?.activeSampleRate ?? 48000);
  } catch (err) {
    ui.toast(`Error en la prueba de loopback: ${String(err)}`, "error");
  }
  ui.render();
}

// ——— Canción ———

export function recomputeGuitarTab(): void {
  const deepNotes = state.tabSource === "voice" ? state.deepResult?.vocalNotes : state.deepResult?.notes;
  const notes = deepNotes
    ? deepNotes.map((n) => ({ ...n, noteName: midiToName(n.midi) }))
    : (state.analysis?.notes ?? []);
  state.computedTab = remapNotesToGuitarTab(notes, state.tuning, state.transpose);
}

let deepPoll: ReturnType<typeof setInterval> | null = null;

export async function handleTrackUpload(file: File): Promise<void> {
  if (state.recording) {
    ui.toast("Detén la grabación antes de cambiar de canción.", "warn");
    return;
  }
  if (state.takes.length > 0 && !confirm("Cambiar de canción descarta las tomas de esta sesión. ¿Continuar?")) {
    return;
  }
  if (deepPoll) clearInterval(deepPoll);
  engine.unloadSong();
  Object.assign(state, {
    tabSource: "guitar",
    analyzing: true,
    analyzingModal: true,
    analyzeStage: api.isStaticDemo()
      ? "Analizando recorte de hasta 45 s para extraer acordes rápido…"
      : "Analizando pista…",
    analyzeProgress: 0.05,
    clipInfo: null,
    analysis: null,
    deepResult: null,
    deep: { status: "idle", stage: "", progress: 0 },
    computedTab: [],
    trackHash: "",
    transpose: 0,
    speed: 1,
    practiceMix: "original",
    songLoaded: false,
    trackName: file.name,
    takes: [],
    soloTakeId: null,
    selectedTakeId: null,
    beatOffsetSec: 0,
    bpmOverride: null,
    loopEnabled: false,
    playTimeSec: 0,
  });
  ui.toast(
    api.isStaticDemo()
      ? `Procesando recorte de hasta 45 s de «${file.name}» para extraer acordes y tempo…`
      : `Analizando «${file.name}»…`,
    "info"
  );

  try {
    const bytes = await file.arrayBuffer();
    const res = await api.analyzeUpload(file, bytes, (stage, progress) => {
      state.analyzeStage = stage;
      state.analyzeProgress = progress;
      ui.render();
    });
    state.trackHash = res.trackHash;
    await engine.loadSong(file, res.clippedBytes ?? bytes, res.localPath);
    state.analysis = res.analysis;
    state.clipInfo = res.wasClipped
      ? { wasClipped: true, clipSec: Math.round(res.analysis.durationSec), originalSec: res.originalDurationSec ?? res.analysis.durationSec }
      : null;
    state.songLoaded = true;
    state.loopStartSec = 0;
    state.loopEndSec = Math.min(12, res.analysis.durationSec);
    recomputeGuitarTab();
    if (api.isStaticDemo()) {
      const clipNote = res.wasClipped
        ? ` (recorte de ${Math.round(res.analysis.durationSec)} s para análisis rápido)`
        : "";
      ui.toast(
        `«${file.name}» lista${clipNote}: ${res.analysis.bpm.toFixed(1)} BPM · ${res.analysis.detectedKey} · ${res.analysis.chords.length} acordes.`,
        "ok"
      );
    } else {
      ui.toast(`Canción lista. Separando la guitarra y afinando acordes y tempo en segundo plano…`, "ok");
      void startDeepAnalysis();
    }
  } catch (err) {
    ui.toast(`Error procesando la canción: ${String(err)}`, "error");
  } finally {
    state.analyzing = false;
    state.analyzingModal = false;
    state.analyzeStage = "";
    state.analyzeProgress = 0;
    ui.render();
  }
}

/** Precarga la canción de ejemplo (`public/demo/expo.mp3` + análisis `core-audio`) en la demo web. */
export async function loadDemoTrack(silent = false): Promise<void> {
  if (state.recording) {
    ui.toast("Detén la grabación antes de cargar la canción de ejemplo.", "warn");
    return;
  }
  if (deepPoll) clearInterval(deepPoll);
  engine.unloadSong();
  Object.assign(state, {
    tabSource: "guitar",
    analyzing: true,
    analyzingModal: !silent,
    analyzeStage: "Cargando pista demo…",
    analyzeProgress: 0.3,
    clipInfo: null,
    analysis: null,
    deepResult: null,
    deep: { status: "idle", stage: "", progress: 0 },
    computedTab: [],
    trackHash: "",
    transpose: 0,
    speed: 1,
    practiceMix: "original",
    songLoaded: false,
    trackName: "expo.mp3",
    takes: [],
    soloTakeId: null,
    selectedTakeId: null,
    beatOffsetSec: 0,
    bpmOverride: null,
    loopEnabled: false,
    playTimeSec: 0,
  });
  ui.render();
  try {
    const bundle = await loadDemoBundle();
    state.trackHash = bundle.trackHash;
    state.trackName = bundle.file.name;
    await engine.loadSong(bundle.file, bundle.bytes);
    state.analysis = bundle.analysis;
    state.songLoaded = true;
    state.loopStartSec = 0;
    state.loopEndSec = Math.min(12, bundle.analysis.durationSec);
    if (bundle.deep) {
      applyDeepResult(bundle.deep);
    } else {
      recomputeGuitarTab();
      if (!silent) {
        ui.toast(
          `Demo lista: «${bundle.file.name}» (${bundle.analysis.bpm.toFixed(1)} BPM · ${bundle.analysis.detectedKey} · ${bundle.analysis.chords.length} acordes).`,
          "ok"
        );
      }
    }
  } catch (err) {
    ui.toast(`No se pudo cargar la canción demo: ${String(err)}`, "error");
  } finally {
    state.analyzing = false;
    state.analyzingModal = false;
    ui.render();
  }
}

export async function startDeepAnalysis(): Promise<void> {
  const hash = state.trackHash;
  if (!hash) return;
  try {
    const first = await api.startDeepAnalysis(hash);
    if (handleDeepResponse(hash, first)) return;
  } catch (err) {
    update((s) => {
      s.deep = { status: "error", stage: "", progress: 0, error: String(err) };
    });
    return;
  }
  if (deepPoll) clearInterval(deepPoll);
  deepPoll = setInterval(async () => {
    try {
      const res = await api.getDeepAnalysis(hash);
      if (handleDeepResponse(hash, res) && deepPoll) {
        clearInterval(deepPoll);
        deepPoll = null;
      }
    } catch {
      // Error de red puntual: se reintenta en el siguiente ciclo
    }
  }, 1000);
}

/** Devuelve true cuando el trabajo terminó (bien o mal). */
function handleDeepResponse(hash: string, res: api.DeepResponse): boolean {
  if (hash !== state.trackHash) return true;
  state.deep = { status: res.status, stage: res.stage, progress: res.progress, error: res.error };
  if (res.status === "done" && res.result) {
    applyDeepResult(res.result);
    return true;
  }
  if (res.status === "error") {
    ui.toast(`El análisis profundo falló: ${res.error ?? "error desconocido"}. Se mantiene el análisis rápido.`, "warn");
    return true;
  }
  ui.render();
  return false;
}

function applyDeepResult(r: DeepAnalysis): void {
  state.deepResult = r;
  if (r.downbeats.length > 0) state.beatOffsetSec = offsetForDownbeatAt(r.downbeats[0], r.bpm, r.beatsPerBar);
  recomputeGuitarTab();
  const stems = r.stems ? " Ya puedes practicar sin la guitarra original." : "";
  const missing = r.missingModels?.length ? ` Faltan modelos: ${r.missingModels.join(", ")} (python fetch_models.py).` : "";
  ui.toast(`Análisis completo: ${r.bpm.toFixed(1)} BPM · ${r.key} · ${r.chords.length} acordes · ${r.notes.length} notas.${stems}${missing}`, missing ? "warn" : "ok");
}

export function stemsReady(): boolean {
  return !!state.deepResult?.stems;
}

export function deepStageLabel(): string {
  const labels: Record<string, string> = {
    queued: "En cola",
    decode: "Decodificando",
    stems: "Separando la guitarra",
    harmony: "Tempo y acordes",
    notes: "Transcribiendo notas",
    done: "Listo",
  };
  return labels[state.deep.stage] ?? "Analizando";
}

export function exportMidi(): void {
  if (!state.trackHash) return;
  const a = document.createElement("a");
  a.href = api.midiExportUrl(state.trackHash, state.transpose);
  a.download = `${baseName()}.mid`;
  a.click();
}

export function hasVoiceMelody(): boolean {
  return !!state.deepResult?.vocalNotes && state.deepResult.vocalNotes.length > 0;
}

export function setTabSource(source: "guitar" | "voice"): void {
  if (source === "voice" && !hasVoiceMelody()) {
    ui.toast(
      state.deep.status === "running"
        ? "La melodía vocal estará lista al terminar el análisis profundo."
        : "Esta canción se analizó antes de existir la melodía vocal: vuelve a cargarla para obtenerla.",
      "warn"
    );
    return;
  }
  state.tabSource = source;
  recomputeGuitarTab();
  ui.render();
}

/** MIDI de la línea que se está viendo (guitarra o melodía de voz), transpuesto como la canción. */
export function exportNotesMidi(): void {
  if (!state.trackHash || !state.deepResult) return;
  const a = document.createElement("a");
  a.href = api.notesMidiUrl(state.trackHash, state.tabSource, state.transpose);
  a.download = `${baseName()} ${state.tabSource === "voice" ? "melodia voz" : "guitarra"}.mid`;
  a.click();
}

export async function setPractice(semitones: number, speed: number, mix: PracticeMix): Promise<void> {
  if (mix !== "original" && !stemsReady()) {
    ui.toast("Los stems aún se están generando; espera a que termine el análisis.", "warn");
    return;
  }
  await engine.applyPractice(semitones, speed, mix);
  recomputeGuitarTab();
  ui.render();
}

// ——— Acordes derivados (tono + capo + estilo) ———

export interface ChordView {
  startSec: number;
  endSec: number;
  /** Forma que se toca (con capo / power chord). */
  chord: string;
  /** Lo que suena realmente. */
  sounding: string;
}

let chordCacheKey = "";
let chordCache: ChordView[] = [];

function formatChordForStyle(chord: string, style: ChordStyle): string {
  if (style === "power") return toPowerChord(chord);
  if (style === "octave") return toOctaveChord(chord);
  return chord;
}

export function setChordStyle(style: ChordStyle): void {
  update((st) => (st.chordStyle = style));
  savePrefs();
}

export function chordViews(): ChordView[] {
  const raw = state.deepResult?.chords ?? state.analysis?.chords ?? [];
  const key = `${state.trackHash}|${raw.length}|${!!state.deepResult}|${state.transpose}|${state.capoMode}|${state.chordStyle}`;
  if (key === chordCacheKey) return chordCache;
  const merged: Array<{ startSec: number; endSec: number; chord: string }> = [];
  for (const seg of raw) {
    const last = merged[merged.length - 1];
    if (last && last.chord === seg.chord && seg.startSec - last.endSec < 0.3) last.endSec = seg.endSec;
    else merged.push({ startSec: seg.startSec, endSec: seg.endSec, chord: seg.chord });
  }
  const sounding = merged.map((m) => transposeChord(m.chord, state.transpose));
  autoCapo.value = state.chordStyle === "full" ? suggestCapoPosition([...new Set(sounding)]).capoFret : 0;
  const capo = currentCapo();
  chordCache = merged.map((m, i) => {
    const shape = transposeChord(sounding[i], -capo);
    return {
      startSec: m.startSec,
      endSec: m.endSec,
      sounding: sounding[i],
      chord: formatChordForStyle(shape, state.chordStyle),
    };
  });
  chordCacheKey = key;
  return chordCache;
}

export function detectedKey(): string {
  const k = state.deepResult?.key ?? state.analysis?.detectedKey ?? "";
  return k ? transposeChord(k, state.transpose) : "";
}

// ——— Transporte ———

export function setLoopPoint(which: "a" | "b"): void {
  const t = engine.getSongTime();
  if (which === "a") {
    state.loopStartSec = t;
    if (state.loopEndSec <= t + 0.5) state.loopEndSec = Math.min(timelineLengthSec(), t + 8);
  } else {
    state.loopEndSec = Math.max(state.loopStartSec + 0.5, t);
  }
  state.loopEnabled = true;
  ui.render();
}

export function setDownbeatHere(): void {
  state.beatOffsetSec = offsetForDownbeatAt(engine.getSongTime(), bpm());
  ui.toast("Rejilla del metrónomo alineada: el cursor es ahora el tiempo 1.", "ok");
}

/** Activa o desactiva el monitoreo en vivo de la guitarra (tanto fuera de grabación como grabando). */
export function toggleGuitarMonitor(on?: boolean): void {
  const gt = guitarTrack();
  const next = on ?? gt.monitoring !== "software";
  update(() => (gt.monitoring = next ? "software" : "off"));
  engine.applyMonitoring();
  savePrefs();
  if (next && !state.inputOpen) void engine.openInput();
}

export function goToScreen(screen: Screen): void {
  state.screen = screen;
  savePrefs();
  ui.render();
}

// ——— Atajos de teclado ———

export function installShortcuts(): () => void {
  const onKey = (ev: KeyboardEvent): void => {
    if (ev.key === "Escape" && state.modal) {
      update((s) => {
        s.modal = null;
      });
      return;
    }
    const target = ev.target as HTMLElement | null;
    const tag = target?.tagName;
    if (tag === "TEXTAREA" || tag === "INPUT" || tag === "SELECT" || target?.isContentEditable) return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    const barSec = beatLengthSec(bpm()) * 4;
    switch (ev.key) {
      case " ":
        ev.preventDefault();
        engine.togglePlay();
        break;
      case "r":
      case "R":
        engine.toggleRecording();
        break;
      case "l":
      case "L":
        update((s) => {
          s.loopEnabled = !s.loopEnabled;
        });
        break;
      case "a":
      case "A":
        setLoopPoint("a");
        break;
      case "b":
      case "B":
        setLoopPoint("b");
        break;
      case "ArrowLeft":
        ev.preventDefault();
        engine.seekTo(engine.getSongTime() - (ev.shiftKey ? barSec : 5));
        break;
      case "ArrowRight":
        ev.preventDefault();
        engine.seekTo(engine.getSongTime() + (ev.shiftKey ? barSec : 5));
        break;
      case "Home":
        ev.preventDefault();
        engine.seekTo(state.loopEnabled && engine.hasValidLoop() ? state.loopStartSec : 0);
        break;
      case "[":
      case "]": {
        if (state.renderingPractice || state.recording) break;
        const next = Math.min(1.5, Math.max(0.5, Math.round((state.speed + (ev.key === "]" ? 0.05 : -0.05)) * 100) / 100));
        void setPractice(state.transpose, next, state.practiceMix);
        break;
      }
      case "k":
      case "K":
        update((s) => {
          s.metronomeEnabled = !s.metronomeEnabled;
        });
        break;
      case "t":
      case "T":
        void (state.inputOpen ? engine.closeInput() : engine.openInput());
        break;
      case "1":
        goToScreen("prepare");
        break;
      case "2":
        goToScreen("play");
        break;
      case "3":
        goToScreen("studio");
        break;
      case "?":
        update((s) => {
          s.modal = s.modal === "help" ? null : "help";
        });
        break;
      default:
        return;
    }
  };
  // Evita que Espacio re-dispare el último botón pulsado con el ratón
  const onPointerUp = (ev: PointerEvent): void => {
    if ((ev.target as HTMLElement | null)?.closest("button")) (document.activeElement as HTMLElement | null)?.blur();
  };
  const onBeforeUnload = (ev: BeforeUnloadEvent): void => {
    if (state.recording || engine.hasUnexportedTakes()) {
      ev.preventDefault();
      ev.returnValue = "";
    }
  };
  window.addEventListener("keydown", onKey);
  document.addEventListener("pointerup", onPointerUp);
  window.addEventListener("beforeunload", onBeforeUnload);
  return () => {
    window.removeEventListener("keydown", onKey);
    document.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("beforeunload", onBeforeUnload);
  };
}
