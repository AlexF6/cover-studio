import { useEffect, useRef, useSyncExternalStore } from "react";
import { engine } from "./engine.js";
import { getVersion, state, subscribe, type StudioState } from "./state.js";

/** Re-renderiza el componente cuando el estado del estudio cambia. */
export function useStudio(): StudioState {
  useSyncExternalStore(subscribe, getVersion);
  return state;
}

// ——— Bucle por frame único (medidores, cursor, canvases) ———

type FrameFn = (nowMs: number, songTime: number) => void;
const frameSubscribers = new Set<FrameFn>();
let rafId: number | null = null;

function tick(now: number): void {
  engine.pollInput(now);
  const t = engine.getSongTime();
  if (!state.playing) state.playTimeSec = t;
  frameSubscribers.forEach((fn) => fn(now, t));
  rafId = requestAnimationFrame(tick);
}

export function startFrameLoop(): void {
  if (rafId === null) rafId = requestAnimationFrame(tick);
}

/** Ejecuta `fn` en cada frame sin provocar renders de React. */
export function useFrame(fn: FrameFn): void {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    const wrapper: FrameFn = (now, t) => ref.current(now, t);
    frameSubscribers.add(wrapper);
    return () => {
      frameSubscribers.delete(wrapper);
    };
  }, []);
}

/** Canvas redibujado en cada frame. */
export function useFrameCanvas(draw: (canvas: HTMLCanvasElement, songTime: number, nowMs: number) => void) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useFrame((now, t) => {
    if (ref.current) draw(ref.current, t, now);
  });
  return ref;
}

/** Texto actualizado en cada frame (solo toca el DOM si cambia). */
export function useFrameText(get: (songTime: number, nowMs: number) => string) {
  const ref = useRef<HTMLElement | null>(null);
  useFrame((now, t) => {
    const el = ref.current;
    if (!el) return;
    const next = get(t, now);
    if (el.textContent !== next) el.textContent = next;
  });
  return ref;
}
