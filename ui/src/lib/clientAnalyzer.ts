import { detectPitchYin, freqToMidi } from "./pitchDetect.js";
import { computePeaks } from "./wavEncode.js";

/** Duración máxima (segundos) que se recorta y analiza en el navegador en modo demo. */
export const DEMO_CLIP_MAX_SEC = 45;

export interface ClientChordSegment {
  startSec: number;
  endSec: number;
  chord: string;
  confidence: number;
}

export interface ClientNoteEvent {
  startSec: number;
  endSec: number;
  midi: number;
  noteName: string;
  confidence: number;
}

export interface ClientAnalysisResult {
  durationSec: number;
  sampleRateHz: number;
  bpm: number;
  detectedKey: string;
  waveformPeaks: number[];
  chords: ClientChordSegment[];
  notes: ClientNoteEvent[];
  wasClipped: boolean;
  originalDurationSec: number;
}

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] as const;

// Perfiles Krumhansl-Schmuckler para detección de tonalidad
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

interface ChordTemplate {
  name: string;
  vec: Float32Array;
}

const CHORD_TEMPLATES: ChordTemplate[] = (() => {
  const out: ChordTemplate[] = [];
  const make = (root: number, intervals: Array<[number, number]>, suffix: string) => {
    const v = new Float32Array(12);
    for (const [semi, w] of intervals) v[(root + semi) % 12] = w;
    let norm = 0;
    for (let i = 0; i < 12; i += 1) norm += v[i] * v[i];
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < 12; i += 1) v[i] /= norm;
    out.push({ name: `${NOTE_NAMES[root]}${suffix}`, vec: v });
  };
  for (let r = 0; r < 12; r += 1) {
    make(r, [[0, 1.0], [4, 0.85], [7, 0.9]], "");
    make(r, [[0, 1.0], [3, 0.85], [7, 0.9]], "m");
    make(r, [[0, 1.0], [4, 0.78], [7, 0.85], [10, 0.65]], "7");
    make(r, [[0, 1.0], [3, 0.78], [7, 0.85], [10, 0.65]], "m7");
  }
  return out;
})();

function midiToNoteName(midi: number): string {
  const oct = Math.floor(midi / 12) - 1;
  return `${NOTE_NAMES[((midi % 12) + 12) % 12]}${oct}`;
}

/** FFT radix-2 in-place (re, im de longitud potencia de 2). */
function fftInPlace(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let tmp = re[i]; re[i] = re[j]; re[j] = tmp;
      tmp = im[i]; im[i] = im[j]; im[j] = tmp;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let j = 0; j < half; j += 1) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * curRe - im[i + j + half] * curIm;
        const vIm = re[i + j + half] * curIm + im[i + j + half] * curRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

function downsampleMono(samples: Float32Array, srcSr: number, dstSr: number): { data: Float32Array; sr: number } {
  if (srcSr <= dstSr) return { data: samples, sr: srcSr };
  const ratio = srcSr / dstSr;
  const len = Math.floor(samples.length / ratio);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    const start = Math.floor(i * ratio);
    const end = Math.min(samples.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let k = start; k < end; k += 1) sum += samples[k];
    out[i] = sum / (end - start);
  }
  return { data: out, sr: dstSr };
}

function estimateBpm(mono: Float32Array, sr: number): number {
  const hop = Math.max(128, Math.round(sr * 0.02)); // 50 fps
  const nFrames = Math.floor(mono.length / hop);
  if (nFrames < 40) return 120;
  const env = new Float32Array(nFrames);
  let prev = 0;
  for (let f = 0; f < nFrames; f += 1) {
    let e = 0;
    const base = f * hop;
    for (let k = 0; k < hop; k += 1) e += mono[base + k] * mono[base + k];
    const rms = Math.sqrt(e / hop);
    env[f] = Math.max(0, rms - prev);
    prev = rms * 0.85 + prev * 0.15;
  }
  const fps = sr / hop;
  const minLag = Math.max(4, Math.floor((60 / 176) * fps));
  const maxLag = Math.min(nFrames >> 1, Math.ceil((60 / 68) * fps));
  let bestLag = Math.round((60 / 120) * fps);
  let bestScore = -1;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let score = 0;
    const limit = nFrames - lag;
    for (let i = 0; i < limit; i += 1) score += env[i] * env[i + lag];
    // Sesgo suave hacia rango típico pop/rock (90..145 BPM)
    const bpmCand = (60 * fps) / lag;
    const prior = 1 - Math.abs(bpmCand - 116) / 160;
    const weighted = (score / Math.max(1, limit)) * Math.max(0.5, prior);
    if (weighted > bestScore) {
      bestScore = weighted;
      bestLag = lag;
    }
  }
  return Math.round(((60 * fps) / bestLag) * 10) / 10;
}

