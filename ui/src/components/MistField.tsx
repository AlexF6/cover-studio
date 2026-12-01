import { useEffect, useRef } from "react";
import { state } from "../studio/state.js";
import { subscribeOrbImpulse } from "../studio/uxFx.js";
import { getOutputEnergy } from "../studio/webEngine.js";

/**
 * Campo atmosférico de niebla volumétrica azul-petróleo sobre obsidiana `#101012` + scanlines sutiles,
 * inspirado en `site-mist / mist-field__canvas`. Reacciona suavemente al cursor y a la energía del audio.
 */
export function MistField() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let raf = 0;
    let mx = 0.35;
    let my = 0.55;
    let tx = mx;
    let ty = my;
    let smoothEnergy = 0;
    let pulseBoost = 0;
    const unsubPulse = subscribeOrbImpulse((imp) => {
      pulseBoost = Math.min(0.65, pulseBoost + 0.38 * imp.strength);
    });

    const resize = () => {
      // Baja resolución interna (estilo mist-field 720x450) estirada por CSS = niebla orgánica y ultra rápida
      canvas.width = Math.max(360, Math.round(window.innerWidth * 0.5));
      canvas.height = Math.max(240, Math.round(window.innerHeight * 0.5));
    };
    resize();
    window.addEventListener("resize", resize);

    const onMove = (e: PointerEvent) => {
      tx = e.clientX / Math.max(1, window.innerWidth);
      ty = e.clientY / Math.max(1, window.innerHeight);
    };
    window.addEventListener("pointermove", onMove, { passive: true });

    const blobs = [
      { bx: 0.24, by: 0.72, rx: 0.44, speed: 0.00022, ph: 0.2, hue: "18, 66, 94", alpha: 0.38 },
      { bx: 0.32, by: 0.42, rx: 0.36, speed: 0.00018, ph: 2.1, hue: "22, 82, 108", alpha: 0.28 },
      { bx: 0.68, by: 0.64, rx: 0.38, speed: 0.00015, ph: 4.0, hue: "14, 52, 74", alpha: 0.24 },
      { bx: 0.48, by: 0.85, rx: 0.42, speed: 0.00026, ph: 5.3, hue: "26, 98, 124", alpha: 0.2 },
    ];

    const draw = (now: number) => {
      mx += (tx - mx) * 0.03;
      my += (ty - my) * 0.03;

      const rawEnergy = Math.max(getOutputEnergy(), state.levels[0] * 0.9, state.levels[1] * 0.9, pulseBoost);
      pulseBoost *= 0.93;
      smoothEnergy += (rawEnergy - smoothEnergy) * 0.1;

      const w = canvas.width;
      const h = canvas.height;
      ctx.fillStyle = "#101012";
      ctx.fillRect(0, 0, w, h);

      ctx.globalCompositeOperation = "screen";
      for (const b of blobs) {
        const t = now * b.speed + b.ph;
        const cx = (b.bx + Math.sin(t) * 0.09 + (mx - 0.5) * 0.08) * w;
        const cy = (b.by + Math.cos(t * 0.83) * 0.08 + (my - 0.5) * 0.06) * h;
        const rad = b.rx * Math.max(w, h) * (1 + smoothEnergy * 0.22 + Math.sin(t * 1.4) * 0.05);
        const a = Math.min(0.65, b.alpha * (1 + smoothEnergy * 0.75));
        const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, rad);
        grad.addColorStop(0, `rgba(${b.hue}, ${a.toFixed(3)})`);
        grad.addColorStop(0.5, `rgba(${b.hue}, ${(a * 0.35).toFixed(3)})`);
        grad.addColorStop(1, "rgba(16, 16, 18, 0)");
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, w, h);
      }
      ctx.globalCompositeOperation = "source-over";

      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      unsubPulse();
      window.removeEventListener("resize", resize);
      window.removeEventListener("pointermove", onMove);
    };
  }, []);

  return (
    <div className="site-mist" aria-hidden="true">
      <canvas ref={canvasRef} className="mist-field__canvas" />
      <div className="site-mist__scan" />
    </div>
  );
}
