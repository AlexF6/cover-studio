import { beatLengthSec, beatsInRange, countInClicks } from "../lib/beatGrid.js";
import { detectPitchYin, freqToMidi, PitchSmoother, tunerReading } from "../lib/pitchDetect.js";
import {
  buildRawAudioConstraints,
  detectActiveInputEffects,
  type InputEffectsConfig,
  type RawAudioTrackSettings,
} from "../lib/rawAudio.js";
import { assemblePasses, type CapturedChunk } from "../lib/takeAssembly.js";
import { computePeaks, encodeWav, peakAbs } from "../lib/wavEncode.js";
import { fetchPracticeAudio } from "./api.js";
import type { StudioEngine } from "./engineTypes.js";
import {
  baseName,
  bpm,
  downloadBlob,
  effectiveTracks,
  fmtTime,
  songDurationSec,
  state,
  ui,
  type PracticeMix,
  type RecordedTake,
} from "./state.js";

let originalBuffer: AudioBuffer | null = null;
let activeBuffer: AudioBuffer | null = null;

// ————————————————————————————————————————————————————————————————
// Grafo base
// ————————————————————————————————————————————————————————————————

interface Buses {
  backing: GainNode;
  takes: GainNode;
  click: GainNode;
  monitor: GainNode;
}

let audioCtx: AudioContext | null = null;
let buses: Buses | null = null;
let masterAnalyser: AnalyserNode | null = null;
const outputBuf = new Float32Array(512);

export function getCtx(): AudioContext {
  if (!audioCtx) {
    audioCtx = new AudioContext({ latencyHint: "interactive" });
    masterAnalyser = audioCtx.createAnalyser();
    masterAnalyser.fftSize = 512;
    masterAnalyser.connect(audioCtx.destination);
    const mk = (gain: number): GainNode => {
      const g = audioCtx!.createGain();
      g.gain.value = gain;
      g.connect(masterAnalyser!);
      return g;
    };
    buses = {
      backing: mk(state.backingVolume),
      takes: mk(1),
      click: mk(state.metronomeVolume),
      monitor: mk(state.monitorVolume),
    };
  }
  if (audioCtx.state === "suspended") void audioCtx.resume();
  return audioCtx;
}

/** Energía RMS instantánea (0..1) de la salida de audio para animar visuales reactivos. */
export function getOutputEnergy(): number {
  if (!masterAnalyser || !state.playing) return 0;
  masterAnalyser.getFloatTimeDomainData(outputBuf);
  let sum = 0;
  for (let i = 0; i < outputBuf.length; i += 1) sum += outputBuf[i] * outputBuf[i];
  return Math.min(1, Math.sqrt(sum / outputBuf.length) * 3.2);
}

function getBuses(): Buses {
  getCtx();
  return buses!;
}

export function setBackingVolume(v: number): void {
  state.backingVolume = v;
  if (buses) buses.backing.gain.setTargetAtTime(v, getCtx().currentTime, 0.02);
}

export function setMetronomeVolume(v: number): void {
  state.metronomeVolume = v;
  if (buses) buses.click.gain.setTargetAtTime(v, getCtx().currentTime, 0.02);
}

export function setMonitorVolume(v: number): void {
  state.monitorVolume = v;
  if (buses) buses.monitor.gain.setTargetAtTime(v, getCtx().currentTime, 0.02);
}

function outputLatencySec(): number {
  if (!audioCtx) return 0;
  return audioCtx.outputLatency || audioCtx.baseLatency || 0;
}

/** Latencia ida y vuelta estimada (salida + entrada) usada para alinear tomas. */
export function autoLatencyMs(): number {
  return Math.round((outputLatencySec() * 1000 + state.inputLatencyMs) * 10) / 10;
}

export function totalLatencySec(): number {
  return Math.max(0, (autoLatencyMs() + state.latencyManualMs) / 1000);
}

// ————————————————————————————————————————————————————————————————
// Transporte
// ————————————————————————————————————————————————————————————————

let scheduledNodes: AudioScheduledSourceNode[] = [];
let playToken = 0;
let metroScheduledUntil = 0;
let schedulerTimer: number | null = null;

/** Tiempo de canción. `heard` compensa la latencia de salida para que lo visual coincida con lo que se oye. */
export function getSongTime(heard = true): number {
  if (!state.playing || !audioCtx || state.segments.length === 0) return state.playTimeSec;
  const now = audioCtx.currentTime - (heard ? outputLatencySec() : 0);
  let seg = state.segments[0];
  if (now < seg.ctxStart) return seg.songStart; // Cuenta previa
  for (const s of state.segments) {
    if (s.ctxStart <= now) seg = s;
  }
  const t = seg.songStart + (now - seg.ctxStart) * state.speed;
  const dur = songDurationSec();
  return dur > 0 ? Math.min(t, dur) : t;
}

export function isCountingIn(): boolean {
  return state.playing && !!audioCtx && audioCtx.currentTime < state.countInUntilCtx;
}

function stopScheduledAt(when: number): void {
  for (const node of scheduledNodes) {
    try {
      node.stop(when);
    } catch {
      // Ya detenido
    }
  }
  scheduledNodes = [];
}