function detectKeyFromChroma(globalChroma: Float32Array): string {
  let mean = 0;
  for (let i = 0; i < 12; i += 1) mean += globalChroma[i];
  mean /= 12;
  if (mean <= 1e-6) return "C";

  const corr = (profile: number[], shift: number): number => {
    let pm = 0;
    for (let i = 0; i < 12; i += 1) pm += profile[i];
    pm /= 12;
    let num = 0;
    let denA = 0;
    let denB = 0;
    for (let i = 0; i < 12; i += 1) {
      const a = globalChroma[(i + shift) % 12] - mean;
      const b = profile[i] - pm;
      num += a * b;
      denA += a * a;
      denB += b * b;
    }
    return denA > 0 && denB > 0 ? num / Math.sqrt(denA * denB) : -1;
  };

  let bestKey = "C";
  let bestVal = -Infinity;
  for (let r = 0; r < 12; r += 1) {
    const maj = corr(MAJOR_PROFILE, r);
    if (maj > bestVal) {
      bestVal = maj;
      bestKey = NOTE_NAMES[r];
    }
    const min = corr(MINOR_PROFILE, r);
    if (min > bestVal) {
      bestVal = min;
      bestKey = `${NOTE_NAMES[r]}m`;
    }
  }
  return bestKey;
}

function matchChord(chroma: Float32Array): { chord: string; confidence: number } {
  let norm = 0;
  for (let i = 0; i < 12; i += 1) norm += chroma[i] * chroma[i];
  norm = Math.sqrt(norm);
  if (norm < 1e-5) return { chord: "", confidence: 0 };

  let bestName = "C";
  let bestScore = -1;
  for (const tpl of CHORD_TEMPLATES) {
    let dot = 0;
    for (let i = 0; i < 12; i += 1) dot += (chroma[i] / norm) * tpl.vec[i];
    if (dot > bestScore) {
      bestScore = dot;
      bestName = tpl.name;
    }
  }
  return { chord: bestName, confidence: Math.max(0, Math.min(1, bestScore)) };
}

const yieldPaint = (minMs = 0) =>
  new Promise<void>((resolve) => {
    if (typeof requestAnimationFrame !== "function") {
      setTimeout(resolve, 0);
      return;
    }
    const start = performance.now();
    const waitFrame = () => {
      requestAnimationFrame(() => {
        if (performance.now() - start >= minMs) resolve();
        else waitFrame();
      });
    };
    requestAnimationFrame(waitFrame);
  });

/**
 * Analiza un recorte de audio mono (hasta `DEMO_CLIP_MAX_SEC` s) directamente en el navegador:
 * forma de onda, tempo (BPM), tonalidad, progresión de acordes (cromagrama FFT) y notas (YIN).
 */
