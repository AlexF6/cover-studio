import { useEffect, useRef, useState } from "react";
import { setPractice } from "../studio/actions.js";
import { useStudio } from "../studio/hooks.js";

export const SPEED_MIN = 0.5;
export const SPEED_MAX = 1.5;
const PRESETS = [0.5, 0.6, 0.7, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5];

export function clampSpeed(v: number): number {
  return Math.round(Math.min(SPEED_MAX, Math.max(SPEED_MIN, v)) * 100) / 100;
}

export function fmtSpeed(v: number): string {
  return `${Math.round(v * 100) / 100}×`;
}

/**
 * Velocidad de práctica sin cambiar el tono: botón que abre un panel con ± de 0.05, deslizador,
 * valor libre (p. ej. 1.05) y atajos de uso común. El audio se renderiza al confirmar, no mientras se arrastra.
 */
export function SpeedControl() {
  const s = useStudio();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<number | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const busy = s.renderingPractice || s.recording;
  const value = draft ?? s.speed;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const commit = (v: number) => {
    const next = clampSpeed(v);
    setDraft(null);
    if (Math.abs(next - s.speed) > 0.001) void setPractice(s.transpose, next, s.practiceMix);
  };
  const nudge = (delta: number) => commit(Math.round((s.speed + delta) * 100) / 100);

  return (
    <div ref={box} className="speed-control">
      <button
        type="button"
        className="btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={busy}
        onClick={() => setOpen((o) => !o)}
        title="Velocidad de práctica sin cambiar el tono ( [ y ] ajustan 0.05 )"
      >
        Velocidad <strong className="mono">{fmtSpeed(s.speed)}</strong>
      </button>
      {open && (
        <div className="speed-pop" role="dialog" aria-label="Velocidad de práctica">
          <div className="row" style={{ justifyContent: "center", gap: 10 }}>
            <button type="button" className="btn btn-icon" aria-label="Bajar 0.05" disabled={busy || s.speed <= SPEED_MIN} onClick={() => nudge(-0.05)}>
              −
            </button>
            <label className="speed-value">
              <span className="sr-only">Velocidad exacta</span>
              <input
                key={s.speed}
                className="speed-input mono"
                inputMode="decimal"
                defaultValue={s.speed.toFixed(2)}
                disabled={busy}
                onBlur={(e) => {
                  const v = Number(e.target.value.replace(",", "."));
                  if (Number.isFinite(v)) commit(v);
                  else e.target.value = s.speed.toFixed(2);
                }}
                onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
              />
              <span className="muted">×</span>
            </label>
            <button type="button" className="btn btn-icon" aria-label="Subir 0.05" disabled={busy || s.speed >= SPEED_MAX} onClick={() => nudge(0.05)}>
              +
            </button>
          </div>
          <input
            type="range"
            min={SPEED_MIN}
            max={SPEED_MAX}
            step={0.05}
            value={value}
            disabled={busy}
            aria-label="Velocidad"
            onChange={(e) => setDraft(Number(e.target.value))}
            onPointerUp={(e) => commit(Number((e.target as HTMLInputElement).value))}
            onKeyUp={(e) => commit(Number((e.target as HTMLInputElement).value))}
            style={{ width: "100%" }}
          />
          <div className="meter-scale">
            <span>{fmtSpeed(SPEED_MIN)}</span>
            <span>{draft !== null ? `Suelta para aplicar ${fmtSpeed(draft)}` : "1×"}</span>
            <span>{fmtSpeed(SPEED_MAX)}</span>
          </div>
          <div className="speed-presets" role="group" aria-label="Velocidades habituales">
            {PRESETS.map((p) => (
              <button key={p} type="button" className="btn btn-sm" aria-pressed={Math.abs(p - s.speed) < 0.001} disabled={busy} onClick={() => commit(p)}>
                {p}
              </button>
            ))}
          </div>
          <span className="muted">Cada velocidad nueva se prepara en unos segundos y queda en caché. Se graba siempre a 1×.</span>
        </div>
      )}
    </div>
  );
}
