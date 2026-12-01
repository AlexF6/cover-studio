/**
 * Time-stretch (WSOLA) y pitch-shift en cliente para el modo demo estático sin servidor.
 * Mismo algoritmo que `core-audio/src/dsp.rs`, optimizado para ejecutarse en milisegundos en JS.
 */

export function timeStretchWsola(samples: Float32Array, sampleRate: number, speedRatio: number): Float32Array {
  if (samples.length === 0 || Math.abs(speedRatio - 1) < 0.005) {
    return samples.slice();
  }
  const ratio = Math.max(0.35, Math.min(2.5, speedRatio));
  const rawWin = Math.max(256, Math.floor(sampleRate * 0.045));
  const winEven = rawWin + (rawWin % 2);
  const synHop = winEven >> 1;
  const anaHop = Math.max(1, Math.round(synHop * ratio));
  const searchRadius = Math.max(16, Math.floor(synHop / 3));
  const corrStep = 4; // Paso de correlación: 4x más rápido sin degradar la fase audible

  const hann = new Float32Array(winEven);
  const scale = (2 * Math.PI) / (winEven - 1);
  for (let i = 0; i < winEven; i += 1) {
    hann[i] = 0.5 * (1 - Math.cos(scale * i));
  }

  const finalLen = Math.max(1, Math.round(samples.length / ratio));
  const outLen = Math.ceil(samples.length / ratio) + winEven;
  const out = new Float32Array(outLen);
  const norm = new Float32Array(outLen);

  let inPos = 0;
  let outPos = 0;

  while (inPos + winEven < samples.length && outPos + winEven < outLen) {
    let bestOffset = 0;
    if (outPos > 0) {
      let bestCorr = -Infinity;
      for (let delta = -searchRadius; delta <= searchRadius; delta += 2) {
        const cand = inPos + delta;
        if (cand < 0 || cand + synHop >= samples.length) continue;
        let dot = 0;
        for (let k = 0; k < synHop; k += corrStep) {
          dot += out[outPos + k] * samples[cand + k];
        }
        if (dot > bestCorr) {
          bestCorr = dot;
          bestOffset = delta;
        }
      }
    }

    const alignedIn = Math.max(0, inPos + bestOffset);
    if (alignedIn + winEven >= samples.length) break;
    for (let k = 0; k < winEven; k += 1) {
      const w = hann[k];
      out[outPos + k] += samples[alignedIn + k] * w;
      norm[outPos + k] += w;
    }

    inPos += anaHop;
    outPos += synHop;
  }

  for (let i = 0; i < outLen; i += 1) {
    if (norm[i] > 1e-4) out[i] /= norm[i];
  }
  return out.subarray(0, Math.min(finalLen, out.length));
}

function resampleLinear(samples: Float32Array, factor: number, targetLen: number): Float32Array {
  const out = new Float32Array(targetLen);
  const last = samples.length - 1;
  for (let i = 0; i < targetLen; i += 1) {
    const pos = i * factor;
    const idx = Math.floor(pos);
    if (idx >= last) {
      out[i] = idx === last ? samples[last] : 0;
    } else {
      const frac = pos - idx;
      out[i] = samples[idx] + (samples[idx + 1] - samples[idx]) * frac;
    }
  }
  return out;
}

/**
 * Cambia tono (`semitones`) y velocidad (`speed`) de forma independiente.
 * La duración resultante es `origLen / speed` manteniendo la tonalidad desplazada en `semitones`.
 */
export function renderPracticeChannels(
  channels: Float32Array[],
  sampleRate: number,
  semitones: number,
  speed: number
): Float32Array[] {
  const pitchFactor = Math.pow(2, semitones / 12);
  const stretchRatio = speed / pitchFactor;
  return channels.map((ch) => {
    const stretched = timeStretchWsola(ch, sampleRate, stretchRatio);
    if (semitones === 0) return stretched;
    const targetLen = Math.max(1, Math.round(ch.length / speed));
    return resampleLinear(stretched, pitchFactor, targetLen);
  });
}
