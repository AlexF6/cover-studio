import { useEffect, useRef, useState } from "react";
import { DotOrb, type OrbShape } from "../components/DotOrb.js";
import { ScrambleButton } from "../components/ScrambleButton.js";
import { DEMO_CLIP_MAX_SEC } from "../lib/clientAnalyzer.js";
import {
  detectedKey,
  goToScreen,
  handleTrackUpload,
  loadDemoTrack,
  setChordStyle,
} from "../studio/actions.js";
import { DEMO_TRACK_HASH } from "../studio/demoBackend.js";
import { engine } from "../studio/engine.js";
import { useFrameText, useStudio } from "../studio/hooks.js";
import { emitOrbImpulse } from "../studio/uxFx.js";
import { bpm, fmtTime, state, type ChordStyle } from "../studio/state.js";

/** Texto revelado progresivamente letra a letra como en Psychoactive TADI. */
function TypewriterText({ text }: { text: string }) {
  const [shown, setShown] = useState("");
  useEffect(() => {
    setShown("");
    let i = 0;
    const id = window.setInterval(() => {
      i += 2;
      setShown(text.slice(0, i));
      if (i >= text.length) clearInterval(id);
    }, 16);
    return () => clearInterval(id);
  }, [text]);
  return (
    <span className="xp-prompt">
      {shown}
      {shown.length < text.length && <span className="xp-caret" aria-hidden="true" />}
    </span>
  );
}

function LiveTelemetry({ step }: { step: number }) {
  const ref = useFrameText(() => {
    if (state.analyzing) {
      const pct = Math.round(state.analyzeProgress * 100);
      return `PROCESANDO RECORTE (MÁX. ${DEMO_CLIP_MAX_SEC}S) · ${pct} %`;
    }
    if (step === 1 && state.inputOpen) {
      if (state.tuner && state.livePitchMidi !== null) {
        const c = Math.round(state.tuner.stringCents);
        const sign = c > 0 ? "+" : "";
        return `SEÑAL LIMPIA · CUERDA ${6 - state.tuner.stringIdx} (${state.tuner.stringNoteName}) · ${sign}${c}¢`;
      }
      return "SEÑAL LIMPIA ACTIVA · TOCA UNA CUERDA O HABLA";
    }
    const name = state.trackName || "expo.mp3";
    const key = detectedKey() || "Fm";
    const status = state.playing ? "REPRODUCIENDO EN BUCLE" : "LISTA";
    const clip = state.clipInfo?.wasClipped ? ` · RECORTE ${state.clipInfo.clipSec}S` : "";
    return `${status} · ${name.toUpperCase()}${clip} · ${bpm().toFixed(1)} BPM · ${key}`;
  });
  return <span ref={ref} className="xp-telemetry mono" />;
}

