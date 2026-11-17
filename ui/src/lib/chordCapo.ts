const CHROMATIC_SHARP = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] as const;
const FLAT_TO_SHARP: Record<string, string> = {
  Db: "C#",
  Eb: "D#",
  Gb: "F#",
  Ab: "G#",
  Bb: "A#",
};

type SixFrets = [number, number, number, number, number, number];

export interface GuitarChordDiagram {
  chord: string;
  frets: SixFrets; // E A D G B e (-1 = mutado, 0 = al aire)
  /** Traste más bajo pisado (1 para formas abiertas); se usa para dibujar el diagrama. */
  baseFret: number;
  /** Traste de cejilla si la forma es una cejilla completa (E-shape / A-shape). */
  barreFret: number | null;
  kind: "open" | "barre" | "power" | "octave";
}

export const OPEN_GUITAR_SHAPES: Record<string, SixFrets> = {
  C: [-1, 3, 2, 0, 1, 0],
  Am: [-1, 0, 2, 2, 1, 0],
  G: [3, 2, 0, 0, 0, 3],
  Em: [0, 2, 2, 0, 0, 0],
  D: [-1, -1, 0, 2, 3, 2],
  Dm: [-1, -1, 0, 2, 3, 1],
  A: [-1, 0, 2, 2, 2, 0],
  E: [0, 2, 2, 1, 0, 0],
  F: [1, 3, 3, 2, 1, 1],
  Bm: [-1, 2, 4, 4, 3, 2],
  A7: [-1, 0, 2, 0, 2, 0],
  B7: [-1, 2, 1, 2, 0, 2],
  C7: [-1, 3, 2, 3, 1, 0],
  D7: [-1, -1, 0, 2, 1, 2],
  E7: [0, 2, 0, 1, 0, 0],
  G7: [3, 2, 0, 0, 0, 1],
  Am7: [-1, 0, 2, 0, 1, 0],
  Dm7: [-1, -1, 0, 2, 1, 1],
  Em7: [0, 2, 0, 0, 0, 0],
  Cmaj7: [-1, 3, 2, 0, 0, 0],
  Fmaj7: [-1, -1, 3, 2, 1, 0],
  Asus2: [-1, 0, 2, 2, 0, 0],
  Asus4: [-1, 0, 2, 2, 3, 0],
  Dsus2: [-1, -1, 0, 2, 3, 0],
  Dsus4: [-1, -1, 0, 2, 3, 3],
  Esus4: [0, 2, 2, 2, 0, 0],
  E5: [0, 2, 2, -1, -1, -1],
  A5: [-1, 0, 2, 2, -1, -1],
  D5: [-1, -1, 0, 2, 3, -1],
  E8: [0, -1, 2, -1, -1, -1],
  A8: [-1, 0, -1, 2, -1, -1],
  D8: [-1, -1, 0, -1, 3, -1],
};

// Plantillas de cejilla relativas a la tónica en la 6ta (E-shape) o 5ta cuerda (A-shape).
const E_SHAPES: Record<string, SixFrets> = {
  "": [0, 2, 2, 1, 0, 0],
  m: [0, 2, 2, 0, 0, 0],
  "7": [0, 2, 0, 1, 0, 0],
  m7: [0, 2, 0, 0, 0, 0],
  maj7: [0, 2, 1, 1, 0, 0],
  sus4: [0, 2, 2, 2, 0, 0],
  "5": [0, 2, 2, -1, -1, -1],
  "8": [0, -1, 2, -1, -1, -1],
};
const A_SHAPES: Record<string, SixFrets> = {
  "": [-1, 0, 2, 2, 2, 0],
  m: [-1, 0, 2, 2, 1, 0],
  "7": [-1, 0, 2, 0, 2, 0],
  m7: [-1, 0, 2, 0, 1, 0],
  maj7: [-1, 0, 2, 1, 2, 0],
  sus2: [-1, 0, 2, 2, 0, 0],
  sus4: [-1, 0, 2, 2, 3, 0],
  dim: [-1, 0, 1, 2, 1, -1],
  "5": [-1, 0, 2, 2, -1, -1],
  "8": [-1, 0, -1, 2, -1, -1],
};

