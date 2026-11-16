export type GuitarTuningId = "standard" | "dropd" | "eb";

export interface TabNoteView {
  startSec: number;
  endSec: number;
  midi: number;
  noteName: string;
  stringIdx: number; // 0 = 6ta grave (E), 5 = 1ra aguda (e)
  fret: number;
  confidence: number;
}

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] as const;

export function getTuningOpenMidis(tuning: GuitarTuningId): [number, number, number, number, number, number] {
  if (tuning === "dropd") return [38, 45, 50, 55, 59, 64];
  if (tuning === "eb") return [39, 44, 49, 54, 58, 63];
  return [40, 45, 50, 55, 59, 64];
}

export function getTuningStringLabels(tuning: GuitarTuningId): [string, string, string, string, string, string] {
  if (tuning === "dropd") return ["D", "A", "D", "G", "B", "e"];
  if (tuning === "eb") return ["Eb", "Ab", "Db", "Gb", "Bb", "eb"];
  return ["E", "A", "D", "G", "B", "e"];
}

export function midiToName(midi: number): string {
  const pc = ((Math.round(midi) % 12) + 12) % 12;
  const oct = Math.floor(Math.round(midi) / 12) - 1;
  return `${NOTE_NAMES[pc]}${oct}`;
}

function clampToGuitarRange(midi: number, opens: number[], maxFret: number): number {
  const minMidi = opens[0];
  const maxMidi = opens[5] + maxFret;
  let m = midi;
  while (m < minMidi) m += 12;
  while (m > maxMidi) m -= 12;
  return m;
}

export function remapNotesToGuitarTab(
  notes: Array<{ startSec: number; endSec: number; midi: number; confidence: number }>,
  tuning: GuitarTuningId,
  transposeSemitones: number
): TabNoteView[] {
  if (notes.length === 0) return [];
  const opens = getTuningOpenMidis(tuning);
  const maxFret = 22;

  const layers: Array<Array<{ stringIdx: number; fret: number; midi: number }>> = notes.map((n) => {
    const shifted = Math.max(24, Math.min(108, Math.round(n.midi) + transposeSemitones));
    const playable = clampToGuitarRange(shifted, opens, maxFret);
    const cands: Array<{ stringIdx: number; fret: number; midi: number }> = [];
    for (let s = 0; s < 6; s += 1) {
      const fret = playable - opens[s];
      if (fret >= 0 && fret <= maxFret) {
        cands.push({ stringIdx: s, fret, midi: playable });
      }
    }
    return cands.length > 0 ? cands : [{ stringIdx: 0, fret: 0, midi: playable }];
  });

  const dpCost: number[][] = [];
  const dpPrev: number[][] = [];
  dpCost.push(
    layers[0].map((c) => c.fret * 0.15 + (c.fret > 12 ? (c.fret - 12) * 0.45 : 0) + (c.fret === 0 ? -0.5 : 0))
  );
  dpPrev.push(layers[0].map(() => 0));

  for (let i = 1; i < layers.length; i += 1) {
    const prev = layers[i - 1];
    const curr = layers[i];
    const costs: number[] = [];
    const prevs: number[] = [];
    for (const c of curr) {
      let best = Number.POSITIVE_INFINITY;
      let bestP = 0;
      for (let pIdx = 0; pIdx < prev.length; pIdx += 1) {
        const p = prev[pIdx];
        const fretJump = c.fret === 0 || p.fret === 0 ? 0.8 : Math.abs(c.fret - p.fret);
        const strJump = Math.abs(c.stringIdx - p.stringIdx) * 0.65;
        const highPen = c.fret > 14 ? (c.fret - 14) * 0.3 : 0;
        const total = dpCost[i - 1][pIdx] + fretJump + strJump + highPen;
        if (total < best) {
          best = total;
          bestP = pIdx;
        }
      }
      costs.push(best);
      prevs.push(bestP);
    }
    dpCost.push(costs);
    dpPrev.push(prevs);
  }

  const chosen = new Array<number>(layers.length).fill(0);
  let lastBest = 0;
  let lastMin = Number.POSITIVE_INFINITY;
  for (let j = 0; j < dpCost[layers.length - 1].length; j += 1) {
    if (dpCost[layers.length - 1][j] < lastMin) {
      lastMin = dpCost[layers.length - 1][j];
      lastBest = j;
    }
  }
  chosen[layers.length - 1] = lastBest;
  for (let i = layers.length - 1; i >= 1; i -= 1) {
    chosen[i - 1] = dpPrev[i][chosen[i]];
  }

  return notes.map((n, idx) => {
    const pick = layers[idx][chosen[idx]];
    return {
      startSec: n.startSec,
      endSec: n.endSec,
      midi: pick.midi,
      noteName: midiToName(pick.midi),
      stringIdx: pick.stringIdx,
      fret: pick.fret,
      confidence: n.confidence,
    };
  });
}
