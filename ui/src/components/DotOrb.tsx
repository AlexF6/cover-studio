import { useEffect, useRef, type MouseEvent } from "react";
import { state } from "../studio/state.js";
import { emitOrbImpulse, playClickPulse, subscribeOrbImpulse, type OrbImpulse } from "../studio/uxFx.js";
import { getOutputEnergy } from "../studio/webEngine.js";

export type OrbShape = "pick" | "vinyl" | "chords" | "strings" | "stage" | "analyzing";

/**
 * Matriz halftone física (44×44) con arcos orbitales giratorios, repulsión magnética al cursor,
 * ondas expansivas al hacer clic y modo radar durante el análisis de acordes.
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

    const GRID = 44;
    const count = GRID * GRID;
    const curAlpha = new Float32Array(count);
    const curScale = new Float32Array(count);
    const dispX = new Float32Array(count);
    const dispY = new Float32Array(count);
    const velX = new Float32Array(count);
    const velY = new Float32Array(count);

    const pointer = { x: -999, y: -999, vx: 0, vy: 0, active: false };
    const waves: OrbImpulse[] = [];
    let orbitBoost = 0;
    let orbitPhase = -0.95;
    let smoothEnergy = 0;
    let lastNow = performance.now();
    let raf = 0;

    const unsubImpulse = subscribeOrbImpulse((imp) => {
      waves.push(imp);
      if (waves.length > 6) waves.shift();
      orbitBoost = Math.min(2.4, orbitBoost + 1.15 * imp.strength);
    });

    const onMove = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      const nx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
      const ny = ((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 - 1;
      pointer.vx = nx - pointer.x;
      pointer.vy = ny - pointer.y;
      pointer.x = nx;
      pointer.y = ny;
      pointer.active = Math.abs(nx) < 1.35 && Math.abs(ny) < 1.35;
    };
    const onLeave = () => {
      pointer.active = false;
    };
    window.addEventListener("pointermove", onMove, { passive: true });
    window.addEventListener("pointerleave", onLeave);

    const sampleShape = (kind: OrbShape, nx: number, ny: number, t: number, energy: number): number => {
      const r = Math.hypot(nx, ny);
      const ang = Math.atan2(ny, nx);
      if (r > 0.78) return 0;

      if (kind === "analyzing") {
        // Escaneo radar + espectro ascendente mientras procesa el recorte de 45 s
        if (r > 0.72) return 0;
        const sweep = ((ang - t * 3.4) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
        const radar = sweep < 1.35 ? Math.pow(1 - sweep / 1.35, 1.8) : 0;
        const rings = Math.abs((r * 6 - t * 1.8) % 1) < 0.28 ? 0.52 : 0.16;
        const progressFill = r < 0.72 * Math.max(0.2, state.analyzeProgress) ? 0.25 : 0;
        return Math.min(1, rings + radar * 0.85 + progressFill);
      }

      if (kind === "pick") {
        const py = ny - 0.04;
        const w = 0.62 * (1 - 0.38 * py) * (1 - 0.18 * py * py);
        const insidePick = Math.abs(nx) < w && py > -0.62 && py < 0.72 && Math.hypot(nx * 1.12, (py + 0.06) * 0.96) < 0.72;
        if (!insidePick) return 0;
        const wave = Math.sin(nx * 5.2 - t * 2.2) * (0.11 + energy * 0.16);
        const band = Math.abs(py - wave);
        if (band < 0.13 + energy * 0.05 && Math.abs(nx) < 0.44) return 0.12;
        const hole = Math.hypot(nx + 0.14, py + 0.25);
        if (hole < 0.12) return 0.15;
        return 0.78 + 0.22 * Math.sin(r * 6 - t * 2);
      }

      if (kind === "vinyl") {
        if (r > 0.72) return 0;
        if (r < 0.11) return 0.06;
        if (r < 0.24) return 0.92;
        const spin = ang + t * (state.playing ? 1.5 : 0.4);
        const groove = Math.sin(r * 38 - t * 3) * 0.22 + 0.72;
        const sheen = Math.pow(Math.max(0, Math.cos(spin * 2)), 4) * 0.45;
        const cutout = r > 0.28 && r < 0.62 && Math.sin(spin) > 0.55 && Math.cos(spin) < 0.2 ? 0.14 : 1;
        return Math.min(1, (groove + sheen + energy * 0.35) * cutout);
      }

      if (kind === "chords") {
        if (r > 0.72) return 0;
        const ring = Math.abs(r - 0.54) < 0.13 ? 0.85 : 0;
        let v = ring;
        for (let i = 0; i < 3; i += 1) {
          const rot = t * 0.55 + (i * Math.PI * 2) / 3;
          const cx = Math.cos(rot) * 0.34;
          const cy = Math.sin(rot) * 0.34;
          const d = Math.hypot(nx - cx, ny - cy);
          if (d < 0.21 + energy * 0.06) v = Math.max(v, 1 - d * 1.4);
        }
        if (r < 0.16) v *= 0.15;
        return v;
      }

      if (kind === "strings") {
        if (r > 0.72) return 0;
        let v = r > 0.58 ? 0.38 : 0.08;
        const fret = Math.abs(((ny + 0.8) % 0.36) - 0.18) < 0.025;
        if (fret && Math.abs(nx) < 0.52) v = Math.max(v, 0.42);
        for (let s = 0; s < 6; s += 1) {
          const sx = -0.42 + (s * 0.84) / 5;
          const vib = Math.sin(ny * 7 + t * (6 + s * 1.3)) * (0.015 + energy * 0.06);
          const dist = Math.abs(nx - (sx + vib));
          if (dist < 0.044) v = Math.max(v, 0.98 - dist * 12);
        }
        return v;
      }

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
      const dt = Math.min(0.05, Math.max(0.004, (nowMs - lastNow) * 0.001));
      lastNow = nowMs;
      const t = nowMs * 0.001;
      const kind = shapeRef.current;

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

      // Limpia ondas viejas (> 1.1 s)
      while (waves.length > 0 && nowMs - waves[0].at > 1100) waves.shift();
      orbitBoost *= Math.pow(0.18, dt);
      const baseOrbitSpeed = kind === "analyzing" ? 1.05 : 0.18 + smoothEnergy * 0.45;
      orbitPhase += (baseOrbitSpeed + orbitBoost) * dt;

      const cx = size * 0.5;
      const cy = size * 0.5;
      const orbitR = size * 0.465;

      // 1) Arcos orbitales + nodos satélite
      const a1 = orbitPhase;
      const a2 = a1 + Math.PI;
      ctx.lineWidth = 1;
      ctx.strokeStyle = kind === "analyzing"
        ? "rgba(110, 210, 240, 0.3)"
        : `rgba(255, 255, 255, ${(0.11 + orbitBoost * 0.1).toFixed(3)})`;

      ctx.beginPath();
      ctx.arc(cx, cy, orbitR, a1, a1 + 1.18);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(cx, cy, orbitR, a2, a2 + 1.18);
      ctx.stroke();

      for (const a of [a1 + 1.18, a2]) {
        const sx = cx + Math.cos(a) * orbitR;
        const sy = cy + Math.sin(a) * orbitR;
        ctx.fillStyle = kind === "analyzing" ? "rgba(125, 224, 255, 0.92)" : "rgba(255, 255, 255, 0.85)";
        ctx.beginPath();
        ctx.arc(sx, sy, 2.5 + smoothEnergy * 1.5 + orbitBoost * 0.7, 0, Math.PI * 2);
        ctx.fill();
      }

      // 2) Rejilla halftone con física de resortes (repulsión del cursor + ondas de clic)
      const pad = size * 0.12;
      const span = size - pad * 2;
      const step = span / (GRID - 1);
      const baseDotR = Math.max(1.15, step * 0.25);

      let idx = 0;
      for (let gy = 0; gy < GRID; gy += 1) {
        const ny = (gy / (GRID - 1)) * 2 - 1;
        const py = pad + gy * step;
        for (let gx = 0; gx < GRID; gx += 1) {
          const nx = (gx / (GRID - 1)) * 2 - 1;
          const px = pad + gx * step;

          const target = sampleShape(kind, nx, ny, t, smoothEnergy);

          // Fuerza magnética de repulsión del cursor
          let fx = 0;
          let fy = 0;
          let glow = 0;
          if (pointer.active) {
            const dx = nx - pointer.x;
            const dy = ny - pointer.y;
            const d = Math.hypot(dx, dy);
            if (d < 0.38 && d > 0.001) {
              const falloff = (1 - d / 0.38) * (1 - d / 0.38);
              fx += (dx / d) * falloff * 14;
              fy += (dy / d) * falloff * 14;
              glow = Math.max(glow, falloff * 0.65);
            }
          }

          // Ondas expansivas de clics
          for (const w of waves) {
            const age = (nowMs - w.at) * 0.001;
            const radius = age * 1.85;
            const dx = nx - w.nx;
            const dy = ny - w.ny;
            const d = Math.hypot(dx, dy);
            const band = Math.abs(d - radius);
            if (band < 0.18 && d > 0.001) {
              const fade = (1 - age / 1.1) * (1 - band / 0.18) * w.strength;
              fx += (dx / d) * fade * 18;
              fy += (dy / d) * fade * 18;
              glow = Math.max(glow, fade * 0.9);
            }
          }

          // Integración resorte-amortiguador suave
          velX[idx] = (velX[idx] + (fx - dispX[idx] * 0.24) * 0.35) * 0.78;
          velY[idx] = (velY[idx] + (fy - dispY[idx] * 0.24) * 0.35) * 0.78;
          dispX[idx] += velX[idx];
          dispY[idx] += velY[idx];

          curAlpha[idx] += (target - curAlpha[idx]) * 0.12;
          const targetScale = target > 0.04 ? 0.75 + target * 0.45 + smoothEnergy * 0.25 + glow * 0.65 : 0;
          curScale[idx] += (targetScale - curScale[idx]) * 0.14;

          const a = curAlpha[idx];
          if (a > 0.03) {
            const r = baseDotR * curScale[idx];
            const tuned = state.tuner && Math.abs(state.tuner.stringCents) <= 5;
            if (tuned && state.livePitchMidi !== null) {
              ctx.fillStyle = `rgba(110, 231, 183, ${Math.min(0.98, a * 0.95).toFixed(3)})`;
            } else if (kind === "analyzing") {
              ctx.fillStyle = `rgba(155, 224, 248, ${Math.min(0.95, a * (0.65 + glow * 0.4)).toFixed(3)})`;
            } else if (glow > 0.2) {
              ctx.fillStyle = `rgba(245, 250, 255, ${Math.min(0.98, a * (0.72 + glow * 0.45)).toFixed(3)})`;
            } else {
              const alpha = Math.min(0.92, a * (0.62 + smoothEnergy * 0.28));
              ctx.fillStyle = `rgba(222, 229, 236, ${alpha.toFixed(3)})`;
            }
            ctx.beginPath();
            ctx.arc(px + dispX[idx], py + dispY[idx], r, 0, Math.PI * 2);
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
      unsubImpulse();
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerleave", onLeave);
    };
  }, []);

  const handleOrbClick = (e: MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const nx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
    const ny = ((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 - 1;
    emitOrbImpulse(nx, ny, 1.35);
    // Nota pentatónica suave según la altura del clic
    const freqs = [220, 261.63, 293.66, 329.63, 392, 440];
    const idx = Math.max(0, Math.min(freqs.length - 1, Math.floor(((1 - ny) * 0.5) * freqs.length)));
    playClickPulse(freqs[idx]);
  };

  return (
    <canvas
      ref={canvasRef}
      className="dots-canvas"
      data-interactive="orb"
      title="Haz clic o mueve el cursor sobre el orbe"
      onClick={handleOrbClick}
    />
  );
}