export async function analyzeMonoClient(
  mono: Float32Array,
  sampleRateHz: number,
  onProgress?: (stage: string, progress: number) => void
): Promise<ClientAnalysisResult> {
  const originalDurationSec = mono.length / sampleRateHz;
  const maxSamples = Math.min(mono.length, Math.round(DEMO_CLIP_MAX_SEC * sampleRateHz));
  const wasClipped = mono.length > maxSamples;
  const clip = wasClipped ? mono.subarray(0, maxSamples) : mono;
  const durationSec = Math.round((clip.length / sampleRateHz) * 1000) / 1000;

  onProgress?.(`Recortando audio a los primeros ${Math.round(durationSec)} s…`, 0.16);
  await yieldPaint(140);

  const waveformPeaks = computePeaks(clip, 320);
  const { data: ds, sr } = downsampleMono(clip, sampleRateHz, 11025);

  onProgress?.("Detectando tempo (BPM) y pulso…", 0.32);
  await yieldPaint(140);
  const bpm = estimateBpm(ds, sr);

  // Cromagrama por ventanas FFT de 2048 muestras (~0.185 s) para acordes y tonalidad
  onProgress?.("Extrayendo acordes del recorte…", 0.46);
  await yieldPaint(120);

  const winSize = 2048;
  const hopSize = 2048; // ~0.185 s por paso
  const hann = new Float32Array(winSize);
  for (let i = 0; i < winSize; i += 1) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (winSize - 1)));
  }

  // Mapa precalculado de bin FFT -> clase de nota (0..11) entre 65 Hz y 1975 Hz
  const binNote = new Int8Array(winSize >> 1).fill(-1);
  const binWeight = new Float32Array(winSize >> 1);
  for (let k = 1; k < winSize >> 1; k += 1) {
    const freq = (k * sr) / winSize;
    if (freq < 65 || freq > 1975) continue;
    const midi = 69 + 12 * Math.log2(freq / 440);
    binNote[k] = ((Math.round(midi) % 12) + 12) % 12;
    // Peso ligeramente mayor en el rango medio de guitarra (110..660 Hz)
    binWeight[k] = freq >= 110 && freq <= 660 ? 1.25 : 0.85;
  }

  const totalFrames = Math.max(1, Math.floor((ds.length - winSize) / hopSize) + 1);
  const chromas: Float32Array[] = [];
  const globalChroma = new Float32Array(12);
  const re = new Float32Array(winSize);
  const im = new Float32Array(winSize);

  for (let f = 0; f < totalFrames; f += 1) {
    const start = f * hopSize;
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < winSize; i += 1) {
      re[i] = (ds[start + i] ?? 0) * hann[i];
    }
    fftInPlace(re, im);
    const ch = new Float32Array(12);
    for (let k = 1; k < winSize >> 1; k += 1) {
      const n = binNote[k];
      if (n < 0) continue;
      const mag = Math.hypot(re[k], im[k]) * binWeight[k];
      ch[n] += mag;
    }
    for (let i = 0; i < 12; i += 1) globalChroma[i] += ch[i];
    chromas.push(ch);

    if (f % 30 === 29) {
      onProgress?.("Extrayendo acordes del recorte…", 0.46 + (f / totalFrames) * 0.28);
      await yieldPaint(0);
    }
  }

  const detectedKey = detectKeyFromChroma(globalChroma);

  // Suavizado temporal (ventana de 4 frames ≈ 0.74 s) + fusión de acordes consecutivos
  const frameSec = hopSize / sr;
  const rawChords: ClientChordSegment[] = [];
  for (let f = 0; f < chromas.length; f += 1) {
    const avg = new Float32Array(12);
    const lo = Math.max(0, f - 2);
    const hi = Math.min(chromas.length - 1, f + 2);
    for (let k = lo; k <= hi; k += 1) {
      for (let b = 0; b < 12; b += 1) avg[b] += chromas[k][b];
    }
    const { chord, confidence } = matchChord(avg);
    if (!chord) continue;
    const t0 = Math.round(f * frameSec * 1000) / 1000;
    const t1 = Math.min(durationSec, Math.round((f + 1) * frameSec * 1000) / 1000);
    const prev = rawChords[rawChords.length - 1];
    if (prev && prev.chord === chord) {
      prev.endSec = t1;
      prev.confidence = Math.round(((prev.confidence + confidence) * 0.5) * 1000) / 1000;
    } else {
      rawChords.push({ startSec: t0, endSec: t1, chord, confidence: Math.round(confidence * 1000) / 1000 });
    }
  }
  // Filtra micro-segmentos espurios (< 0.35 s) fundiéndolos con el acorde vecino
  const chords: ClientChordSegment[] = [];
  for (const seg of rawChords) {
    const prev = chords[chords.length - 1];
    if (prev && seg.endSec - seg.startSec < 0.35) {
      prev.endSec = seg.endSec;
    } else if (prev && prev.chord === seg.chord) {
      prev.endSec = seg.endSec;
    } else {
      chords.push({ ...seg });
    }
  }

  // Notas / melodía para tablatura usando YIN en el recorte
  onProgress?.("Transcribiendo notas para tablatura…", 0.78);
  await yieldPaint(120);

  const notes: ClientNoteEvent[] = [];
  const noteWin = 1024;
  const noteHop = 1024; // ~93 ms a 11025 Hz
  const nSteps = Math.floor((ds.length - noteWin) / noteHop);
  let activeNote: ClientNoteEvent | null = null;
  for (let i = 0; i < nSteps; i += 1) {
    const offset = i * noteHop;
    const est = detectPitchYin(ds.subarray(offset, offset + noteWin), sr);
    const t0 = offset / sr;
    const t1 = (offset + noteHop) / sr;
    if (est && est.clarity >= 0.72 && est.freqHz >= 75 && est.freqHz <= 1200) {
      const midi = Math.round(freqToMidi(est.freqHz, 440));
      if (activeNote && activeNote.midi === midi && t0 - activeNote.endSec < 0.12) {
        activeNote.endSec = Math.round(t1 * 1000) / 1000;
      } else {
        if (activeNote && activeNote.endSec - activeNote.startSec >= 0.14) notes.push(activeNote);
        activeNote = {
          startSec: Math.round(t0 * 1000) / 1000,
          endSec: Math.round(t1 * 1000) / 1000,
          midi,
          noteName: midiToNoteName(midi),
          confidence: Math.round(est.clarity * 1000) / 1000,
        };
      }
    } else if (activeNote) {
      if (activeNote.endSec - activeNote.startSec >= 0.14) notes.push(activeNote);
      activeNote = null;
    }
    if (i % 70 === 69) {
      onProgress?.("Transcribiendo notas para tablatura…", 0.78 + (i / Math.max(1, nSteps)) * 0.18);
      await yieldPaint(0);
    }
  }
  if (activeNote && activeNote.endSec - activeNote.startSec >= 0.14) notes.push(activeNote);

  onProgress?.("Análisis listo", 1);

  return {
    durationSec,
    sampleRateHz,
    bpm,
    detectedKey,
    waveformPeaks,
    chords,
    notes,
    wasClipped,
    originalDurationSec: Math.round(originalDurationSec * 10) / 10,
  };
}
