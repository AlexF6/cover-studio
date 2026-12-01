/**
 * Micro-interacciones inmersivas: impulsos visuales compartidos (orbe + niebla)
 * y micro-sonidos táctiles Web Audio (solo tras el primer gesto del usuario).
 */

export interface OrbImpulse {
  /** Coordenadas normalizadas [-1, 1] dentro del orbe (0,0 = centro). */
  nx: number;
  ny: number;
  strength: number;
  at: number;
}

type ImpulseListener = (imp: OrbImpulse) => void;
const listeners = new Set<ImpulseListener>();

let sfxCtx: AudioContext | null = null;
let unlocked = false;

function ensureSfxCtx(fromClick = false): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (fromClick) unlocked = true;
  if (!unlocked) return null;
  if (!sfxCtx) {
    const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    sfxCtx = new Ctor();
  }
  if (sfxCtx.state === "suspended") void sfxCtx.resume();
  return sfxCtx;
}

/** Tick metálico ultra sutil al pasar el cursor por una píldora o enlace. */
export function playHoverTick(pitchHz = 680): void {
  const ctx = ensureSfxCtx(false);
  if (!ctx || ctx.state !== "running") return;
  const now = ctx.currentTime;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(pitchHz, now);
  osc.frequency.exponentialRampToValueAtTime(pitchHz * 1.24, now + 0.032);
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(0.018, now + 0.004);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.042);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + 0.05);
}

/** Pulso armónico suave al hacer clic en un botón o en el orbe. */
export function playClickPulse(freqHz = 330): void {
  const ctx = ensureSfxCtx(true);
  if (!ctx) return;
  const now = ctx.currentTime;
  for (const [mult, vol, dur] of [
    [1, 0.038, 0.16],
    [1.5, 0.018, 0.11],
  ] as const) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(freqHz * mult, now);
    osc.frequency.exponentialRampToValueAtTime(freqHz * mult * 0.96, now + dur);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(vol, now + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + dur + 0.02);
  }
}

/** Barrido armónico suave para transiciones entre pantallas (sin cortes bruscos). */
export function playTransitionSwell(direction: "enter" | "back" = "enter"): void {
  const ctx = ensureSfxCtx(false);
  if (!ctx || ctx.state !== "running") return;
  const now = ctx.currentTime;
  const startHz = direction === "enter" ? 196 : 293.66;
  const endHz = direction === "enter" ? 293.66 : 196;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(startHz, now);
  osc.frequency.exponentialRampToValueAtTime(endHz, now + 0.34);
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(0.022, now + 0.08);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.38);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + 0.42);
}

/** Lanza una onda expansiva hacia el orbe halftone y la niebla volumétrica. */
export function emitOrbImpulse(nx = 0, ny = 0, strength = 1): void {
  const imp: OrbImpulse = { nx, ny, strength, at: performance.now() };
  listeners.forEach((fn) => fn(imp));
}

export function subscribeOrbImpulse(fn: ImpulseListener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