function audibleTakes(): RecordedTake[] {
  if (state.soloTakeId) return state.takes.filter((t) => t.id === state.soloTakeId);
  return state.takes.filter((t) => !t.muted);
}

/**
 * Arranca (o re-arranca) la reproducción en `songOffset` en el instante de contexto `when`.
 * Con `keepSegments` se encadena un nuevo tramo (vuelta de loop) sin perder el historial,
 * que la grabación usa para alinear cada pasada.
 */
export function startPlayback(songOffset: number, opts: { when?: number; keepSegments?: boolean } = {}): void {
  const c = getCtx();
  const b = getBuses();
  const when = Math.max(opts.when ?? c.currentTime + 0.03, c.currentTime);
  stopScheduledAt(when);
  const token = ++playToken;
  const dur = songDurationSec();
  const offset = Math.max(0, dur > 0 ? Math.min(songOffset, dur - 0.05) : songOffset);

  const buf = activeBuffer;
  if (buf) {
    const src = c.createBufferSource();
    src.buffer = buf;
    if (state.karaokeReduce && buf.numberOfChannels >= 2) {
      // Cancelación de centro (L - R): atenúa la voz principal panoramizada al centro
      const splitter = c.createChannelSplitter(2);
      const inv = c.createGain();
      inv.gain.value = -1;
      const sum = c.createGain();
      sum.gain.value = 0.7;
      src.connect(splitter);
      splitter.connect(sum, 0);
      splitter.connect(inv, 1);
      inv.connect(sum);
      sum.connect(b.backing);
    } else {
      src.connect(b.backing);
    }
    // El buffer de práctica ya está estirado por `speed`: su tiempo = canción / speed
    const bufOffset = offset / state.speed;
    if (bufOffset < buf.duration) {
      src.start(when, bufOffset);
      src.onended = () => {
        if (token === playToken && state.playing && !state.loopEnabled && !state.recording) {
          // Respaldo de bucle continuo si el planificador aún no encoló la siguiente vuelta
          startPlayback(0, { keepSegments: false });
        }
      };
      scheduledNodes.push(src);
    }
  }

  // Las tomas se graban a 1x; a otra velocidad se silencian para no desafinarlas
  if (Math.abs(state.speed - 1) < 0.001) {
    for (const take of audibleTakes()) {
      const takeEnd = take.startSec + take.durationSec;
      if (offset >= takeEnd || !take.buffer) continue;
      const tSrc = c.createBufferSource();
      tSrc.buffer = take.buffer;
      const g = c.createGain();
      g.gain.value = take.volume;
      tSrc.connect(g);
      g.connect(b.takes);
      if (offset >= take.startSec) tSrc.start(when, offset - take.startSec);
      else tSrc.start(when + (take.startSec - offset), 0);
      scheduledNodes.push(tSrc);
    }
  }

  if (!opts.keepSegments) {
    state.segments = [];
    metroScheduledUntil = when;
  } else if (!state.recording && state.segments.length > 2) {
    state.segments = state.segments.slice(-2);
  }
  state.segments.push({ ctxStart: when, songStart: offset });
  state.playing = true;
  ensureScheduler();
  ui.render();
}

export function stopTransport(resetTo: number | null = null): void {
  const pos = resetTo ?? getSongTime();
  playToken += 1;
  if (audioCtx) stopScheduledAt(audioCtx.currentTime);
  for (const n of clickNodes) {
    try {
      n.stop();
    } catch {
      // Ya detenido
    }
  }
  clickNodes = [];
  state.playing = false;
  state.segments = [];
  state.countInUntilCtx = 0;
  state.playTimeSec = pos;
  ui.render();
}

export function togglePlay(): void {
  if (state.recording) {
    void stopRecording();
    return;
  }
  if (state.playing) stopTransport();
  else startPlayback(loopAwareStart(state.playTimeSec));
}

function loopAwareStart(t: number): number {
  if (state.loopEnabled && hasValidLoop() && (t < state.loopStartSec || t >= state.loopEndSec)) {
    return state.loopStartSec;
  }
  return t;
}

export function seekTo(t: number): void {
  const dur = songDurationSec();
  const target = Math.max(0, dur > 0 ? Math.min(t, dur) : t);
  if (state.recording) return;
  if (state.playing) startPlayback(target);
  else {
    state.playTimeSec = target;
    ui.render();
  }
}

export function hasValidLoop(): boolean {
  return state.loopEndSec > state.loopStartSec + 0.25;
}

/** Restartea el transporte cuando cambian tomas/mezcla durante la reproducción. */
export function refreshPlayback(): void {
  if (state.playing && !state.recording) startPlayback(getSongTime(false));
  else ui.render();
}

// ——— Planificador (metrónomo con look-ahead + vueltas de loop sample-accurate) ———

let clickNodes: OscillatorNode[] = [];

