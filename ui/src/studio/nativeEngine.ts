import { invoke } from "@tauri-apps/api/core";
import { freqToMidi, PitchSmoother, tunerReading } from "../lib/pitchDetect.js";
import { practiceAudioPath } from "./api.js";
import type { StudioEngine } from "./engineTypes.js";
import {
  baseName,
  bpm,
  effectiveTracks,
  fmtTime,
  songDurationSec,
  state,
  ui,
  type PracticeMix,
  type RecordedTake,
} from "./state.js";

/** Motor nativo (Rust + cpal) vía comandos de Tauri. Ver `src-tauri/src/engine_cmds.rs`. */

interface EngineInfo {
  host: string;
  input: string | null;
  output: string;
  sampleRate: number;
  inputChannels: number;
  outputChannels: number;
  warning: string | null;
}

interface EngineStatus {
  open: boolean;
  playing: boolean;
  recording: boolean;
  songSec: number;
  countInBeatsLeft: number;
  levels: [number, number];
  tunerFreq: number | null;
  segments: number;
  sampleRate: number;
  inputBlock: number;
  outputBlock: number;
  error: string | null;
}

interface NativeTake {
  id: number;
  trackId: string;
  startSec: number;
  durationSec: number;
  peakDb: number;
  peaks: number[];
  path: string;
}

let info: EngineInfo | null = null;
let status: EngineStatus | null = null;
let statusAt = 0;
let polling = false;
let lastPoll = 0;
let lastSyncKey = "";
let lastError: string | null = null;
let originalPath: string | null = null;
const smoother = new PitchSmoother(5);

const nativeId = (take: RecordedTake): number => Number(take.id.slice(1));

/** El audio de práctica ya está estirado por `speed`: tiempo de canción = tiempo de buffer × speed. */
function toBuffer(songSec: number): number {
  return songSec / state.speed;
}

function getSongTime(): number {
  if (!state.playing || !status) return state.playTimeSec;
  const running = status.playing && status.countInBeatsLeft === 0;
  const extra = running ? (performance.now() - statusAt) / 1000 : 0;
  const t = (status.songSec + Math.min(extra, 0.25)) * state.speed;
  const dur = songDurationSec();
  return dur > 0 ? Math.min(t, dur) : t;
}

function isCountingIn(): boolean {
  return state.playing && !!status && status.countInBeatsLeft > 0;
}

function countInBeatsLeft(): number {
  return isCountingIn() ? status!.countInBeatsLeft : 0;
}

function hasValidLoop(): boolean {
  return state.loopEndSec > state.loopStartSec + 0.25;
}

function audibleTakes(): RecordedTake[] {
  if (state.soloTakeId) return state.takes.filter((t) => t.id === state.soloTakeId);
  return state.takes.filter((t) => !t.muted);
}

function syncParams() {
  const speed = state.speed;
  const monitor: [boolean, boolean] = [false, false];
  for (const t of effectiveTracks()) if (t.monitoring === "software") monitor[Math.min(1, t.inputChannelIndex)] = true;
  const guitar = state.tracks.find((t) => t.role === "guitar");
  return {
    loopEnabled: state.loopEnabled && hasValidLoop(),
    loopStartSec: toBuffer(state.loopStartSec),
    loopEndSec: toBuffer(state.loopEndSec),
    metronomeEnabled: state.metronomeEnabled,
    bpm: bpm() * speed,
    beatOffsetSec: toBuffer(state.beatOffsetSec),
    metronomeVolume: state.metronomeVolume,
    backingVolume: state.backingVolume,
    karaoke: state.karaokeReduce,
    monitor,
    monitorVolume: state.monitorVolume,
    inputGainDb: state.inputGainDb,
    tunerChannel: guitar && guitar.inputChannelIndex >= 1 ? 1 : 0,
    // Las tomas se grabaron a 1x: a otra velocidad se silencian para no desafinarlas
    takes: Math.abs(speed - 1) < 0.001 ? audibleTakes().map((t) => ({ id: nativeId(t), gain: t.volume })) : [],
  };
}