export function Experience({
  step,
  onStep,
}: {
  step: number;
  onStep: (next: number) => void;
}) {
  const s = useStudio();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [hoverShape, setHoverShape] = useState<OrbShape | null>(null);
  const [hoverHint, setHoverHint] = useState<string>("");

  const safeStep = Math.min(1, Math.max(0, step));
  const key = detectedKey() || "Fm";
  const chordCount = s.analysis?.chords.length ?? 40;

  /** 1 clic directo al atril con `expo.mp3` sonando en bucle. */
  const playDemoNow = async () => {
    setHoverShape(null);
    setHoverHint("");
    if (!s.songLoaded || s.trackHash !== DEMO_TRACK_HASH) {
      await loadDemoTrack(true);
    }
    if (!state.playing) engine.togglePlay();
    goToScreen("play");
  };

  /** Sube canción propia → extrae acordes en recorte de 45 s → entra directo al atril sonando. */
  const onFilePicked = async (f: File) => {
    setHoverShape(null);
    setHoverHint("");
    emitOrbImpulse(0, 0, 1.3);
    await handleTrackUpload(f);
    if (state.songLoaded) {
      emitOrbImpulse(0, 0, 1.5);
      if (!state.playing) engine.togglePlay();
      goToScreen("play");
    }
  };

  const pickStyle = (style: ChordStyle) => {
    setChordStyle(style);
    emitOrbImpulse(0, 0, 0.9);
  };

  const clipSummary = s.clipInfo?.wasClipped
    ? ` (recorte ${s.clipInfo.clipSec} s de ${fmtTime(s.clipInfo.originalSec)})`
    : "";

  const contextLines = [
    "Hola, soy Cover Studio. Acordes en vivo, tablatura, afinador y captura limpia.",
    `«${s.trackName || "expo.mp3"}»${clipSummary} · ${bpm().toFixed(1)} BPM · ${key} · ${chordCount} acordes listos.`,
  ];

  const prompts = [
    "«expo.mp3» ya está lista. ¿Entramos al atril a tocar?",
    "Ajusta el estilo de acordes o conecta tu guitarra y entra al escenario.",
  ];

  const baseShape: OrbShape = safeStep === 0 ? (s.playing ? "vinyl" : "pick") : s.inputOpen ? "strings" : "chords";
  const orbShape: OrbShape = s.analyzing ? "analyzing" : (hoverShape ?? baseShape);

  const preview = (shape: OrbShape | null, hint: string) => (on: boolean) => {
    setHoverShape(on ? shape : null);
    setHoverHint(on ? hint : "");
  };

  return (
    <main className="xp-stage">
      <input
        ref={fileRef}
        type="file"
        accept="audio/*,.mp3,.wav,.flac,.ogg,.m4a"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void onFilePicked(f);
        }}
      />

      <section className="xp-left" aria-label="Visualizador reactivo">
        <div className="xp-orb-wrap">
          <DotOrb shape={orbShape} />
        </div>
        <LiveTelemetry step={safeStep} />
      </section>

      <section className="xp-right" aria-live="polite">
        <p className="xp-context">{contextLines[safeStep]}</p>

        <div className="xp-dots" aria-label={`Paso ${safeStep + 1} de 2`}>
          {[0, 1].map((i) => (
            <button
              key={i}
              type="button"
              data-interactive="dot"
              className={`xp-dot ${i === safeStep ? "active" : i < safeStep ? "done" : ""}`}
              aria-label={i === 0 ? "Inicio" : "Ajuste rápido"}
              onClick={() => {
                emitOrbImpulse(0, 0, 0.9);
                onStep(i);
              }}
            />
          ))}
        </div>

        <h1 className="xp-headline">
          <TypewriterText text={prompts[safeStep]} />
        </h1>

        {safeStep === 0 ? (
          <div className="xp-actions xp-step-panel" key="step-0">
            <ScrambleButton
              label="Tocar expo.mp3 ahora"
              variant="solid"
              toneHz={329.63}
              onHover={preview("stage", "Abre el atril de inmediato con expo.mp3 sonando en bucle (80.7 BPM · Fm · 40 acordes).")}
              onClick={() => void playDemoNow()}
            />
            <ScrambleButton
              label="Subir mi canción"
              variant="muted"
              delayMs={70}
              toneHz={392}
              onHover={preview("analyzing", `Recorta los primeros ${DEMO_CLIP_MAX_SEC} s para extraer acordes rápido y abre el atril automáticamente.`)}
              onClick={() => fileRef.current?.click()}
            />
            <ScrambleButton
              label="Personalizar antes"
              variant="outline"
              delayMs={140}
              toneHz={440}
              onHover={preview("chords", "Elige estilo de acordes (Completos / Power / Octavas) o activa tu guitarra/micro.")}
              onClick={() => onStep(1)}
            />
          </div>
        ) : (
          <div className="field xp-step-panel" style={{ gap: 16 }} key="step-1">
            <div className="xp-actions">
              <ScrambleButton
                label="Completos"
                variant={s.chordStyle === "full" ? "solid" : "outline"}
                toneHz={329.63}
                onHover={preview("chords", "Acordes abiertos y cejillas con capo automático.")}
                onClick={() => pickStyle("full")}
              />
              <ScrambleButton
                label="Power (5)"
                variant={s.chordStyle === "power" ? "solid" : "outline"}
                delayMs={60}
                toneHz={392}
                onHover={preview("strings", "Power chords en 6.ª y 5.ª cuerda para rock y punk.")}
                onClick={() => pickStyle("power")}
              />
              <ScrambleButton
                label="Octavas (8)"
                variant={s.chordStyle === "octave" ? "solid" : "outline"}
                delayMs={120}
                toneHz={440}
                onHover={preview("stage", "Octavas limpias y expresivas a lo largo del mástil.")}
                onClick={() => pickStyle("octave")}
              />
            </div>

            <div className="xp-actions">
              <ScrambleButton
                label="Entrar al atril (Tocar)"
                variant="solid"
                toneHz={440}
                onHover={preview("stage", "Ir al atril de acordes en vivo y tablatura.")}
                onClick={() => {
                  if (!state.playing && state.songLoaded) engine.togglePlay();
                  goToScreen("play");
                }}
              />
              <ScrambleButton
                label={s.inputOpen ? "Micro activo ✓" : "Activar guitarra / micro"}
                variant="muted"
                delayMs={70}
                toneHz={349.23}
                disabled={s.inputOpening}
                onHover={preview("strings", "Sonido limpio por defecto (sin noise suppression ni efectos).")}
                onClick={() => void engine.openInput()}
              />
              <ScrambleButton
                label="Estudio / Grabar"
                variant="outline"
                delayMs={140}
                toneHz={293.66}
                onHover={preview("vinyl", "Timeline multipasada, loop A/B y exportación WAV 24-bit.")}
                onClick={() => goToScreen("studio")}
              />
            </div>
          </div>
        )}

        <p className="xp-hint mono">
          {hoverHint ||
            (safeStep === 0
              ? `1 clic para tocar ahora. Si subes una canción propia, se analiza un recorte de hasta ${DEMO_CLIP_MAX_SEC} s.`
              : "Consejo: haz clic o mueve el cursor sobre el orbe de la izquierda.")}
        </p>
      </section>
    </main>
  );
}