function scheduleClick(at: number, accent: boolean): void {
  const c = getCtx();
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.frequency.value = accent ? 1500 : 1000;
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(accent ? 0.9 : 0.55, at + 0.002);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.05);
  osc.connect(gain);
  gain.connect(getBuses().click);
  osc.start(at);
  osc.stop(at + 0.06);
  osc.onended = () => {
    clickNodes = clickNodes.filter((n) => n !== osc);
  };
  clickNodes.push(osc);
}

function ensureScheduler(): void {
  if (schedulerTimer !== null) return;
  schedulerTimer = window.setInterval(schedulerTick, 25);
}

function schedulerTick(): void {
  if (!state.playing || !audioCtx) return;
  const c = audioCtx;
  const horizon = c.currentTime + 0.12;
  const last = state.segments[state.segments.length - 1];
  if (!last) return;

  // 1) Vuelta de loop programada al sample: sección A→B si está activa, o bucle continuo de toda la canción
  if (state.loopEnabled && hasValidLoop() && last.songStart < state.loopEndSec) {
    const loopEndCtx = last.ctxStart + (state.loopEndSec - last.songStart) / state.speed;
    if (loopEndCtx <= horizon) {
      startPlayback(state.loopStartSec, { when: loopEndCtx, keepSegments: true });
    }
  } else if (!state.recording) {
    const dur = songDurationSec();
    if (dur > 0.5 && last.songStart < dur) {
      const songEndCtx = last.ctxStart + (dur - last.songStart) / state.speed;
      if (songEndCtx <= horizon) {
        startPlayback(0, { when: songEndCtx, keepSegments: true });
      }
    }
  }

  // 2) Metrónomo sobre la rejilla de la canción
  if (state.metronomeEnabled) {
    const from = Math.max(metroScheduledUntil, c.currentTime);
    const segs = state.segments;
    segs.forEach((seg, i) => {
      const segEndCtx = i + 1 < segs.length ? segs[i + 1].ctxStart : Number.POSITIVE_INFINITY;
      const a = Math.max(from, seg.ctxStart);
      const b = Math.min(horizon, segEndCtx);
      if (b <= a) return;
      const songA = seg.songStart + (a - seg.ctxStart) * state.speed;
      const songB = seg.songStart + (b - seg.ctxStart) * state.speed;
      for (const tick of beatsInRange(songA, songB, bpm(), state.beatOffsetSec)) {
        scheduleClick(seg.ctxStart + (tick.timeSec - seg.songStart) / state.speed, tick.downbeat);
      }
    });
  }
  metroScheduledUntil = Math.max(metroScheduledUntil, horizon);
}

// ————————————————————————————————————————————————————————————————
// Pista de práctica (tono / velocidad sin alterar la otra dimensión)
// ————————————————————————————————————————————————————————————————

const practiceCache = new Map<string, AudioBuffer>();
const PRACTICE_CACHE_MAX = 3;

async function loadPracticeBuffer(semitones: number, speed: number, mix: PracticeMix): Promise<AudioBuffer> {
  if (semitones === 0 && Math.abs(speed - 1) < 0.001 && mix === "original" && originalBuffer) return originalBuffer;
  const key = `${mix}|${semitones}|${speed.toFixed(2)}`;
  const cached = practiceCache.get(key);
  if (cached) {
    practiceCache.delete(key);
    practiceCache.set(key, cached); // LRU
    return cached;
  }
  const bytes = await fetchPracticeAudio(state.trackHash, semitones, speed, mix);
  const decoded = await getCtx().decodeAudioData(bytes);
  practiceCache.set(key, decoded);
  while (practiceCache.size > PRACTICE_CACHE_MAX) {
    const oldest = practiceCache.keys().next().value;
    if (oldest === undefined) break;
    practiceCache.delete(oldest);
  }
  return decoded;
}

export function clearPracticeCache(): void {
  practiceCache.clear();
}

export async function applyPractice(semitones: number, speed: number, mix: PracticeMix = state.practiceMix): Promise<boolean> {
  const prev = { transpose: state.transpose, speed: state.speed, practiceMix: state.practiceMix };
  if (!originalBuffer || !state.trackHash) {
    state.transpose = semitones;
    state.speed = speed;
    state.practiceMix = mix;
    ui.render();
    return true;
  }
  const wasPlaying = state.playing && !state.recording;
  const resumeAt = getSongTime(false);
  state.renderingPractice = true;
  ui.render();
  const needsRender = semitones !== 0 || Math.abs(speed - 1) > 0.001 || mix !== "original";
  if (needsRender) ui.toast(`Preparando pista a ${fmtSemis(semitones)} · ${speed}x (sin cambiar el tono)…`, "info");
  try {
    const buf = await loadPracticeBuffer(semitones, speed, mix);
    if (wasPlaying) stopTransport();
    activeBuffer = buf;
    state.transpose = semitones;
    state.speed = speed;
    state.practiceMix = mix;
    if (needsRender) ui.toast(`Pista lista: ${fmtSemis(semitones)} · ${speed}x.`, "ok");
    if (wasPlaying) startPlayback(resumeAt);
    return true;
  } catch (err) {
    Object.assign(state, prev);
    ui.toast(`No se pudo preparar la pista: ${String(err)}`, "error");
    return false;
  } finally {
    state.renderingPractice = false;
    ui.render();
  }
}