function pushSync(force = false): void {
  const params = syncParams();
  const key = JSON.stringify(params);
  if (!force && key === lastSyncKey) return;
  lastSyncKey = key;
  void invoke("engine_sync", { params }).catch((err) => {
    console.error("[native-audio] engine_sync:", err);
  });
}

async function poll(nowMs: number): Promise<void> {
  polling = true;
  try {
    const s = await invoke<EngineStatus>("engine_status");
    status = s;
    statusAt = performance.now();
    for (const ch of [0, 1] as const) {
      state.levels[ch] = Math.max(s.levels[ch], state.levels[ch] * 0.7);
      if (s.levels[ch] >= 0.985) state.clipUntil[ch] = nowMs + 1500;
    }
    if (s.tunerFreq) {
      const smooth = smoother.push(freqToMidi(s.tunerFreq, state.a4Hz));
      if (smooth !== null) {
        state.tuner = tunerReading(state.a4Hz * Math.pow(2, (smooth - 69) / 12), state.tuning, state.a4Hz);
        state.livePitchMidi = smooth;
      }
    } else {
      smoother.push(null);
      state.livePitchMidi = null;
    }
    if (s.error && s.error !== lastError) {
      lastError = s.error;
      ui.toast(s.error, "error");
    }
    let changed = false;
    if (state.playing && !s.playing && !state.recording) {
      // Fin de canción
      state.playing = false;
      state.playTimeSec = s.songSec * state.speed;
      changed = true;
    }
    if (state.recording && s.segments !== state.segments.length) {
      state.segments = Array.from({ length: s.segments }, () => ({ ctxStart: 0, songStart: 0 }));
      changed = true;
    }
    if (changed) ui.render();
  } catch {
    // Motor no disponible momentáneamente
  } finally {
    polling = false;
  }
}

function pollInput(nowMs: number): void {
  if (!polling && nowMs - lastPoll > 30) {
    lastPoll = nowMs;
    void poll(nowMs);
  }
  pushSync();
}

function autoLatencyMs(): number {
  if (!status || !status.sampleRate) return 0;
  return Math.round(((status.outputBlock * 2 + status.inputBlock) / status.sampleRate) * 10000) / 10;
}

type DeviceList = {
  hosts: string[];
  host: string;
  inputs: Array<{ name: string; channels: number; defaultSampleRate: number }>;
  outputs: Array<{ name: string; channels: number; defaultSampleRate: number }>;
};

const isAsio = (name: string) => name.toLowerCase() === "asio";

/** Backend a usar: el elegido; en automático, ASIO si esta compilación lo incluye (si no, el del sistema). */
function effectiveHost(): string | null {
  if (state.nativeHost) {
    if (
      state.nativeHosts.length === 0 ||
      state.nativeHosts.some((h) => h.toLowerCase() === state.nativeHost.toLowerCase())
    ) {
      return state.nativeHost;
    }
    state.nativeHost = "";
  }
  return state.nativeHosts.find(isAsio) ?? null;
}

async function refreshInputDevices(): Promise<void> {
  try {
    let list = await invoke<DeviceList>("engine_list_devices", { host: effectiveHost() });
    state.nativeHosts = list.hosts;
    const wanted = effectiveHost();
    if (wanted && list.host.toLowerCase() !== wanted.toLowerCase()) {
      list = await invoke<DeviceList>("engine_list_devices", { host: wanted });
    }
    const label = (d: { name: string; channels: number; defaultSampleRate: number }) =>
      `${d.name} · ${d.channels} ch · ${Math.round(d.defaultSampleRate / 100) / 10} kHz`;
    state.inputDevices = list.inputs.map((d) => ({ deviceId: d.name, label: label(d) }));
    state.outputDevices = list.outputs.map((d) => ({ deviceId: d.name, label: label(d) }));
  } catch (err) {
    ui.toast(`No se pudieron listar los dispositivos: ${String(err)}`, "error");
  }
  ui.render();
}

