import { getTuningOpenMidis, midiToName, type GuitarTuningId } from "./guitarTab.js";

export interface PitchEstimate {
  freqHz: number;
  /** 0..1, 1 = periodicidad perfecta. */
  clarity: number;
  rms: number;
}

export interface PitchDetectOptions {
  minFreqHz?: number;
  maxFreqHz?: number;
  /** Umbral YIN (más bajo = más estricto). */
  threshold?: number;
  /** RMS mínimo para considerar que hay señal. */
  minRms?: number;
}

/**
 * Detector de frecuencia fundamental YIN (de Cheveigné & Kawahara) con interpolación parabólica.
 * Robusto ante armónicos fuertes de guitarra eléctrica (evita saltos de octava del autocorrelador simple).
 */
export function detectPitchYin(
  buf: Float32Array,
  sampleRate: number,
  opts: PitchDetectOptions = {}
): PitchEstimate | null {
  const minFreq = opts.minFreqHz ?? 60; // Por debajo de D2 en Drop C/Drop D
  const maxFreq = opts.maxFreqHz ?? 1400;
  const threshold = opts.threshold ?? 0.12;
  const minRms = opts.minRms ?? 0.008;

  let rms = 0;
  for (let i = 0; i < buf.length; i += 1) rms += buf[i] * buf[i];
  rms = Math.sqrt(rms / buf.length);
  if (rms < minRms) return null;

  const maxLag = Math.min(Math.floor(sampleRate / minFreq), Math.floor(buf.length / 2));
  const minLag = Math.max(2, Math.floor(sampleRate / maxFreq));
  const win = buf.length - maxLag;
  if (win <= 0 || maxLag <= minLag) return null;

  // Función de diferencia + diferencia normalizada acumulada (CMNDF)
  const cmndf = new Float32Array(maxLag + 1);
  cmndf[0] = 1;
  let running = 0;
  for (let lag = 1; lag <= maxLag; lag += 1) {
    let sum = 0;
    for (let i = 0; i < win; i += 1) {
      const d = buf[i] - buf[i + lag];
      sum += d * d;
    }
    running += sum;
    cmndf[lag] = running > 0 ? (sum * lag) / running : 1;
  }

  let tau = -1;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    if (cmndf[lag] < threshold) {
      while (lag + 1 <= maxLag && cmndf[lag + 1] < cmndf[lag]) lag += 1;
      tau = lag;
      break;
    }
  }
  if (tau === -1) return null;

  // Interpolación parabólica para precisión sub-muestra (importante para centésimas en graves)
  let betterTau = tau;
  if (tau > 1 && tau < maxLag) {
    const s0 = cmndf[tau - 1];
    const s1 = cmndf[tau];
    const s2 = cmndf[tau + 1];
    const denom = 2 * (2 * s1 - s2 - s0);
    if (Math.abs(denom) > 1e-12) betterTau = tau + (s2 - s0) / denom;
  }

  return { freqHz: sampleRate / betterTau, clarity: Math.max(0, 1 - cmndf[tau]), rms };
}

export function freqToMidi(freqHz: number, a4Hz = 440): number {
  return 69 + 12 * Math.log2(freqHz / a4Hz);
}

export function midiToFreq(midi: number, a4Hz = 440): number {
  return a4Hz * Math.pow(2, (midi - 69) / 12);
}

export interface TunerReading {
  freqHz: number;
  midi: number;
  noteName: string;
  /** Desviación respecto a la nota cromática más cercana (-50..+50). */
  cents: number;
  /** Cuerda al aire más cercana en la afinación activa (0 = 6ta grave). */
  stringIdx: number;
  stringNoteName: string;
  /** Desviación respecto a esa cuerda al aire (para afinar cuerda por cuerda). */
  stringCents: number;
}

export function tunerReading(freqHz: number, tuning: GuitarTuningId, a4Hz = 440): TunerReading {
  const midi = freqToMidi(freqHz, a4Hz);
  const nearest = Math.round(midi);
  const opens = getTuningOpenMidis(tuning);
  let stringIdx = 0;
  let bestDist = Number.POSITIVE_INFINITY;
  opens.forEach((open, idx) => {
    const dist = Math.abs(midi - open);
    if (dist < bestDist) {
      bestDist = dist;
      stringIdx = idx;
    }
  });
  return {
    freqHz,
    midi,
    noteName: midiToName(nearest),
    cents: Math.round((midi - nearest) * 100),
    stringIdx,
    stringNoteName: midiToName(opens[stringIdx]),
    stringCents: Math.round((midi - opens[stringIdx]) * 100),
  };
}

/** Suavizado por mediana de las últimas N lecturas: la aguja no tiembla con el ataque de la púa. */
export class PitchSmoother {
  private history: number[] = [];

  constructor(private readonly size = 5) {}

  push(midi: number | null): number | null {
    if (midi === null) {
      this.history = [];
      return null;
    }
    // Un salto mayor a un semitono reinicia la ventana (nota nueva)
    const last = this.history[this.history.length - 1];
    if (last !== undefined && Math.abs(last - midi) > 1) this.history = [];
    this.history.push(midi);
    if (this.history.length > this.size) this.history.shift();
    const sorted = [...this.history].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  }
}
