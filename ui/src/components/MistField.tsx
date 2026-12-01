import { useEffect, useRef } from "react";
import { state } from "../studio/state.js";
import { subscribeOrbImpulse } from "../studio/uxFx.js";
import { getOutputEnergy } from "../studio/webEngine.js";

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  baseVx: number;
  baseVy: number;
  r: number;
  alpha: number;
  tint: boolean;
}

/**
 * Fondo atmosférico dual:
 * 1) Niebla volumétrica azul-petróleo sobre obsidiana `#101012`
 * 2) Campo de partículas flotantes que reaccionan al hover del cursor, a los clics y al audio
 * 3) Textura de scanlines sutiles
 */
export function MistField() {
  const mistRef = useRef<HTMLCanvasElement | null>(null);
  const particlesRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const mistCanvas = mistRef.current;
    const partCanvas = particlesRef.current;
    if (!mistCanvas || !partCanvas) return;
    const mCtx = mistCanvas.getContext("2d");
    const pCtx = partCanvas.getContext("2d");
    if (!mCtx || !pCtx) return;

    let raf = 0;
    let mx = 0.35;
    let my = 0.55;
    let tx = mx;
    let ty = my;
    let pointerX = -9999;
    let pointerY = -9999;
    let pointerVx = 0;
    let pointerVy = 0;
    let pointerActive = false;
    let smoothEnergy = 0;
    let pulseBoost = 0;
    let vw = window.innerWidth;
    let vh = window.innerHeight;

    const particles: Particle[] = [];
    const initParticles = () => {
      particles.length = 0;
      const count = Math.min(110, Math.max(55, Math.round((vw * vh) / 14500)));
      for (let i = 0; i < count; i += 1) {
        const angle = Math.random() * Math.PI * 2;
        const speed = 0.12 + Math.random() * 0.28;
        const bvx = Math.cos(angle) * speed;
        const bvy = Math.sin(angle) * speed - 0.06;
        particles.push({
          x: Math.random() * vw,
          y: Math.random() * vh,
          vx: bvx,
          vy: bvy,
          baseVx: bvx,
          baseVy: bvy,
          r: 0.9 + Math.random() * 1.7,
          alpha: 0.16 + Math.random() * 0.36,
          tint: Math.random() < 0.45,
        });
      }
    };

    const resize = () => {
      vw = window.innerWidth;
      vh = window.innerHeight;
      mistCanvas.width = Math.max(360, Math.round(vw * 0.5));
      mistCanvas.height = Math.max(240, Math.round(vh * 0.5));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      partCanvas.width = Math.round(vw * dpr);
      partCanvas.height = Math.round(vh * dpr);
      pCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      initParticles();
    };
    resize();
    window.addEventListener("resize", resize);

    const unsubPulse = subscribeOrbImpulse((imp) => {
      pulseBoost = Math.min(0.65, pulseBoost + 0.38 * imp.strength);
      const cx = pointerActive ? pointerX : vw * 0.32;
      const cy = pointerActive ? pointerY : vh * 0.5;
      for (const p of particles) {
        const dx = p.x - cx;
        const dy = p.y - cy;
        const d = Math.hypot(dx, dy);
        if (d < 340 && d > 1) {
          const push = (1 - d / 340) * 3.4 * imp.strength;
          p.vx += (dx / d) * push;
          p.vy += (dy / d) * push;
        }
      }
    });

    const onMove = (e: PointerEvent) => {
      tx = e.clientX / Math.max(1, vw);
      ty = e.clientY / Math.max(1, vh);
      if (pointerActive) {
        pointerVx = Math.max(-24, Math.min(24, e.clientX - pointerX));
        pointerVy = Math.max(-24, Math.min(24, e.clientY - pointerY));
      }
      pointerX = e.clientX;
      pointerY = e.clientY;
      pointerActive = true;
    };
    const onLeave = () => {
      pointerActive = false;
      pointerVx = 0;
      pointerVy = 0;
    };
    window.addEventListener("pointermove", onMove, { passive: true });
    document.addEventListener("mouseleave", onLeave);

    const blobs = [
      { bx: 0.24, by: 0.72, rx: 0.44, speed: 0.00022, ph: 0.2, hue: "18, 66, 94", alpha: 0.38 },
      { bx: 0.32, by: 0.42, rx: 0.36, speed: 0.00018, ph: 2.1, hue: "22, 82, 108", alpha: 0.28 },
      { bx: 0.68, by: 0.64, rx: 0.38, speed: 0.00015, ph: 4.0, hue: "14, 52, 74", alpha: 0.24 },
      { bx: 0.48, by: 0.85, rx: 0.42, speed: 0.00026, ph: 5.3, hue: "26, 98, 124", alpha: 0.2 },
    ];

    const draw = (now: number) => {
      mx += (tx - mx) * 0.03;
      my += (ty - my) * 0.03;
      pointerVx *= 0.85;
      pointerVy *= 0.85;

      const rawEnergy = Math.max(getOutputEnergy(), state.levels[0] * 0.9, state.levels[1] * 0.9, pulseBoost);
      pulseBoost *= 0.93;
      smoothEnergy += (rawEnergy - smoothEnergy) * 0.1;

      // 1) Niebla volumétrica
      const mw = mistCanvas.width;
      const mh = mistCanvas.height;
      mCtx.fillStyle = "#101012";
      mCtx.fillRect(0, 0, mw, mh);

      mCtx.globalCompositeOperation = "screen";
      for (const b of blobs) {
        const t = now * b.speed + b.ph;
        const cx = (b.bx + Math.sin(t) * 0.09 + (mx - 0.5) * 0.08) * mw;
        const cy = (b.by + Math.cos(t * 0.83) * 0.08 + (my - 0.5) * 0.06) * mh;
        const rad = b.rx * Math.max(mw, mh) * (1 + smoothEnergy * 0.22 + Math.sin(t * 1.4) * 0.05);
        const a = Math.min(0.65, b.alpha * (1 + smoothEnergy * 0.75));
        const grad = mCtx.createRadialGradient(cx, cy, 0, cx, cy, rad);
        grad.addColorStop(0, `rgba(${b.hue}, ${a.toFixed(3)})`);
        grad.addColorStop(0.5, `rgba(${b.hue}, ${(a * 0.35).toFixed(3)})`);
        grad.addColorStop(1, "rgba(16, 16, 18, 0)");
        mCtx.fillStyle = grad;
        mCtx.fillRect(0, 0, mw, mh);
      }
      mCtx.globalCompositeOperation = "source-over";

      // 2) Partículas flotantes reactivas al hover + filamentos sutiles alrededor del cursor
      pCtx.clearRect(0, 0, vw, vh);
      const hoverRadius = 175;
      const near: Particle[] = [];

      for (const p of particles) {
        let boost = 0;
        if (pointerActive) {
          const dx = p.x - pointerX;
          const dy = p.y - pointerY;
          const d = Math.hypot(dx, dy);
          if (d < hoverRadius && d > 0.5) {
            const falloff = 1 - d / hoverRadius;
            // Repulsión suave + ligero arrastre con la dirección del cursor
            p.vx += (dx / d) * falloff * 0.42 + pointerVx * falloff * 0.025;
            p.vy += (dy / d) * falloff * 0.42 + pointerVy * falloff * 0.025;
            boost = falloff;
            near.push(p);
          }
        }

        // Retorno elástico hacia la deriva orgánica base + pulso de audio
        const speedBoost = 1 + smoothEnergy * 1.4;
        p.vx += (p.baseVx * speedBoost - p.vx) * 0.04;
        p.vy += (p.baseVy * speedBoost - p.vy) * 0.04;
        p.x += p.vx;
        p.y += p.vy;

        // Wrap suave por los bordes del viewport
        if (p.x < -20) p.x = vw + 20;
        else if (p.x > vw + 20) p.x = -20;
        if (p.y < -20) p.y = vh + 20;
        else if (p.y > vh + 20) p.y = -20;

        const alpha = Math.min(0.92, p.alpha + boost * 0.5 + smoothEnergy * 0.22);
        const radius = p.r * (1 + boost * 0.65 + smoothEnergy * 0.3);
        pCtx.fillStyle = p.tint
          ? `rgba(135, 215, 240, ${alpha.toFixed(3)})`
          : `rgba(232, 238, 246, ${alpha.toFixed(3)})`;
        pCtx.beginPath();
        pCtx.arc(p.x, p.y, radius, 0, Math.PI * 2);
        pCtx.fill();
      }

      // Conexiones finas solo entre las partículas despertadas por el cursor
      if (near.length > 1) {
        pCtx.lineWidth = 0.7;
        for (let i = 0; i < near.length; i += 1) {
          for (let j = i + 1; j < near.length; j += 1) {
            const d = Math.hypot(near[i].x - near[j].x, near[i].y - near[j].y);
            if (d < 105) {
              const a = (1 - d / 105) * 0.22;
              pCtx.strokeStyle = `rgba(150, 220, 245, ${a.toFixed(3)})`;
              pCtx.beginPath();
              pCtx.moveTo(near[i].x, near[i].y);
              pCtx.lineTo(near[j].x, near[j].y);
              pCtx.stroke();
            }
          }
        }
      }

      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      unsubPulse();
      window.removeEventListener("resize", resize);
      window.removeEventListener("pointermove", onMove);
      document.removeEventListener("mouseleave", onLeave);
    };
  }, []);

  return (
    <div className="site-mist" aria-hidden="true">
      <canvas ref={mistRef} className="mist-field__canvas" />
      <canvas ref={particlesRef} className="mist-field__particles" />
      <div className="site-mist__scan" />
    </div>
  );
}