async function openInput(): Promise<boolean> {
  if (state.inputOpen && info) return true;
  if (state.inputOpening) return false;
  state.inputOpening = true;
  ui.render();
  try {
    info = await invoke<EngineInfo>("engine_open", {
      req: {
        host: effectiveHost(),
        input: state.inputDeviceId || null,
        output: state.outputDeviceId || null,
        rawInput: !state.inputEffectsEnabled,
      },
    });
    state.engineHostName = info.host;
    state.engineInputName = info.input ?? "";
    state.engineOutputName = info.output;
    state.inputOpen = info.inputChannels > 0;
    state.inputChannels = Math.max(1, Math.min(2, info.inputChannels));
    state.inputSampleRate = info.sampleRate;
    if (info.warning) ui.toast(info.warning, "warn");
    else if (!state.inputOpen) ui.toast("Salida abierta, pero sin entrada: elige un dispositivo de entrada.", "warn");
    pushSync(true);
    await refreshInputDevices();
    return true;
  } catch (err) {
    ui.toast(`No se pudo abrir el audio nativo: ${String(err)}`, "error");
    return false;
  } finally {
    state.inputOpening = false;
    ui.render();
  }
}

async function ensureOpen(): Promise<boolean> {
  return info ? true : openInput();
}

async function closeInput(): Promise<void> {
  if (state.recording) await stopRecording();
  await invoke("engine_close").catch(() => undefined);
  info = null;
  state.inputOpen = false;
  state.engineHostName = "";
  state.engineInputName = "";
  state.engineOutputName = "";
  state.playing = false;
  state.tuner = null;
  state.livePitchMidi = null;
  state.levels = [0, 0];
  ui.render();
}

async function reopenInput(): Promise<void> {
  if (!info) return;
  await closeInput();
  await openInput();
}

// ——— Canción ———

async function loadSong(_file: File, _bytes: ArrayBuffer, localPath?: string): Promise<void> {
  if (!localPath) throw new Error("El backend no devolvió la ruta del audio en caché.");
  stopTransport(0);
  originalPath = localPath;
  await invoke<number>("engine_load_song", { path: localPath });
}

function unloadSong(): void {
  originalPath = null;
  stopTransport(0);
  void invoke("engine_unload_song");
}

async function applyPractice(semitones: number, speed: number, mix: PracticeMix): Promise<boolean> {
  if (!originalPath || !state.trackHash) {
    Object.assign(state, { transpose: semitones, speed, practiceMix: mix });
    ui.render();
    return true;
  }
  const wasPlaying = state.playing && !state.recording;
  const resumeAt = getSongTime();
  state.renderingPractice = true;
  ui.render();
  try {
    const plain = semitones === 0 && Math.abs(speed - 1) < 0.001 && mix === "original";
    const path = plain ? originalPath : await practiceAudioPath(state.trackHash, semitones, speed, mix);
    if (wasPlaying) stopTransport();
    await invoke<number>("engine_load_song", { path });
    Object.assign(state, { transpose: semitones, speed, practiceMix: mix });
    if (!plain) ui.toast(`Pista lista: ${semitones > 0 ? "+" : ""}${semitones} st · ${speed}x.`, "ok");
    if (wasPlaying) await play(resumeAt);
    return true;
  } catch (err) {
    ui.toast(`No se pudo preparar la pista: ${String(err)}`, "error");
    return false;
  } finally {
    state.renderingPractice = false;
    ui.render();
  }
}

// ——— Transporte ———

async function play(fromSec: number, countInBeats = 0): Promise<void> {
  if (!(await ensureOpen())) return;
  pushSync(true);
  await invoke("engine_play", { fromSec: toBuffer(fromSec), countInBeats, bpm: bpm() * state.speed });
  status = status ? { ...status, songSec: toBuffer(fromSec), playing: true, countInBeatsLeft: countInBeats } : status;
  statusAt = performance.now();
  state.playing = true;
  ui.render();
}

function loopAwareStart(t: number): number {
  if (state.loopEnabled && hasValidLoop() && (t < state.loopStartSec || t >= state.loopEndSec)) return state.loopStartSec;
  return t;
}

function togglePlay(): void {
  if (state.recording) {
    void stopRecording();
    return;
  }
  if (state.playing) stopTransport();
  else void play(loopAwareStart(state.playTimeSec));
}

