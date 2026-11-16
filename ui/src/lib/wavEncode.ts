export type WavBitDepth = 16 | 24;

/** Codifica canales PCM float (-1..1) a un WAV entrelazado PCM 16/24-bit. */
export function encodeWav(channels: Float32Array[], sampleRate: number, bitDepth: WavBitDepth = 24): ArrayBuffer {
  const numCh = Math.max(1, channels.length);
  const frames = channels[0]?.length ?? 0;
  const bytesPerSample = bitDepth / 8;
  const blockAlign = numCh * bytesPerSample;
  const dataBytes = frames * blockAlign;
  const out = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(out);

  const writeAscii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, numCh, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);

  let pos = 44;
  for (let i = 0; i < frames; i += 1) {
    for (let ch = 0; ch < numCh; ch += 1) {
      const s = Math.max(-1, Math.min(1, channels[ch]?.[i] ?? 0));
      if (bitDepth === 16) {
        view.setInt16(pos, Math.round(s < 0 ? s * 0x8000 : s * 0x7fff), true);
      } else {
        const v = Math.round(s < 0 ? s * 0x800000 : s * 0x7fffff);
        view.setUint8(pos, v & 0xff);
        view.setUint8(pos + 1, (v >> 8) & 0xff);
        view.setUint8(pos + 2, (v >> 16) & 0xff);
      }
      pos += bytesPerSample;
    }
  }
  return out;
}

/** Pico absoluto de todos los canales (para normalizar mezclas antes de exportar). */
export function peakAbs(channels: Float32Array[]): number {
  let peak = 0;
  for (const ch of channels) {
    for (let i = 0; i < ch.length; i += 1) {
      const a = Math.abs(ch[i]);
      if (a > peak) peak = a;
    }
  }
  return peak;
}

/** Reduce una señal a N picos (0..1) para dibujar formas de onda de tomas. */
export function computePeaks(samples: Float32Array, buckets: number): number[] {
  const out: number[] = [];
  if (samples.length === 0 || buckets <= 0) return out;
  const step = samples.length / buckets;
  for (let b = 0; b < buckets; b += 1) {
    const start = Math.floor(b * step);
    const end = Math.min(samples.length, Math.floor((b + 1) * step));
    let peak = 0;
    for (let i = start; i < end; i += 1) {
      const a = Math.abs(samples[i]);
      if (a > peak) peak = a;
    }
    out.push(Math.min(1, peak));
  }
  return out;
}
