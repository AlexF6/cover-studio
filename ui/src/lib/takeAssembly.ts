/** Bloque PCM capturado por el AudioWorklet con el tiempo de AudioContext de su primera muestra. */
export interface CapturedChunk {
  ctxTime: number;
  channels: Float32Array[];
}

/** Tramo continuo de reproducción: en `ctxStart` el transporte arrancó en `songStart` (s de canción). */
export interface TransportSegment {
  ctxStart: number;
  songStart: number;
}

export interface AssembledPass {
  /** Segundo de canción donde empieza la toma (ya compensada la latencia). */
  songStartSec: number;
  channels: Float32Array[];
}

/**
 * Convierte el audio capturado en tomas alineadas a la canción.
 *
 * - Cada muestra capturada en el tiempo de contexto `t` corresponde a lo que el músico tocó al oír
 *   la canción en `t - latencySec` (latencia de salida + entrada), así que se desplaza hacia atrás.
 * - Cada segmento de transporte (p. ej. cada vuelta del Loop A-B) produce una toma independiente.
 * - Se descarta lo capturado antes del primer segmento (cuenta previa) y después de `stopCtxTime`.
 */
export function assemblePasses(
  chunks: CapturedChunk[],
  segments: TransportSegment[],
  sampleRate: number,
  latencySec: number,
  stopCtxTime: number,
  minPassSec = 0.5
): AssembledPass[] {
  if (segments.length === 0 || chunks.length === 0) return [];
  const numCh = chunks[0].channels.length;
  const perSegment: number[][][] = segments.map(() => Array.from({ length: numCh }, () => []));
  const firstSampleTime: Array<number | null> = segments.map(() => null);

  for (const chunk of chunks) {
    const frames = chunk.channels[0]?.length ?? 0;
    let segIdx = 0;
    for (let i = 0; i < frames; i += 1) {
      const rawT = chunk.ctxTime + i / sampleRate;
      if (rawT >= stopCtxTime) break;
      const t = rawT - latencySec;
      while (segIdx + 1 < segments.length && t >= segments[segIdx + 1].ctxStart) segIdx += 1;
      if (t < segments[segIdx].ctxStart) continue;
      if (firstSampleTime[segIdx] === null) firstSampleTime[segIdx] = t;
      for (let ch = 0; ch < numCh; ch += 1) perSegment[segIdx][ch].push(chunk.channels[ch][i]);
    }
  }

  const passes: AssembledPass[] = [];
  segments.forEach((seg, idx) => {
    const firstT = firstSampleTime[idx];
    const data = perSegment[idx];
    if (firstT === null || data[0].length < minPassSec * sampleRate) return;
    passes.push({
      songStartSec: seg.songStart + (firstT - seg.ctxStart),
      channels: data.map((arr) => Float32Array.from(arr)),
    });
  });
  return passes;
}