function stopTransport(resetTo: number | null = null): void {
  const pos = resetTo ?? getSongTime();
  void invoke("engine_stop");
  state.playing = false;
  state.playTimeSec = pos;
  ui.render();
}

function seekTo(t: number): void {
  if (state.recording) return;
  const dur = songDurationSec();
  const target = Math.max(0, dur > 0 ? Math.min(t, dur) : t);
  if (state.playing) void play(target);
  else {
    state.playTimeSec = target;
    ui.render();
  }
}

// ——— Grabación ———

async function startRecording(): Promise<void> {
  const armed = effectiveTracks().filter((t) => t.armed);
  if (armed.length === 0) {
    ui.toast("No hay pistas armadas para grabar.", "warn");
    return;
  }
  if (!(await ensureOpen()) || !state.inputOpen) {
    ui.toast("Abre una entrada de audio antes de grabar.", "warn");
    return;
  }
  if (Math.abs(state.speed - 1) > 0.001) {
    ui.toast("Las tomas se graban a 1x para que encajen con la canción. Volviendo a 1x…", "info");
    if (!(await applyPractice(state.transpose, 1, state.practiceMix))) return;
  }
  const punchAt = state.loopEnabled && hasValidLoop() ? state.loopStartSec : getSongTime();
  const startAt = Math.max(0, punchAt - state.prerollSec);
  if (state.playing) stopTransport(startAt);
  pushSync(true);
  try {
    await invoke("engine_record_start", {
      req: {
        startSec: startAt,
        punchSec: punchAt,
        countInBeats: state.countInBars * 4,
        bpm: bpm(),
        armed: armed.map((t) => ({ trackId: t.trackId, channel: Math.min(state.inputChannels - 1, t.inputChannelIndex) })),
        latencyMs: autoLatencyMs() + state.latencyManualMs,
      },
    });
    state.recording = true;
    state.playing = true;
    state.punchInSec = punchAt;
    state.segments = [];
    status = status ? { ...status, songSec: startAt, playing: true, countInBeatsLeft: state.countInBars * 4 } : status;
    statusAt = performance.now();
  } catch (err) {
    ui.toast(`No se pudo empezar a grabar: ${String(err)}`, "error");
  }
  ui.render();
}