function parseChordRootAndQuality(chord: string): { root: string; quality: string } | null {
  const match = /^([A-G](?:#|b)?)(.*)$/.exec(chord.trim());
  if (!match) return null;
  const rawRoot = match[1];
  const root = FLAT_TO_SHARP[rawRoot] ?? rawRoot;
  return { root, quality: match[2] };
}

/** Reduce calidades exóticas (m9, add9, 7sus4, /bajo...) a una plantilla conocida. */
function normalizeQuality(quality: string): string {
  const q = quality.split("/")[0];
  if (q in A_SHAPES || q in E_SHAPES) return q;
  if (q.startsWith("maj")) return "maj7";
  if (q.startsWith("m7") || q.startsWith("min7")) return "m7";
  if (q.startsWith("m") || q.startsWith("min")) return "m";
  if (q.startsWith("sus2")) return "sus2";
  if (q.startsWith("sus")) return "sus4";
  if (q.startsWith("dim") || q.startsWith("°")) return "dim";
  if (q.startsWith("7") || q.startsWith("9") || q.startsWith("13")) return "7";
  return "";
}

export function transposeChord(chord: string, semitones: number): string {
  const parsed = parseChordRootAndQuality(chord);
  if (!parsed) return chord;
  const idx = CHROMATIC_SHARP.indexOf(parsed.root as (typeof CHROMATIC_SHARP)[number]);
  if (idx === -1) return chord;
  const targetIdx = (((idx + semitones) % 12) + 12) % 12;
  return `${CHROMATIC_SHARP[targetIdx]}${parsed.quality}`;
}

function toRootSuffix(chord: string, suffix: string): string {
  const parsed = parseChordRootAndQuality(chord);
  return parsed ? `${parsed.root}${suffix}` : chord;
}

/** Convierte cualquier acorde a su power chord (raíz + quinta), típico en guitarra eléctrica. */
export function toPowerChord(chord: string): string {
  return toRootSuffix(chord, "5");
}

/** Convierte cualquier acorde a una forma en octavas (raíz + octava en dos cuerdas). */
export function toOctaveChord(chord: string): string {
  return toRootSuffix(chord, "8");
}

export interface CapoRecommendation {
  capoFret: number;
  playableChords: string[];
  openShapeMatches: number;
}

/**
 * Encuentra la posición de Capo (0..7) que maximiza el uso de acordes abiertos cómodos en guitarra.
 */
export function suggestCapoPosition(progression: string[], maxCapoFret = 7): CapoRecommendation {
  let best: CapoRecommendation = {
    capoFret: 0,
    playableChords: progression,
    openShapeMatches: countOpenShapes(progression),
  };

  for (let fret = 1; fret <= maxCapoFret; fret += 1) {
    const shapes = progression.map((c) => transposeChord(c, -fret));
    const matches = countOpenShapes(shapes);
    if (matches > best.openShapeMatches) {
      best = {
        capoFret: fret,
        playableChords: shapes,
        openShapeMatches: matches,
      };
    }
  }

  return best;
}

function countOpenShapes(chords: string[]): number {
  return chords.reduce((acc, c) => (c in OPEN_GUITAR_SHAPES ? acc + 1 : acc), 0);
}

function shiftShape(template: SixFrets, offset: number): SixFrets {
  return template.map((f) => (f < 0 ? -1 : f + offset)) as SixFrets;
}

function lowestFretted(frets: SixFrets): number {
  const pressed = frets.filter((f) => f > 0);
  return pressed.length > 0 ? Math.min(...pressed) : 1;
}

/**
 * Devuelve la digitación de cualquier acorde: forma abierta si existe y, si no,
 * la cejilla (E-shape o A-shape) en la posición más baja del mástil.
 */
export function getChordDiagram(chord: string): GuitarChordDiagram | null {
  const open = OPEN_GUITAR_SHAPES[chord];
  const parsed = parseChordRootAndQuality(chord);
  const isPower = parsed?.quality === "5";
  const isOctave = parsed?.quality === "8";
  const twoStringKind = isOctave ? "octave" : isPower ? "power" : null;
  if (open) {
    return { chord, frets: open, baseFret: 1, barreFret: null, kind: twoStringKind ?? "open" };
  }
  if (!parsed) return null;
  const rootIdx = CHROMATIC_SHARP.indexOf(parsed.root as (typeof CHROMATIC_SHARP)[number]);
  if (rootIdx === -1) return null;

  const quality = normalizeQuality(parsed.quality);
  const candidates: Array<{ frets: SixFrets; root: number }> = [];
  const eTpl = E_SHAPES[quality];
  if (eTpl) {
    const eRoot = (rootIdx - 4 + 12) % 12 || 12; // Tónica en la 6ta cuerda (E = 4)
    candidates.push({ frets: shiftShape(eTpl, eRoot), root: eRoot });
  }
  const aTpl = A_SHAPES[quality];
  if (aTpl) {
    const aRoot = (rootIdx - 9 + 12) % 12 || 12; // Tónica en la 5ta cuerda (A = 9)
    candidates.push({ frets: shiftShape(aTpl, aRoot), root: aRoot });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.root - b.root);
  const pick = candidates[0];
  return {
    chord,
    frets: pick.frets,
    baseFret: lowestFretted(pick.frets),
    barreFret: twoStringKind ? null : pick.root,
    kind: twoStringKind ?? "barre",
  };
}

export interface TimedChord {
  startSec: number;
  endSec: number;
  chord: string;
}

/** Índice del acorde que suena en `timeSec` (-1 si ninguno). Búsqueda binaria sobre segmentos ordenados. */
export function chordIndexAt(chords: TimedChord[], timeSec: number): number {
  let lo = 0;
  let hi = chords.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (timeSec < chords[mid].startSec) hi = mid - 1;
    else if (timeSec >= chords[mid].endSec) lo = mid + 1;
    else return mid;
  }
  return -1;
}

/** Primer acorde distinto del actual que empieza después de `timeSec`. */
export function nextChordChange(chords: TimedChord[], timeSec: number): TimedChord | null {
  const idx = chordIndexAt(chords, timeSec);
  const current = idx >= 0 ? chords[idx].chord : null;
  for (let i = Math.max(0, idx + 1); i < chords.length; i += 1) {
    if (chords[i].startSec > timeSec && chords[i].chord !== current) return chords[i];
  }
  return null;
}
