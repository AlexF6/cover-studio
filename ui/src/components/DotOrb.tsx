import { useEffect, useRef } from "react";
import { state } from "../studio/state.js";
import { getOutputEnergy } from "../studio/webEngine.js";

export type OrbShape = "pick" | "vinyl" | "chords" | "strings" | "stage";

/**
 * Matriz de puntos halftone viva (`dots-canvas`) rodeada por dos arcos orbitales finos con nodos
 * luminosos. Morfea suavemente entre formas musicales según el paso y reacciona al cursor,
 * a la reproducción de `expo.mp3` y al nivel/tono en vivo de la guitarra o micrófono.
 */
export function DotOrb({ shape }: { shape: OrbShape }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const shapeRef = useRef<OrbShape>(shape);
  shapeRef.current = shape;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const GRID = 44; // 44×44 = 1936 puntos nítidos como en Psychoactive TADI
    const count = GRID * GRID;
    const curAlpha = new Float32Array(count);
    const curScale = new Float32Array(count);
    const pointer = { x: -999, y: -999, active: false };
    let smoothEnergy = 0;
    let raf = 0;

    const onMove = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = ((e.clientY - rect.top) / rect.height) * 2 - 1;
      pointer.active = true;
    };
    const onLeave = () => {
      pointer.active = false;
    };
    window.addEventListener("pointermove", onMove, { passive: true });
    window.addEventListener("pointerleave", onLeave);

    /** Evaluador SDF / máscara en coordenadas normalizadas [-1, 1] para cada silueta musical. */
    const sampleShape = (kind: OrbShape, nx: number, ny: number, t: number, energy: number): number => {
      const r = Math.hypot(nx, ny);
      const ang = Math.atan2(ny, nx);
      if (r > 0.78) return 0;

      if (kind === "pick") {
        // Silueta de púa de guitarra + onda sonora orgánica interior
        const py = ny - 0.04;
        const w = 0.62 * (1 - 0.38 * py) * (1 - 0.18 * py * py);
        const insidePick = Math.abs(nx) < w && py > -0.62 && py < 0.72 && Math.hypot(nx * 1.12, (py + 0.06) * 0.96) < 0.72;
        if (!insidePick) return 0;
        // Onda resonante recortada en el centro (recuerda la silueta orgánica con espacio negativo)
        const wave = Math.sin(nx * 5.2 - t * 2.2) * (0.11 + energy * 0.16);
        const band = Math.abs(py - wave);
        if (band < 0.13 + energy * 0.05 && Math.abs(nx) < 0.44) return 0.12;
        const hole = Math.hypot(nx + 0.14, py + 0.25);
        if (hole < 0.12) return 0.15;
        return 0.78 + 0.22 * Math.sin(r * 6 - t * 2);
      }

      if (kind === "vinyl") {
        // Disco de vinilo girando con surcos + etiqueta central + ranura de luz
        if (r > 0.72) return 0;
        if (r < 0.11) return 0.06;
        if (r < 0.24) return 0.92;
        const spin = ang + t * (state.playing ? 1.4 : 0.35);
        const groove = Math.sin(r * 38 - t * 3) * 0.22 + 0.72;
        const sheen = Math.pow(Math.max(0, Math.cos(spin * 2)), 4) * 0.45;
        const cutout = r > 0.28 && r < 0.62 && Math.sin(spin) > 0.55 && Math.cos(spin) < 0.2 ? 0.14 : 1;
        return Math.min(1, (groove + sheen + energy * 0.35) * cutout);
      }

      if (kind === "chords") {
        // Constelación armónica: anillo + 3/4 nodos de acorde pulsando
        if (r > 0.72) return 0;
        const ring = Math.abs(r - 0.54) < 0.13 ? 0.85 : 0;
        const nodes = [
          [0, -0.36],
          [0.34, 0.22],
          [-0.34, 0.22],
        ];
        let v = ring;
        for (let i = 0; i < nodes.length; i += 1) {
          const rot = t * 0.45 + (i * Math.PI * 2) / 3;
          const cx = Math.cos(rot) * 0.34;
          const cy = Math.sin(rot) * 0.34;
          const d = Math.hypot(nx - cx, ny - cy);
          if (d < 0.21 + energy * 0.06) v = Math.max(v, 1 - d * 1.4);
        }
        // Recorte central limpio
        if (r < 0.16) v *= 0.15;
        return v;
      }

      if (kind === "strings") {
        // 6 cuerdas vibrantes de guitarra dentro del orbe + trastes horizontales
        if (r > 0.72) return 0;
        let v = r > 0.58 ? 0.38 : 0.08;
        const fret = Math.abs(((ny + 0.8) % 0.36) - 0.18) < 0.025;
        if (fret && Math.abs(nx) < 0.52) v = Math.max(v, 0.42);
        for (let s = 0; s < 6; s += 1) {
          const sx = -0.42 + (s * 0.84) / 5;
          const vib = Math.sin(ny * 7 + t * (6 + s * 1.3)) * (0.014 + energy * 0.055);
          const dist = Math.abs(nx - (sx + vib));
          if (dist < 0.042) v = Math.max(v, 0.98 - dist * 12);
        }
        return v;
      }

      // "stage": orbe ecualizador radial en vivo
      if (r > 0.72) return 0;
      const spoke = Math.sin(ang * 6 + t * 1.2) * 0.08 + Math.cos(ang * 3 - t * 0.9) * 0.06;
      const outer = 0.56 + spoke + energy * 0.16;
      const inner = 0.22 - energy * 0.06;
      if (r < outer && r > inner) {
        return 0.75 + 0.25 * Math.cos((r - inner) * 18 - t * 4);
      }
      return r < 0.1 ? 0.9 : 0;
    };

    const draw = (nowMs: number) => {
      const t = nowMs * 0.001;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const rect = canvas.getBoundingClientRect();
      const size = Math.max(260, Math.round(Math.min(rect.width || 520, rect.height || 520)));
      if (canvas.width !== Math.round(size * dpr) || canvas.height !== Math.round(size * dpr)) {
        canvas.width = Math.round(size * dpr);
        canvas.height = Math.round(size * dpr);
      }

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, size, size);

      const rawEnergy = Math.max(getOutputEnergy(), state.levels[0], state.levels[1]);
      smoothEnergy += (rawEnergy - smoothEnergy) * 0.16;

      const cx = size * 0.5;
      const cy = size * 0.5;
      const orbitR = size * 0.465;

      // 1) Dos arcos orbitales ultra finos + nodos satélite (firma visual Psychoactive)
      const a1 = -0.95 + t * 0.16;
      const a2 = a1 + Math.PI;
      ctx.lineWidth = 1;
      ctx.strokeStyle = "rgba(255, 255, 255, 0.11)";

      ctx.beginPath();
      ctx.arc(cx, cy, orbitR, a1, a1 + 1.15);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(cx, cy, orbitR, a2, a2 + 1.15);
      ctx.stroke();

      // Nodos satélite en los extremos de los arcos
      for (const a of [a1 + 1.15, a2]) {
        const sx = cx + Math.cos(a) * orbitR;
        const sy = cy + Math.sin(a) * orbitR;
        ctx.fillStyle = "rgba(255, 255, 255, 0.78)";
        ctx.beginPath();
        ctx.arc(sx, sy, 2.5 + smoothEnergy * 1.4, 0, Math.PI * 2);
        ctx.fill();
      }

      // 2) Rejilla halftone de puntos con morfing fluido + interacción con cursor
      const pad = size * 0.12;
      const span = size - pad * 2;
      const step = span / (GRID - 1);
      const baseDotR = Math.max(1.15, step * 0.25);
      const kind = shapeRef.current;

      let idx = 0;
      for (let gy = 0; gy < GRID; gy += 1) {
        const ny = (gy / (GRID - 1)) * 2 - 1;
        const py = pad + gy * step;
        for (let gx = 0; gx < GRID; gx += 1) {
          const nx = (gx / (GRID - 1)) * 2 - 1;
          const px = pad + gx * step;

          let target = sampleShape(kind, nx, ny, t, smoothEnergy);

          // Brillo suave cerca del puntero
          let boost = 0;
          if (pointer.active) {
            const pd = Math.hypot(nx - pointer.x, ny - pointer.y);
            if (pd < 0.36) boost = (1 - pd / 0.36) * 0.38;
          }

          curAlpha[idx] += (target - curAlpha[idx]) * 0.1;
          const targetScale = target > 0.05 ? 0.75 + target * 0.45 + smoothEnergy * 0.25 + boost * 0.5 : 0;
          curScale[idx] += (targetScale - curScale[idx]) * 0.12;

          const a = curAlpha[idx];
          if (a > 0.03) {
            const r = baseDotR * curScale[idx];
            // Tinte sutil cian cuando hay audio/afinación activa, blanco grisáceo en reposo
            const tuned = state.tuner && Math.abs(state.tuner.stringCents) <= 5;
            if (tuned && state.livePitchMidi !== null) {
              ctx.fillStyle = `rgba(110, 231, 183, ${Math.min(0.95, a * 0.92).toFixed(3)})`;
            } else {
              const alpha = Math.min(0.92, a * (0.62 + boost * 0.7 + smoothEnergy * 0.28));
              ctx.fillStyle = `rgba(226, 232, 238, ${alpha.toFixed(3)})`;
            }
            ctx.beginPath();
            ctx.arc(px, py, r, 0, Math.PI * 2);
            ctx.fill();
          }
          idx += 1;
        }
      }

      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerleave", onLeave);
    };
  }, []);

  return <canvas ref={canvasRef} className="dots-canvas" aria-hidden="true" />;
}