function fmtSemis(st: number): string {
  return `${st > 0 ? "+" : ""}${st} st`;
}

// ————————————————————————————————————————————————————————————————
// Entrada de audio (guitarra / mic) + medidores + afinador
// ————————————————————————————————————————————————————————————————

const RECORDER_WORKLET = `
class CoverRecorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.rec = false;
    this.parts = [[], []];
    this.frames = 0;
    this.t0 = 0;
    this.port.onmessage = (e) => {
      if (e.data.cmd === "start") { this.rec = true; this.parts = [[], []]; this.frames = 0; }
      else if (e.data.cmd === "stop") { this.flush(); this.rec = false; this.port.postMessage({ type: "stopped" }); }
    };
  }
  flush() {
    if (this.frames === 0) return;
    const channels = this.parts.map((parts) => {
      const out = new Float32Array(this.frames);
      let o = 0;
      for (const p of parts) { out.set(p, o); o += p.length; }
      return out;
    });
    this.port.postMessage({ type: "chunk", ctxTime: this.t0, channels }, channels.map((c) => c.buffer));
    this.parts = [[], []];
    this.frames = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (this.rec && input && input.length > 0) {
      if (this.frames === 0) this.t0 = currentTime;
      for (let ch = 0; ch < 2; ch++) this.parts[ch].push(new Float32Array(input[ch] || input[0]));
      this.frames += input[0].length;
      if (this.frames >= 4096) this.flush();
    }
    return true;
  }
}
registerProcessor("cover-recorder", CoverRecorder);
`;

interface InputChain {
  stream: MediaStream;
  source: MediaStreamAudioSourceNode;
  gains: [GainNode, GainNode];
  analysers: [AnalyserNode, AnalyserNode];
  monitors: [GainNode, GainNode];
  recorder: AudioWorkletNode;
}

let input: InputChain | null = null;
let openGeneration = 0;
let workletLoaded = false;
let recChunks: CapturedChunk[] = [];
let stopResolver: (() => void) | null = null;
const smoother = new PitchSmoother(5);
const meterBuf = new Float32Array(2048);

export function dbToGain(db: number): number {
  return Math.pow(10, db / 20);
}

