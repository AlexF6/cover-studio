import type { GuitarChordDiagram } from "../lib/chordCapo.js";
import { getTuningOpenMidis, getTuningStringLabels } from "../lib/guitarTab.js";
import { beatLengthSec } from "../lib/beatGrid.js";
import { bpm, state, timelineLengthSec, type ChordSegment, type RecordedTake } from "./state.js";

/** Paleta leída de las variables CSS para que canvas y DOM compartan tokens. */
export const C = {
  bg: "#0D0E11",
  surface: "#16181D",
  grid: "#22252C",
  gridStrong: "#2F333D",
  text: "#ECEEF2",
  muted: "#9AA1AD",
  accent: "#F2A93B",
  accentDim: "#5A4321",
  ok: "#3DD68C",
  warn: "#F2A93B",
  err: "#F0534F",
  wave: "#3A4150",
  wavePlayed: "#6B7385",
  playhead: "#F2A93B",
  note: "#6AA8FF",
  noteDim: "#22385A",
};

interface Fitted {
  ctx: CanvasRenderingContext2D;
  w: number;
  h: number;
}

/** Ajusta el canvas a su tamaño CSS × devicePixelRatio (texto y líneas nítidos). */
export function fitCanvas(canvas: HTMLCanvasElement): Fitted | null {
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (w === 0 || h === 0) return null;
  const pw = Math.round(w * dpr);
  const ph = Math.round(h * dpr);
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

function line(ctx: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number): void {
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

// ——— Timeline principal ———

export interface DragSelection {
  fromSec: number;
  toSec: number;
}

export function drawTimeline(
  canvas: HTMLCanvasElement,
  timeSec: number,
  chords: ChordSegment[],
  recordFromSec: number | null,
  drag: DragSelection | null
): void {
  const f = fitCanvas(canvas);
  if (!f) return;
  const { ctx, w, h } = f;
  const dur = timelineLengthSec();
  const x = (t: number): number => (t / dur) * w;
  const chordBand = 18;

  // Compases (líneas sutiles) cuando la canción tiene BPM
  if (state.analysis) {
    const bar = beatLengthSec(bpm()) * 4;
    const pxPerBar = x(bar);
    if (pxPerBar > 6) {
      ctx.strokeStyle = C.grid;
      ctx.lineWidth = 1;
      for (let t = state.beatOffsetSec; t < dur; t += bar) line(ctx, x(t) + 0.5, chordBand, x(t) + 0.5, h);
    }
  }

  // Banda de acordes
  ctx.font = "600 10px Inter, system-ui, sans-serif";
  ctx.textBaseline = "middle";
  for (const seg of chords) {
    const x1 = x(seg.startSec);
    const x2 = x(seg.endSec);
    ctx.strokeStyle = C.gridStrong;
    line(ctx, x1 + 0.5, 0, x1 + 0.5, chordBand);
    if (x2 - x1 > 22) {
      ctx.fillStyle = C.muted;
      ctx.fillText(seg.chord, x1 + 4, chordBand / 2);
    }
  }

  // Loop A-B
  const loopFrom = drag ? Math.min(drag.fromSec, drag.toSec) : state.loopStartSec;
  const loopTo = drag ? Math.max(drag.fromSec, drag.toSec) : state.loopEndSec;
  if ((state.loopEnabled || drag) && loopTo > loopFrom) {
    ctx.fillStyle = drag ? "rgba(106,168,255,0.16)" : "rgba(242,169,59,0.10)";
    ctx.fillRect(x(loopFrom), 0, x(loopTo) - x(loopFrom), h);
    ctx.strokeStyle = drag ? C.note : C.accent;
    ctx.lineWidth = 1.5;
    line(ctx, x(loopFrom), 0, x(loopFrom), h);
    line(ctx, x(loopTo), 0, x(loopTo), h);
    ctx.fillStyle = drag ? C.note : C.accent;
    ctx.font = "700 10px Inter, system-ui, sans-serif";
    ctx.fillText("A", x(loopFrom) + 3, h - 8);
    ctx.fillText("B", x(loopTo) - 10, h - 8);
  }

  // Forma de onda
  const peaks = state.analysis?.waveformPeaks;
  const top = chordBand + 2;
  const midY = top + (h - top) / 2;
  const amp = (h - top) * 0.46;
  if (peaks && peaks.length > 0) {
    const songDur = state.analysis!.durationSec;
    const barW = x(songDur) / peaks.length;
    for (let i = 0; i < peaks.length; i += 1) {
      const t = (i / peaks.length) * songDur;
      const a = Math.max(1, peaks[i] * amp);
      ctx.fillStyle = t <= timeSec ? C.wavePlayed : C.wave;
      ctx.fillRect(i * barW, midY - a, Math.max(1, barW - 0.6), a * 2);
    }
  } else {
    ctx.fillStyle = C.muted;
    ctx.font = "12px Inter, system-ui, sans-serif";
    ctx.fillText(
      "Sin pista: puedes grabar guitarra libre con metrónomo, o inserta una canción arriba.",
      12,
      midY
    );
  }

  // Región que se está grabando
  if (recordFromSec !== null && timeSec > recordFromSec) {
    ctx.fillStyle = "rgba(240,83,79,0.18)";
    ctx.fillRect(x(recordFromSec), top, x(timeSec) - x(recordFromSec), h - top);
    ctx.fillStyle = C.err;
    ctx.fillRect(x(recordFromSec), h - 3, x(timeSec) - x(recordFromSec), 3);
  }

  drawPlayhead(ctx, x(timeSec), h);
}

function drawPlayhead(ctx: CanvasRenderingContext2D, px: number, h: number): void {
  ctx.strokeStyle = C.playhead;
  ctx.lineWidth = 2;
  line(ctx, px, 0, px, h);
  ctx.fillStyle = C.playhead;
  ctx.beginPath();
  ctx.moveTo(px - 5, 0);
  ctx.lineTo(px + 5, 0);
  ctx.lineTo(px, 6);
  ctx.fill();
}

export function drawTakeLane(canvas: HTMLCanvasElement, take: RecordedTake, timeSec: number): void {
  const f = fitCanvas(canvas);
  if (!f) return;
  const { ctx, w, h } = f;
  const dur = timelineLengthSec();
  const x1 = (take.startSec / dur) * w;
  const x2 = ((take.startSec + take.durationSec) / dur) * w;
  const active = state.soloTakeId ? state.soloTakeId === take.id : !take.muted;

  roundRect(ctx, x1, 2, Math.max(3, x2 - x1), h - 4, 4);
  ctx.fillStyle = active ? "rgba(61,214,140,0.10)" : "rgba(154,161,173,0.06)";
  ctx.fill();
  ctx.strokeStyle = active ? "rgba(61,214,140,0.45)" : C.gridStrong;
  ctx.lineWidth = 1;
  ctx.stroke();

  const midY = h / 2;
  const n = take.peaks.length;
  const barW = (x2 - x1) / Math.max(1, n);
  ctx.fillStyle = active ? C.ok : C.wave;
  for (let i = 0; i < n; i += 1) {
    const a = Math.max(0.5, take.peaks[i] * (h / 2 - 4) * take.volume);
    ctx.fillRect(x1 + i * barW, midY - a, Math.max(0.8, barW - 0.3), a * 2);
  }
  drawPlayhead(ctx, (timeSec / dur) * w, h);
}

// ——— Tablatura que se desplaza ———

const WIN_BEFORE = 1.5;
const WIN_SPAN = 7;

export function drawGuitarTab(canvas: HTMLCanvasElement, timeSec: number): void {
  const f = fitCanvas(canvas);
  if (!f) return;
  const { ctx, w, h } = f;
  const labels = getTuningStringLabels(state.tuning);
  const winStart = timeSec - WIN_BEFORE;
  const left = 30;
  const topM = 16;
  const rowGap = (h - topM * 2) / 5;
  const xOf = (t: number): number => left + ((t - winStart) / WIN_SPAN) * (w - left - 8);

  ctx.font = "600 11px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.textBaseline = "middle";
  for (let row = 0; row < 6; row += 1) {
    const y = topM + row * rowGap;
    ctx.strokeStyle = row >= 3 ? "#3a4559" : C.gridStrong;
    ctx.lineWidth = row >= 3 ? 1.6 : 1;
    line(ctx, left, y, w - 8, y);
    ctx.fillStyle = C.muted;
    ctx.fillText(labels[5 - row], 8, y);
  }

  const cursorX = xOf(timeSec);
  ctx.strokeStyle = C.playhead;
  ctx.lineWidth = 2;
  line(ctx, cursorX, 6, cursorX, h - 6);

  if (state.computedTab.length === 0) {
    ctx.fillStyle = C.muted;
    ctx.font = "12px Inter, system-ui, sans-serif";
    ctx.fillText("Inserta una canción para generar la tablatura de la línea principal.", left + 12, h / 2);
    return;
  }

  ctx.textAlign = "center";
  for (const n of state.computedTab) {
    if (n.endSec < winStart || n.startSec > winStart + WIN_SPAN) continue;
    const x = xOf(n.startSec);
    const xEnd = xOf(n.endSec);
    const y = topM + (5 - n.stringIdx) * rowGap;
    const isNow = timeSec >= n.startSec && timeSec <= n.endSec;
    if (xEnd - x > 14) {
      ctx.strokeStyle = isNow ? "rgba(61,214,140,0.7)" : "rgba(106,168,255,0.4)";
      ctx.lineWidth = 4;
      line(ctx, x + 10, y, Math.min(w - 8, xEnd), y);
    }
    ctx.fillStyle = isNow ? C.ok : C.noteDim;
    ctx.strokeStyle = isNow ? "#b4f7d1" : C.note;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(x, y, 10, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#fff";
    ctx.font = "700 11px ui-monospace, monospace";
    ctx.fillText(String(n.fret), x, y + 0.5);
  }
  ctx.textAlign = "left";
}

export function drawPianoRoll(canvas: HTMLCanvasElement, timeSec: number): void {
  const f = fitCanvas(canvas);
  if (!f) return;
  const { ctx, w, h } = f;
  const winStart = timeSec - WIN_BEFORE;
  const minMidi = 38;
  const maxMidi = 84;
  const yOf = (m: number): number => Math.max(8, Math.min(h - 8, (1 - (m - minMidi) / (maxMidi - minMidi)) * h));
  const xOf = (t: number): number => ((t - winStart) / WIN_SPAN) * w;

  ctx.strokeStyle = C.grid;
  ctx.lineWidth = 1;
  for (let m = 40; m <= maxMidi; m += 12) line(ctx, 0, yOf(m), w, yOf(m));

  ctx.font = "10px ui-monospace, monospace";
  ctx.textBaseline = "middle";
  for (const n of state.computedTab) {
    if (n.endSec < winStart || n.startSec > winStart + WIN_SPAN) continue;
    const x1 = xOf(n.startSec);
    const x2 = xOf(n.endSec);
    const y = yOf(n.midi);
    const isNow = timeSec >= n.startSec && timeSec <= n.endSec;
    ctx.fillStyle = isNow ? "rgba(61,214,140,0.45)" : "rgba(106,168,255,0.32)";
    ctx.strokeStyle = isNow ? C.ok : C.note;
    roundRect(ctx, x1, y - 6, Math.max(6, x2 - x1), 12, 3);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = C.text;
    ctx.fillText(n.noteName, x1 + 3, y);
  }

  const cursorX = xOf(timeSec);
  ctx.strokeStyle = C.playhead;
  ctx.lineWidth = 2;
  line(ctx, cursorX, 0, cursorX, h);

  if (state.livePitchMidi !== null && state.tuner) {
    ctx.fillStyle = Math.abs(state.tuner.cents) < 15 ? C.ok : C.warn;
    ctx.beginPath();
    ctx.arc(cursorX, yOf(state.livePitchMidi), 6, 0, Math.PI * 2);
    ctx.fill();
  }
}

// ——— Diapasón ———

export function drawFretboard(canvas: HTMLCanvasElement, timeSec: number, chordShape: GuitarChordDiagram | null): void {
  const f = fitCanvas(canvas);
  if (!f) return;
  const { ctx, w, h } = f;
  const numFrets = 15;
  const left = 34;
  const fretW = (w - left - 10) / numFrets;
  const topM = 12;
  const strGap = (h - topM - 22) / 5;
  const labels = getTuningStringLabels(state.tuning);
  const capo = currentCapo();
  const yOf = (stringIdx: number): number => topM + (5 - stringIdx) * strGap;
  const xOf = (fret: number): number => (fret === 0 ? left - 10 : left + (fret - 0.5) * fretW);

  const inlays = [3, 5, 7, 9, 12, 15];
  ctx.fillStyle = C.grid;
  for (const fr of inlays) {
    const cx = left + (fr - 0.5) * fretW;
    if (fr === 12) {
      ctx.beginPath();
      ctx.arc(cx, yOf(4) + strGap / 2, 4, 0, Math.PI * 2);
      ctx.arc(cx, yOf(1) + strGap / 2, 4, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.arc(cx, topM + 2.5 * strGap, 4, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  ctx.font = "10px ui-monospace, monospace";
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  for (let fr = 0; fr <= numFrets; fr += 1) {
    const x = left + fr * fretW;
    ctx.strokeStyle = fr === 0 ? "#a5b0c4" : C.gridStrong;
    ctx.lineWidth = fr === 0 ? 3 : 1;
    line(ctx, x, topM, x, topM + 5 * strGap);
    if (inlays.includes(fr)) {
      ctx.fillStyle = C.muted;
      ctx.fillText(String(fr), x - fretW / 2, h - 4);
    }
  }

  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  for (let s = 0; s < 6; s += 1) {
    const y = yOf(s);
    ctx.strokeStyle = s <= 2 ? "#4b5871" : "#3a4559";
    ctx.lineWidth = s <= 2 ? 1.8 : 1;
    line(ctx, left, y, w - 10, y);
    ctx.fillStyle = C.muted;
    ctx.fillText(labels[s], 6, y);
  }

  // Capo
  if (capo > 0) {
    const cx = left + (capo - 0.15) * fretW;
    ctx.fillStyle = "rgba(245,184,61,0.85)";
    roundRect(ctx, cx - 3, topM - 6, 6, 5 * strGap + 12, 3);
    ctx.fill();
  }

  // Forma del acorde actual (traste absoluto = forma + capo)
  ctx.textAlign = "center";
  if (chordShape) {
    chordShape.frets.forEach((fr, s) => {
      if (fr < 0) return;
      const abs = fr + capo;
      if (abs > numFrets || (fr === 0 && capo > 0)) return;
      ctx.fillStyle = fr === 0 ? "transparent" : "rgba(106,168,255,0.35)";
      ctx.strokeStyle = C.note;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(xOf(abs), yOf(s), 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    });
  }

  // Nota de la melodía
  const activeTab = state.computedTab.find((n) => timeSec >= n.startSec && timeSec <= n.endSec);
  if (activeTab && activeTab.fret <= numFrets) {
    const x = xOf(activeTab.fret);
    const y = yOf(activeTab.stringIdx);
    ctx.fillStyle = C.note;
    ctx.beginPath();
    ctx.arc(x, y, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.font = "700 9px ui-monospace, monospace";
    ctx.fillText(activeTab.noteName.replace(/\d+$/, ""), x, y + 0.5);
  }

  // Lo que estás tocando ahora (afinador en vivo)
  if (state.livePitchMidi !== null) {
    const rounded = Math.round(state.livePitchMidi);
    const opens = getTuningOpenMidis(state.tuning);
    for (let s = 5; s >= 0; s -= 1) {
      const fr = rounded - opens[s];
      if (fr >= 0 && fr <= 12) {
        ctx.strokeStyle = C.ok;
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(xOf(fr), yOf(s), 10, 0, Math.PI * 2);
        ctx.stroke();
        break;
      }
    }
  }
  ctx.textAlign = "left";
}

// ——— Diagrama de acorde vertical ———

export function currentCapo(): number {
  return state.capoMode === "auto" ? autoCapo.value : state.capoMode;
}

/** Valor de capo sugerido; lo actualiza preview.ts cuando cambia la progresión. */
export const autoCapo = { value: 0 };

export function drawChordDiagram(canvas: HTMLCanvasElement, diag: GuitarChordDiagram | null, emphasis: boolean): void {
  const f = fitCanvas(canvas);
  if (!f) return;
  const { ctx, w, h } = f;
  if (!diag) {
    ctx.fillStyle = C.muted;
    ctx.font = "12px Inter, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("—", w / 2, h / 2);
    ctx.textAlign = "left";
    return;
  }
  const frets = 5;
  const topM = 22;
  const botM = 8;
  const sideM = 18;
  const gridW = w - sideM * 2;
  const gridH = h - topM - botM;
  const sGap = gridW / 5;
  const fGap = gridH / frets;
  const startFret = diag.baseFret > 2 ? diag.baseFret : 1;
  const xOf = (s: number): number => sideM + s * sGap;
  const accent = emphasis ? C.accent : "#B9BEC8";

  ctx.strokeStyle = C.gridStrong;
  ctx.lineWidth = 1;
  for (let s = 0; s < 6; s += 1) line(ctx, xOf(s), topM, xOf(s), topM + gridH);
  for (let fr = 0; fr <= frets; fr += 1) {
    ctx.lineWidth = fr === 0 && startFret === 1 ? 4 : 1;
    ctx.strokeStyle = fr === 0 && startFret === 1 ? "#D5D9E0" : "#3A3F4B";
    line(ctx, sideM, topM + fr * fGap, sideM + gridW, topM + fr * fGap);
  }

  ctx.font = "600 10px Inter, system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  if (startFret > 1) {
    ctx.fillStyle = C.muted;
    ctx.textAlign = "right";
    ctx.fillText(`${startFret}fr`, sideM - 4, topM + fGap / 2);
    ctx.textAlign = "center";
  }

  // Cejilla
  if (diag.barreFret !== null) {
    const rel = diag.barreFret - startFret;
    const strings = diag.frets.map((fr, s) => (fr === diag.barreFret ? s : -1)).filter((s) => s >= 0);
    if (strings.length >= 2 && rel >= 0 && rel < frets) {
      const y = topM + (rel + 0.5) * fGap;
      ctx.fillStyle = accent;
      roundRect(ctx, xOf(strings[0]) - 6, y - 6, xOf(strings[strings.length - 1]) - xOf(strings[0]) + 12, 12, 6);
      ctx.fill();
    }
  }

  diag.frets.forEach((fr, s) => {
    const x = xOf(s);
    if (fr < 0) {
      ctx.fillStyle = C.muted;
      ctx.fillText("×", x, topM - 9);
    } else if (fr === 0) {
      ctx.strokeStyle = C.muted;
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.arc(x, topM - 9, 4, 0, Math.PI * 2);
      ctx.stroke();
    } else {
      const rel = fr - startFret;
      if (rel < 0 || rel >= frets) return;
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.arc(x, topM + (rel + 0.5) * fGap, Math.min(7, sGap * 0.36), 0, Math.PI * 2);
      ctx.fill();
    }
  });
  ctx.textAlign = "left";
}

// ——— Afinador ———

export function drawTuner(canvas: HTMLCanvasElement): void {
  const f = fitCanvas(canvas);
  if (!f) return;
  const { ctx, w, h } = f;
  const cx = w / 2;
  const cy = h - 10;
  const r = Math.min(w / 2 - 12, h - 20);
  const reading = state.tuner;
  const live = state.livePitchMidi !== null;

  // Escala -50..+50 cents
  ctx.lineWidth = 1;
  ctx.font = "9px Inter, system-ui, sans-serif";
  ctx.textAlign = "center";
  for (let c = -50; c <= 50; c += 10) {
    const a = Math.PI * (1 + (c + 50) / 100);
    const inner = c % 50 === 0 || c === 0 ? r - 12 : r - 7;
    ctx.strokeStyle = c === 0 ? C.ok : C.gridStrong;
    ctx.lineWidth = c === 0 ? 2 : 1;
    line(ctx, cx + Math.cos(a) * inner, cy + Math.sin(a) * inner, cx + Math.cos(a) * r, cy + Math.sin(a) * r);
  }
  // Zona afinada ±5¢
  ctx.strokeStyle = "rgba(47,210,122,0.35)";
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.arc(cx, cy, r - 3, Math.PI * 1.45, Math.PI * 1.55);
  ctx.stroke();

  if (!reading) return;
  const cents = Math.max(-50, Math.min(50, reading.cents));
  const inTune = Math.abs(cents) <= 5;
  const a = Math.PI * (1 + (cents + 50) / 100);
  ctx.strokeStyle = !live ? C.gridStrong : inTune ? C.ok : Math.abs(cents) < 20 ? C.warn : C.err;
  ctx.lineWidth = 3;
  ctx.lineCap = "round";
  line(ctx, cx, cy, cx + Math.cos(a) * (r - 4), cy + Math.sin(a) * (r - 4));
  ctx.lineCap = "butt";
  ctx.fillStyle = ctx.strokeStyle;
  ctx.beginPath();
  ctx.arc(cx, cy, 5, 0, Math.PI * 2);
  ctx.fill();
  ctx.textAlign = "left";
}

// ——— Carril de acordes (pantalla Tocar) ———

export interface LaneChord {
  startSec: number;
  endSec: number;
  chord: string;
}

/** Acordes que vienen, a escala de tiempo, con el cursor fijo al 25 % del ancho. */
export function drawChordLane(canvas: HTMLCanvasElement, timeSec: number, chords: LaneChord[], spanSec = 16): void {
  const f = fitCanvas(canvas);
  if (!f) return;
  const { ctx, w, h } = f;
  const cursor = 0.25;
  const t0 = timeSec - spanSec * cursor;
  const xOf = (t: number): number => ((t - t0) / spanSec) * w;
  ctx.font = "700 26px 'Space Grotesk', Inter, sans-serif";
  ctx.textBaseline = "middle";
  for (const c of chords) {
    if (c.endSec < t0 || c.startSec > t0 + spanSec) continue;
    const x1 = Math.max(0, xOf(c.startSec)) + 3;
    const x2 = Math.min(w, xOf(c.endSec)) - 3;
    if (x2 - x1 < 4) continue;
    const now = timeSec >= c.startSec && timeSec < c.endSec;
    const past = c.endSec <= timeSec;
    roundRect(ctx, x1, 4, x2 - x1, h - 8, 12);
    ctx.fillStyle = now ? "rgba(242,169,59,0.18)" : past ? "#1A1C21" : "#22252C";
    ctx.fill();
    ctx.lineWidth = now ? 1.5 : 1;
    ctx.strokeStyle = now ? C.accent : "#2A2E37";
    ctx.stroke();
    if (x2 - x1 > 30) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(x1, 0, x2 - x1, h);
      ctx.clip();
      ctx.fillStyle = now ? "#ffffff" : past ? "#6E7581" : "#C9CED6";
      ctx.fillText(c.chord, x1 + 14, h / 2 + 1);
      ctx.restore();
    }
  }
  ctx.fillStyle = C.accent;
  roundRect(ctx, w * cursor - 1.5, 0, 3, h, 2);
  ctx.fill();
}
