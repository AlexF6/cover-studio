import { useEffect, useRef, useState } from "react";

const GLYPHS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789#$%&({^!<>/*";

/**
 * Botón píldora monocromático con animación de decodificación tipo terminal/scramble
 * al aparecer y al pasar el ratón (como los botones de Psychoactive TADI).
 */
export function ScrambleButton({
  label,
  variant = "solid",
  onClick,
  disabled = false,
  delayMs = 0,
}: {
  label: string;
  variant?: "solid" | "muted" | "outline";
  onClick: () => void;
  disabled?: boolean;
  delayMs?: number;
}) {
  const [text, setText] = useState(label);
  const rafRef = useRef<number>(0);

  const runScramble = (durationMs = 420) => {
    cancelAnimationFrame(rafRef.current);
    const upper = label.toUpperCase();
    const start = performance.now();
    const tick = (now: number) => {
      const p = Math.min(1, (now - start) / durationMs);
      const revealed = Math.floor(p * upper.length);
      let out = "";
      for (let i = 0; i < upper.length; i += 1) {
        const ch = upper[i];
        if (ch === " " || i < revealed) out += ch;
        else out += GLYPHS[Math.floor((now * 0.05 + i * 7) % GLYPHS.length)];
      }
      setText(out);
      if (p < 1) rafRef.current = requestAnimationFrame(tick);
      else setText(upper);
    };
    rafRef.current = requestAnimationFrame(tick);
  };

  useEffect(() => {
    const timer = window.setTimeout(() => runScramble(460), delayMs);
    return () => {
      clearTimeout(timer);
      cancelAnimationFrame(rafRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [label]);

  return (
    <button
      type="button"
      className={`xp-pill xp-pill--${variant}`}
      disabled={disabled}
      onMouseEnter={() => runScramble(300)}
      onClick={onClick}
    >
      {text}
    </button>
  );
}