export async function refreshInputDevices(): Promise<void> {
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    state.inputDevices = all
      .filter((d) => d.kind === "audioinput")
      .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Entrada ${i + 1}` }));
  } catch {
    state.inputDevices = [];
  }
}

export async function openInput(): Promise<boolean> {
  if (input) return true;
  if (state.inputOpening) return false;
  const gen = ++openGeneration;
  state.inputOpening = true;
  ui.render();
  const c = getCtx();
  try {
    if (!workletLoaded) {
      const url = URL.createObjectURL(new Blob([RECORDER_WORKLET], { type: "application/javascript" }));
      await c.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
      workletLoaded = true;
    }
    if (gen !== openGeneration) return false;
    const wantedEffects: InputEffectsConfig = {
      enabled: state.inputEffectsEnabled,
      noiseSuppression: state.fxNoiseSuppression,
      echoCancellation: state.fxEchoCancellation,
      autoGainControl: state.fxAutoGainControl,
      voiceIsolation: state.fxVoiceIsolation,
    };
    // Captura limpia por defecto (sin eco, supresión de ruido, AGC ni aislamiento de voz), o según las opciones elegidas
    const requestStream = async (deviceId: string): Promise<MediaStream> => {
      try {
        return await navigator.mediaDevices.getUserMedia({
          audio: buildRawAudioConstraints({ deviceId: deviceId || undefined, strict: true, effects: wantedEffects }),
        });
      } catch (err) {
        const name = (err as { name?: string } | null)?.name;
        if (name === "NotAllowedError" || name === "SecurityError") throw err;
        return navigator.mediaDevices.getUserMedia({
          audio: buildRawAudioConstraints({ deviceId: deviceId || undefined, strict: false, effects: wantedEffects }),
        });
      }
    };
    let stream: MediaStream;
    try {
      stream = await requestStream(state.inputDeviceId);
    } catch (err) {
      const name = (err as { name?: string } | null)?.name;
      if (!state.inputDeviceId || name === "NotAllowedError" || name === "SecurityError") throw err;
      // El dispositivo guardado ya no existe: probar con el predeterminado
      state.inputDeviceId = "";
      stream = await requestStream("");
    }
    if (gen !== openGeneration) {
      stream.getTracks().forEach((t) => t.stop());
      return false;
    }
    const track = stream.getAudioTracks()[0];
    let settings = track.getSettings() as RawAudioTrackSettings;
    if (detectActiveInputEffects(settings, wantedEffects).length > 0 && typeof track.applyConstraints === "function") {
      try {
        await track.applyConstraints(buildRawAudioConstraints({ strict: false, effects: wantedEffects }));
        settings = track.getSettings() as RawAudioTrackSettings;
      } catch {
        // El navegador o SO no permitió desactivar algún efecto dinámicamente
      }
      if (gen !== openGeneration) {
        stream.getTracks().forEach((t) => t.stop());
        return false;
      }
    }
    const activeEffects = detectActiveInputEffects(settings, wantedEffects);
    if (activeEffects.length > 0) {
      ui.toast(
        `El sistema mantiene activos efectos de entrada (${activeEffects.join(", ")}). Desactiva las «Mejoras de audio» en Windows o usa el motor Nativo (ASIO / WASAPI).`,
        "warn"
      );
    }
    state.inputChannels = Math.max(1, Math.min(2, settings.channelCount ?? 1));
    state.inputSampleRate = c.sampleRate;
    state.inputLatencyMs = Math.round((settings.latency ?? 0.01) * 1000 * 10) / 10;
    if (settings.deviceId) state.inputDeviceId = settings.deviceId;

    const source = c.createMediaStreamSource(stream);
    const splitter = c.createChannelSplitter(2);
    source.connect(splitter);
    const merger = c.createChannelMerger(2);
    const mk = (ch: 0 | 1) => {
      const g = c.createGain();
      g.gain.value = dbToGain(state.inputGainDb);
      splitter.connect(g, state.inputChannels >= 2 ? ch : 0);
      const an = c.createAnalyser();
      an.fftSize = 2048;
      g.connect(an);
      g.connect(merger, 0, ch);
      const mon = c.createGain();
      mon.gain.value = 0;
      g.connect(mon);
      mon.connect(getBuses().monitor);
      return { g, an, mon };
    };
    const l = mk(0);
    const r = mk(1);
    const recorder = new AudioWorkletNode(c, "cover-recorder", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 2,
      channelCountMode: "explicit",
      outputChannelCount: [1],
    });
    merger.connect(recorder);
    const sink = c.createGain();
    sink.gain.value = 0;
    recorder.connect(sink);
    sink.connect(c.destination);
    recorder.port.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as { type: string; ctxTime?: number; channels?: Float32Array[] };
      if (msg.type === "chunk" && msg.channels && msg.ctxTime !== undefined) {
        recChunks.push({ ctxTime: msg.ctxTime, channels: msg.channels });
      } else if (msg.type === "stopped" && stopResolver) {
        stopResolver();
        stopResolver = null;
      }
    };

    track.addEventListener("ended", () => {
      ui.toast("La entrada de audio se desconectó.", "warn");
      void closeInput();
    });

    input = {
      stream,
      source,
      gains: [l.g, r.g],
      analysers: [l.an, r.an],
      monitors: [l.mon, r.mon],
      recorder,
    };
    state.inputOpen = true;
    applyMonitoring();
    await refreshInputDevices();
    return true;
  } catch (err) {
    ui.toast(`No se pudo abrir la entrada de audio: ${String(err)}`, "error");
    return false;
  } finally {
    state.inputOpening = false;
    ui.render();
  }
}

export async function closeInput(): Promise<void> {
  ++openGeneration;
  if (state.recording) await stopRecording();
  if (!input) return;
  input.stream.getTracks().forEach((t) => t.stop());
  input.source.disconnect();
  input.recorder.disconnect();
  input.monitors.forEach((m) => m.disconnect());
  input = null;
  state.inputOpen = false;
  state.tuner = null;
  state.livePitchMidi = null;
  state.levels = [0, 0];
  ui.render();
}

export async function reopenInput(): Promise<void> {
  if (!input) return;
  await closeInput();
  await openInput();
}

export function setInputGainDb(db: number): void {
  state.inputGainDb = db;
  if (input && audioCtx) {
    for (const g of input.gains) g.gain.setTargetAtTime(dbToGain(db), audioCtx.currentTime, 0.02);
  }
}

/** Activa el monitoreo por software de cada canal según las pistas que lo pidan. */
export function applyMonitoring(): void {
  if (!input || !audioCtx) return;
  const on: [boolean, boolean] = [false, false];
  for (const t of effectiveTracks()) {
    if (t.monitoring === "software") on[Math.min(1, t.inputChannelIndex)] = true;
  }
  input.monitors.forEach((m, ch) => m.gain.setTargetAtTime(on[ch] ? 1 : 0, audioCtx!.currentTime, 0.01));
}

function guitarChannel(): 0 | 1 {
  const g = state.tracks.find((t) => t.role === "guitar");
  return (g && g.inputChannelIndex >= 1 ? 1 : 0) as 0 | 1;
}

/** Lee medidores y afinador; se llama en cada frame. */
export function pollInput(nowMs: number): void {
  if (!input || !audioCtx) return;
  for (const ch of [0, 1] as const) {
    input.analysers[ch].getFloatTimeDomainData(meterBuf);
    let peak = 0;
    for (let i = 0; i < meterBuf.length; i += 1) {
      const a = Math.abs(meterBuf[i]);
      if (a > peak) peak = a;
    }
    // Caída suave tipo PPM
    state.levels[ch] = Math.max(peak, state.levels[ch] * 0.9);
    if (peak >= 0.985) state.clipUntil[ch] = nowMs + 1500;
  }

  input.analysers[guitarChannel()].getFloatTimeDomainData(meterBuf);
  const est = detectPitchYin(meterBuf, audioCtx.sampleRate);
  if (est && est.clarity > 0.8) {
    const smooth = smoother.push(freqToMidi(est.freqHz, state.a4Hz));
    if (smooth !== null) {
      const freq = state.a4Hz * Math.pow(2, (smooth - 69) / 12);
      state.tuner = tunerReading(freq, state.tuning, state.a4Hz);
      state.livePitchMidi = smooth;
    }
  } else {
    smoother.push(null);
    state.livePitchMidi = null;
    // La lectura del afinador se mantiene un instante para poder leerla
  }
}

// ————————————————————————————————————————————————————————————————
// Grabación
// ————————————————————————————————————————————————————————————————

export async function startRecording(): Promise<void> {
  if (state.recording) return;
  const armed = effectiveTracks().filter((t) => t.armed);
  if (armed.length === 0) {
    ui.toast("No hay pistas armadas para grabar. Arma la pista de Guitarra.", "warn");
    return;
  }
  if (!(await openInput()) || !input) return;
  if (Math.abs(state.speed - 1) > 0.001) {
    ui.toast("Las tomas se graban a velocidad 1x para que encajen con la canción. Volviendo a 1x…", "info");
    if (!(await applyPractice(state.transpose, 1))) return;
  }

  const c = getCtx();
  const punchAt = state.loopEnabled && hasValidLoop() ? state.loopStartSec : getSongTime(false);
  const startAt = Math.max(0, punchAt - state.prerollSec);
  if (state.playing) stopTransport(startAt);

  const leadIn = 0.15;
  const clicks = countInClicks(bpm(), state.countInBars);
  const countInSec = clicks.length * beatLengthSec(bpm());
  const when = c.currentTime + leadIn + countInSec;
  for (const click of clicks) scheduleClick(c.currentTime + leadIn + click.atSec, click.downbeat);

  recChunks = [];
  input.recorder.port.postMessage({ cmd: "start" });
  state.recording = true;
  state.punchInSec = punchAt;
  state.countInUntilCtx = when;
  startPlayback(startAt, { when });
}

export async function stopRecording(): Promise<void> {
  if (!state.recording || !input || !audioCtx) return;
  const c = audioCtx;
  const stopCtx = c.currentTime;
  const segments = [...state.segments];
  await new Promise<void>((resolve) => {
    stopResolver = resolve;
    input!.recorder.port.postMessage({ cmd: "stop" });
    setTimeout(resolve, 800);
  });
  state.recording = false;
  stopTransport();

  const assembled = assemblePasses(recChunks, segments, c.sampleRate, totalLatencySec(), stopCtx);
  recChunks = [];
  // El pre-roll solo sirve de entrada: cada toma empieza en el punto de pinchado
  const passes = assembled
    .map((pass) => {
      const skip = Math.round((state.punchInSec - pass.songStartSec) * c.sampleRate);
      if (skip <= 0) return pass;
      return { songStartSec: state.punchInSec, channels: pass.channels.map((ch) => ch.subarray(skip)) };
    })
    .filter((pass) => pass.channels[0].length >= 0.5 * c.sampleRate);
  if (passes.length === 0) {
    ui.toast("Toma demasiado corta: no se guardó nada.", "warn");
    return;
  }

  const armed = effectiveTracks().filter((t) => t.armed);
  const created: RecordedTake[] = [];
  for (const pass of passes) {
    for (const track of armed) {
      const data = pass.channels[Math.min(pass.channels.length - 1, track.inputChannelIndex)];
      const buffer = c.createBuffer(1, data.length, c.sampleRate);
      buffer.getChannelData(0).set(data);
      const peak = peakAbs([data]);
      const count = state.takes.filter((t) => t.trackId === track.trackId).length + created.filter((t) => t.trackId === track.trackId).length + 1;
      created.push({
        id: `take_${Date.now()}_${created.length}`,
        trackId: track.trackId,
        name: `${track.trackName} #${count}`,
        startSec: pass.songStartSec,
        buffer,
        durationSec: buffer.duration,
        peakDb: peak > 0 ? Math.round(20 * Math.log10(peak) * 10) / 10 : -120,
        peaks: computePeaks(data, 600),
        muted: false,
        starred: false,
        volume: 1,
        exported: false,
      });
    }
  }

  // Comping simple: la toma nueva queda activa y silencia las anteriores que se solapan en la misma pista
  for (const take of created) {
    const end = take.startSec + take.durationSec;
    for (const old of [...state.takes, ...created]) {
      if (old === take || old.trackId !== take.trackId || old.muted) continue;
      const oldEnd = old.startSec + old.durationSec;
      const overlaps = old.startSec < end && take.startSec < oldEnd;
      const isOlder = state.takes.includes(old) || created.indexOf(old) < created.indexOf(take);
      if (overlaps && isOlder) old.muted = true;
    }
  }
  state.takes.push(...created);
  state.selectedTakeId = created[created.length - 1]?.id ?? state.selectedTakeId;
  const clipped = created.some((t) => t.peakDb >= -0.1);
  const clipWarn = clipped ? " ⚠ Hubo clipping: baja la ganancia de entrada." : "";
  ui.toast(
    passes.length > 1
      ? `${passes.length} pasadas del loop guardadas como tomas (la última queda activa).${clipWarn}`
      : `Toma guardada en ${fmtTime(passes[0].songStartSec)} (latencia compensada ${Math.round(totalLatencySec() * 1000)} ms).${clipWarn}`,
    clipWarn ? "warn" : "ok"
  );
  ui.render();
}

