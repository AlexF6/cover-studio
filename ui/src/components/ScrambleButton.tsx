import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { emitOrbImpulse, playClickPulse, playHoverTick } from "../studio/uxFx.js";

const GLYPHS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789#$%&({^!<>/*";

/**
 * Botón píldora monocromático inmersivo:
 * - Atracción magnética suave hacia el cursor (`translate3d`) + resplandor que sigue el puntero
 * - Animación scramble/decode al montar y al entrar el puntero (sin saltar el ancho)
 * - Micro-sonido táctil en hover/clic + onda expansiva hacia el orbe halftone y la niebla
 */
export function ScrambleButton({
  label,
  variant = "solid",
  onClick,
  onHover,
  disabled = false,
  delayMs = 0,
  toneHz = 330,
}: {
  label: string;
  variant?: "solid" | "muted" | "outline";
  onClick: () => void;
  onHover?: (hovering: boolean) => void;
  disabled?: boolean;
  delayMs?: number;
  toneHz?: number;
}) {
  const upper = label.toUpperCase();
  const [text, setText] = useState(upper);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const rafRef = useRef<number>(0);

  const runScramble = (durationMs = 380) => {
    cancelAnimationFrame(rafRef.current);
    const start = performance.now();
    const tick = (now: number) => {
      const p = Math.min(1, (now - start) / durationMs);
      const revealed = Math.floor(p * upper.length);
      let out = "";
      for (let i = 0; i < upper.length; i += 1) {
        const ch = upper[i];
        if (ch === " " || i < revealed) out += ch;
        else out += GLYPHS[Math.floor((now * 0.055 + i * 7) % GLYPHS.length)];
      }
      setText(out);
      if (p < 1) rafRef.current = requestAnimationFrame(tick);
      else setText(upper);
    };
    rafRef.current = requestAnimationFrame(tick);
  };

  useEffect(() => {
    const timer = window.setTimeout(() => runScramble(440), delayMs);
    return () => {
      clearTimeout(timer);
      cancelAnimationFrame(rafRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [upper]);

  const handlePointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (disabled) return;
    const el = btnRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const rx = (e.clientX - r.left) / Math.max(1, r.width);
    const ry = (e.clientY - r.top) / Math.max(1, r.height);
    const dx = (rx - 0.5) * 12;
    const dy = (ry - 0.5) * 8;
    el.style.setProperty("--mx", `${(rx * 100).toFixed(1)}%`);
    el.style.setProperty("--my", `${(ry * 100).toFixed(1)}%`);
    el.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0)`;
  };

  const handlePointerEnter = () => {
    if (disabled) return;
    runScramble(260);
    playHoverTick(toneHz * 2);
    onHover?.(true);
  };

  const handlePointerLeave = () => {
    const el = btnRef.current;
    if (el) el.style.transform = "translate3d(0, 0, 0)";
    onHover?.(false);
  };

  const handleClick = () => {
    if (disabled) return;
    playClickPulse(toneHz);
    emitOrbImpulse(0, 0, 1.15);
    const el = btnRef.current;
    if (el) {
      el.classList.remove("xp-pill--pulse");
      void el.offsetWidth;
      el.classList.add("xp-pill--pulse");
    }
    onClick();
  };

  return (
    <button
      ref={btnRef}
      type="button"
      className={`xp-pill xp-pill--${variant}`}
      data-interactive="pill"
      disabled={disabled}
      onPointerEnter={handlePointerEnter}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      onClick={handleClick}
    >
      <span className="xp-pill__glow" aria-hidden="true" />
      <span className="xp-pill__label">{text}</span>
    </button>
  );
}