async function stopRecording(): Promise<void> {
  if (!state.recording) return;
  let takes: NativeTake[] = [];
  try {
    takes = await invoke<NativeTake[]>("engine_record_stop");
  } catch (err) {
    ui.toast(`Error al cerrar la toma: ${String(err)}`, "error");
  }
  state.recording = false;
  state.playing = false;
  state.playTimeSec = getSongTime();
  if (takes.length === 0) {
    ui.toast("Toma demasiado corta: no se guardó nada.", "warn");
    ui.render();
    return;
  }
  const created: RecordedTake[] = takes.map((t) => {
    const track = state.tracks.find((x) => x.trackId === t.trackId);
    const count = state.takes.filter((x) => x.trackId === t.trackId).length + 1;
    return {
      id: `n${t.id}`,
      trackId: t.trackId,
      name: `${track?.trackName ?? "Toma"} #${count}`,
      startSec: t.startSec,
      durationSec: t.durationSec,
      peakDb: Math.round(t.peakDb * 10) / 10,
      peaks: t.peaks,
      muted: false,
      starred: false,
      volume: 1,
      exported: false,
    };
  });
  // Numeración por pista correlativa dentro de la misma tanda
  const perTrack = new Map<string, number>();
  for (const t of created) {
    const base = state.takes.filter((x) => x.trackId === t.trackId).length;
    const n = (perTrack.get(t.trackId) ?? base) + 1;
    perTrack.set(t.trackId, n);
    t.name = t.name.replace(/#\d+$/, `#${n}`);
  }
  // Comping simple: la última pasada queda activa y silencia las anteriores que se solapan
  for (const take of created) {
    const end = take.startSec + take.durationSec;
    for (const old of [...state.takes, ...created.slice(0, created.indexOf(take))]) {
      if (old.trackId === take.trackId && old.startSec < end && take.startSec < old.startSec + old.durationSec) old.muted = true;
    }
  }
  state.takes.push(...created);
  state.selectedTakeId = created[created.length - 1].id;
  const clipped = created.some((t) => t.peakDb >= -0.1);
  const passes = new Set(created.map((t) => t.startSec)).size;
  ui.toast(
    (passes > 1
      ? `${passes} pasadas guardadas como tomas (la última queda activa).`
      : `Toma guardada en ${fmtTime(created[0].startSec)}.`) + (clipped ? " ⚠ Hubo clipping: baja la ganancia." : ""),
    clipped ? "warn" : "ok"
  );
  pushSync(true);
  ui.render();
}

function toggleRecording(): void {
  if (state.recording) void stopRecording();
  else void startRecording();
}

// ——— Exportación y calibración ———

async function downloadTake(take: RecordedTake): Promise<void> {
  try {
    const safe = take.name.replace(/[^\p{L}\p{N} _#-]+/gu, "_");
    const path = await invoke<string>("engine_export_take", { id: nativeId(take), fileName: `${baseName()} ${safe}.wav` });
    take.exported = true;
    ui.toast(`Toma guardada en ${path}`, "ok");
  } catch (err) {
    ui.toast(`No se pudo guardar la toma: ${String(err)}`, "error");
  }
}

function deleteTake(take: RecordedTake): void {
  void invoke("engine_delete_take", { id: nativeId(take) });
  state.takes = state.takes.filter((t) => t !== take);
  if (state.soloTakeId === take.id) state.soloTakeId = null;
  if (state.selectedTakeId === take.id) state.selectedTakeId = null;
  ui.render();
}

async function exportMix(kind: "mix" | "guitar" | "takes", normalize: boolean): Promise<void> {
  ui.toast("Exportando…", "info");
  try {
    let backingPath: string | null = null;
    if (kind === "mix" && originalPath) {
      backingPath = state.transpose === 0 ? originalPath : await practiceAudioPath(state.trackHash, state.transpose, 1, "original");
    }
    const suffix = kind === "mix" ? "mezcla" : kind === "guitar" ? "guitarra" : "tomas";
    pushSync(true);
    const path = await invoke<string>("engine_export_mix", { kind, normalize, backingPath, fileName: `${baseName()} ${suffix}.wav` });
    for (const t of state.takes) t.exported = true;
    ui.toast(`Exportado en ${path}`, "ok");
  } catch (err) {
    ui.toast(`No se pudo exportar: ${String(err)}`, "error");
  }
}

async function calibrateLatency(): Promise<void> {
  if (!(await ensureOpen())) return;
  ui.toast("Calibrando: deja que la entrada escuche los 8 clics…", "info");
  try {
    const measured = await invoke<number>("engine_calibrate");
    state.latencyManualMs = Math.round(measured - autoLatencyMs());
    state.latencyCalibrated = true;
    ui.toast(`Latencia ida y vuelta medida: ${measured.toFixed(1)} ms.`, "ok");
  } catch (err) {
    ui.toast(String(err), "warn");
  }
  ui.render();
}

function hasUnexportedTakes(): boolean {
  return state.takes.some((t) => !t.exported);
}

export const nativeEngine: StudioEngine = {
  kind: "native",
  loadSong,
  unloadSong,
  applyPractice,
  clearPracticeCache: () => undefined,
  setBackingVolume: (v) => {
    state.backingVolume = v;
  },
  setKaraoke: (on) => {
    state.karaokeReduce = on;
    ui.render();
  },
  getSongTime,
  isCountingIn,
  countInBeatsLeft,
  togglePlay,
  stopTransport,
  seekTo,
  hasValidLoop,
  refreshPlayback: () => pushSync(true),
  setMetronomeVolume: (v) => {
    state.metronomeVolume = v;
  },
  refreshInputDevices,
  openInput,
  closeInput,
  reopenInput,
  setInputGainDb: (db) => {
    state.inputGainDb = db;
  },
  setMonitorVolume: (v) => {
    state.monitorVolume = v;
  },
  applyMonitoring: () => pushSync(),
  pollInput,
  autoLatencyMs,
  calibrateLatency,
  toggleRecording,
  hasUnexportedTakes,
  downloadTake,
  deleteTake,
  exportMix,
};