export function toggleRecording(): void {
  if (state.recording) void stopRecording();
  else void startRecording();
}

export function hasUnexportedTakes(): boolean {
  return state.takes.some((t) => !t.exported);
}

// ————————————————————————————————————————————————————————————————
// Exportación
// ————————————————————————————————————————————————————————————————

export async function downloadTake(take: RecordedTake): Promise<void> {
  if (!take.buffer) return;
  const wav = encodeWav([take.buffer.getChannelData(0)], take.buffer.sampleRate, 24);
  const safeName = take.name.replace(/[^\p{L}\p{N} _#-]+/gu, "_").replace(/\s+/g, "_");
  downloadBlob(new Blob([wav], { type: "audio/wav" }), `${baseName()}_${safeName}_${fmtTime(take.startSec).replace(":", "m")}s.wav`);
  take.exported = true;
}

/**
 * Renderiza offline la mezcla final o el stem de guitarra (alineado desde 0:00, listo para un DAW).
 */
export async function exportMix(kind: "mix" | "guitar" | "takes", normalize = true): Promise<void> {
  if (kind === "takes") {
    const list = state.takes.filter((t) => t.buffer);
    for (const take of list) await downloadTake(take);
    ui.toast(list.length ? `${list.length} tomas descargadas (WAV 24-bit).` : "No hay tomas para descargar.", list.length ? "ok" : "warn");
    return;
  }
  const takes = audibleTakes().filter((t) => kind === "mix" || state.tracks.find((x) => x.trackId === t.trackId)?.role === "guitar");
  if (takes.length === 0) {
    ui.toast("No hay tomas activas para exportar.", "warn");
    return;
  }
  const c = getCtx();
  const sr = c.sampleRate;
  ui.toast(kind === "mix" ? "Renderizando mezcla final…" : "Renderizando stem de guitarra…", "info");
  try {
    let backing: AudioBuffer | null = null;
    if (kind === "mix" && originalBuffer) backing = await loadPracticeBuffer(state.transpose, 1, "original");
    const takesEnd = takes.reduce((m, t) => Math.max(m, t.startSec + t.durationSec), 0);
    const length = Math.max(backing?.duration ?? 0, takesEnd) + 0.5;
    const off = new OfflineAudioContext(2, Math.ceil(length * sr), sr);
    if (backing) {
      const src = off.createBufferSource();
      src.buffer = backing;
      const g = off.createGain();
      g.gain.value = state.backingVolume;
      src.connect(g);
      g.connect(off.destination);
      src.start(0);
    }
    for (const take of takes) {
      if (!take.buffer) continue;
      const src = off.createBufferSource();
      src.buffer = take.buffer;
      const g = off.createGain();
      g.gain.value = take.volume;
      src.connect(g);
      g.connect(off.destination);
      src.start(take.startSec);
    }
    const rendered = await off.startRendering();
    const chans = [rendered.getChannelData(0), rendered.getChannelData(1)];
    const peak = peakAbs(chans);
    if (normalize && peak > 0.891) {
      // Normaliza a -1 dBFS para no clipear al sumar pista + tomas
      const k = 0.891 / peak;
      for (const ch of chans) for (let i = 0; i < ch.length; i += 1) ch[i] *= k;
    }
    const wav = encodeWav(chans, sr, 24);
    const suffix = kind === "mix" ? "mezcla" : "stem_guitarra";
    downloadBlob(new Blob([wav], { type: "audio/wav" }), `${baseName()}_${suffix}.wav`);
    for (const t of takes) t.exported = true;
    ui.toast(
      `Exportado WAV 24-bit (${fmtTime(length)}${normalize && peak > 0.891 ? ", normalizado a -1 dBFS" : ""}).`,
      "ok"
    );
  } catch (err) {
    ui.toast(`Error exportando: ${String(err)}`, "error");
  }
}

// ————————————————————————————————————————————————————————————————
// Calibración de latencia por loopback (salida → entrada)
// ————————————————————————————————————————————————————————————————

/**
 * Reproduce 8 clics y localiza su llegada en la entrada. La mediana del retardo es la latencia
 * ida y vuelta real del sistema, que se aplica como ajuste fino sobre la estimación automática.
 */
export async function calibrateLatency(): Promise<void> {
  if (state.playing || state.recording) {
    ui.toast("Detén la reproducción antes de calibrar.", "warn");
    return;
  }
  if (!(await openInput()) || !input) return;
  const c = getCtx();
  const clickTimes: number[] = [];
  const t0 = c.currentTime + 0.3;
  for (let i = 0; i < 8; i += 1) {
    const at = t0 + i * 0.4;
    clickTimes.push(at);
    const osc = c.createOscillator();
    const g = c.createGain();
    osc.frequency.value = 2000;
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(1, at + 0.001);
    g.gain.exponentialRampToValueAtTime(0.0001, at + 0.02);
    osc.connect(g);
    g.connect(c.destination);
    osc.start(at);
    osc.stop(at + 0.03);
  }
  ui.toast("Calibrando: deja que la entrada escuche los 8 clics (cable salida→entrada o micro junto al altavoz)…", "info");
  recChunks = [];
  input.recorder.port.postMessage({ cmd: "start" });
  await new Promise((r) => setTimeout(r, (t0 - c.currentTime + 8 * 0.4 + 0.4) * 1000));
  await new Promise<void>((resolve) => {
    stopResolver = resolve;
    input!.recorder.port.postMessage({ cmd: "stop" });
    setTimeout(resolve, 800);
  });
  const chunks = recChunks;
  recChunks = [];

  const sr = c.sampleRate;
  let globalPeak = 0;
  for (const ch of chunks) globalPeak = Math.max(globalPeak, peakAbs(ch.channels));
  const threshold = Math.max(0.02, globalPeak * 0.35);
  const delays: number[] = [];
  for (const tc of clickTimes) {
    let found: number | null = null;
    for (const ch of chunks) {
      const frames = ch.channels[0].length;
      const chunkEnd = ch.ctxTime + frames / sr;
      if (chunkEnd < tc || ch.ctxTime > tc + 0.35) continue;
      for (let i = Math.max(0, Math.floor((tc - ch.ctxTime) * sr)); i < frames; i += 1) {
        const t = ch.ctxTime + i / sr;
        if (t > tc + 0.35) break;
        if (Math.abs(ch.channels[0][i]) >= threshold || Math.abs(ch.channels[1][i]) >= threshold) {
          found = t - tc;
          break;
        }
      }
      if (found !== null) break;
    }
    if (found !== null) delays.push(found);
  }
  delays.sort((a, b) => a - b);
  if (globalPeak < 0.02 || delays.length < 5 || delays[delays.length - 2] - delays[1] > 0.006) {
    ui.toast(
      "No se detectaron los clics de forma estable. Sube el volumen o conecta la salida a la entrada y repite.",
      "warn"
    );
    return;
  }
  const measuredMs = delays[Math.floor(delays.length / 2)] * 1000;
  state.latencyManualMs = Math.round(measuredMs - autoLatencyMs());
  state.latencyCalibrated = true;
  ui.toast(`Latencia ida y vuelta medida: ${measuredMs.toFixed(1)} ms. Las nuevas tomas se alinean con este valor.`, "ok");
  ui.render();
}

// ————————————————————————————————————————————————————————————————
// Canción y adaptador de la interfaz común
// ————————————————————————————————————————————————————————————————

async function loadSong(_file: File, bytes: ArrayBuffer): Promise<void> {
  stopTransport(0);
  clearPracticeCache();
  let decoded: AudioBuffer;
  try {
    decoded = await getCtx().decodeAudioData(bytes.slice(0));
  } catch {
    // El navegador no sabe decodificar este formato (p. ej. MP3 en Chromium de código abierto):
    // se usa la versión que el servidor ya decodificó con ffmpeg
    if (!state.trackHash) throw new Error("El navegador no puede decodificar este audio.");
    decoded = await getCtx().decodeAudioData(await fetchPracticeAudio(state.trackHash, 0, 1, "original"));
  }
  originalBuffer = decoded;
  activeBuffer = decoded;
}

function unloadSong(): void {
  stopTransport(0);
  clearPracticeCache();
  originalBuffer = null;
  activeBuffer = null;
}

function setKaraoke(on: boolean): void {
  state.karaokeReduce = on;
  refreshPlayback();
}

function countInBeatsLeft(): number {
  if (!isCountingIn() || !audioCtx) return 0;
  return Math.max(1, Math.ceil((state.countInUntilCtx - audioCtx.currentTime) / beatLengthSec(bpm())));
}

function deleteTake(take: RecordedTake): void {
  state.takes = state.takes.filter((t) => t !== take);
  if (state.soloTakeId === take.id) state.soloTakeId = null;
  if (state.selectedTakeId === take.id) state.selectedTakeId = null;
  refreshPlayback();
}

export const webEngine: StudioEngine = {
  kind: "web",
  loadSong,
  unloadSong,
  applyPractice,
  clearPracticeCache,
  setBackingVolume,
  setKaraoke,
  getSongTime,
  isCountingIn,
  countInBeatsLeft,
  togglePlay,
  stopTransport,
  seekTo,
  hasValidLoop,
  refreshPlayback,
  setMetronomeVolume,
  refreshInputDevices,
  openInput,
  closeInput,
  reopenInput,
  setInputGainDb,
  setMonitorVolume,
  applyMonitoring,
  pollInput,
  autoLatencyMs,
  calibrateLatency,
  toggleRecording,
  hasUnexportedTakes,
  downloadTake,
  deleteTake,
  exportMix,
};
