export interface BeatTick {
  /** Tiempo en segundos de canción. */
  timeSec: number;
  /** Índice absoluto del pulso respecto al primer tiempo fuerte. */
  index: number;
  downbeat: boolean;
}

export function beatLengthSec(bpm: number): number {
  return 60 / Math.max(20, Math.min(300, bpm || 120));
}

/** Pulsos de la rejilla cuyo tiempo cae en [fromSec, toSec). */
export function beatsInRange(
  fromSec: number,
  toSec: number,
  bpm: number,
  offsetSec: number,
  beatsPerBar = 4
): BeatTick[] {
  const len = beatLengthSec(bpm);
  const first = Math.ceil((fromSec - offsetSec) / len - 1e-9);
  const ticks: BeatTick[] = [];
  for (let i = first; offsetSec + i * len < toSec; i += 1) {
    ticks.push({
      timeSec: offsetSec + i * len,
      index: i,
      downbeat: ((i % beatsPerBar) + beatsPerBar) % beatsPerBar === 0,
    });
  }
  return ticks;
}

/** Posición dentro del compás (0..beatsPerBar-1) del pulso que suena en `timeSec`. */
export function beatInBar(timeSec: number, bpm: number, offsetSec: number, beatsPerBar = 4): number {
  const idx = Math.floor((timeSec - offsetSec) / beatLengthSec(bpm));
  return ((idx % beatsPerBar) + beatsPerBar) % beatsPerBar;
}

/**
 * Tiempos relativos (s) de los clics de cuenta previa. El último clic cae un pulso antes del arranque,
 * así la canción entra exactamente en el siguiente tiempo.
 */
export function countInClicks(bpm: number, bars: number, beatsPerBar = 4): Array<{ atSec: number; downbeat: boolean }> {
  const len = beatLengthSec(bpm);
  const total = Math.max(0, Math.round(bars * beatsPerBar));
  return Array.from({ length: total }, (_, i) => ({ atSec: i * len, downbeat: i % beatsPerBar === 0 }));
}

/** Ajusta el desfase de la rejilla para que `timeSec` sea un tiempo 1 (fijar compás "aquí"). */
export function offsetForDownbeatAt(timeSec: number, bpm: number, beatsPerBar = 4): number {
  const bar = beatLengthSec(bpm) * beatsPerBar;
  return ((timeSec % bar) + bar) % bar;
}
