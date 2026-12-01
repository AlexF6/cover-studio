import { useEffect, useRef, useState } from "react";
import { DotOrb, type OrbShape } from "../components/DotOrb.js";
import { ScrambleButton } from "../components/ScrambleButton.js";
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
import { bpm, state, type ChordStyle } from "../studio/state.js";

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
    }, 18);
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
    if (step === 2 && state.inputOpen) {
      if (state.tuner && state.livePitchMidi !== null) {
        const c = Math.round(state.tuner.stringCents);
        const sign = c > 0 ? "+" : "";
        return `SEÑAL LIMPIA · CUERDA ${6 - state.tuner.stringIdx} (${state.tuner.stringNoteName}) · ${sign}${c}¢`;
      }
      return "SEÑAL LIMPIA ACTIVA · TOCA UNA CUERDA O HABLA";
    }
    const name = state.trackName || "expo.mp3";
    const key = detectedKey() || "Fm";
    const status = state.playing ? "REPRODUCIENDO" : "LISTA";
    return `${status} · ${name.toUpperCase()} · ${bpm().toFixed(1)} BPM · ${key}`;
  });
  return <span ref={ref} className="xp-telemetry mono" />;
}

const SHAPES: OrbShape[] = ["pick", "chords", "strings", "stage"];

export function Experience({
  step,
  onStep,
}: {
  step: number;
  onStep: (next: number) => void;
}) {
  const s = useStudio();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const key = detectedKey() || "Fm";
  const chordCount = s.analysis?.chords.length ?? 40;
  const noteCount = s.analysis?.notes.length ?? 44;

  const chooseDemo = async () => {
    if (!s.songLoaded || s.trackHash !== DEMO_TRACK_HASH) {
      await loadDemoTrack(true);
    }
    if (!state.playing) engine.togglePlay();
    onStep(1);
  };

  const chooseStyle = (style: ChordStyle) => {
    setChordStyle(style);
    onStep(2);
  };

  const activateMic = async () => {
    if (!state.inputOpen) {
      const ok = await engine.openInput();
      if (ok) return; // Deja al usuario ver el afinador vivo un segundo antes de pulsar Continuar
    }
    onStep(3);
  };

  const contextLines = [
    "Hola, soy Cover Studio. Audio limpio, cero latencia y acordes en vivo.",
    `«${s.trackName || "expo.mp3"}» lista — ${bpm().toFixed(1)} BPM · ${key} · ${chordCount} acordes y ${noteCount} notas analizadas en Rust.`,
    "Entrada configurada en sonido limpio por defecto: sin noise suppression ni efectos.",
    "Todo afinado. Atril de acordes, tablatura, cambio de velocidad/tono WSOLA y grabador 24-bit.",
  ];

  const prompts = [
    "¿Probamos con la pista de ejemplo o prefieres subir tu canción?",
    "Elige cómo quieres ver los acordes en tu mástil.",
    s.inputOpen
      ? "Tu entrada está activa y reaccionando al orbe. ¿Listo para el escenario?"
      : "¿Conectamos tu guitarra o micrófono para el afinador en vivo?",
    "El escenario es tuyo. ¿Dónde quieres empezar?",
  ];

  const orbShape: OrbShape = step === 0 && s.playing ? "vinyl" : (SHAPES[step] ?? "pick");

  return (
    <main className="xp-stage">
      <input
        ref={fileRef}
        type="file"
        accept="audio/*,.mp3,.wav,.flac,.ogg,.m4a"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) {
            void handleTrackUpload(f).then(() => {
              if (!state.playing) engine.togglePlay();
              onStep(1);
            });
          }
        }}
      />

      <section className="xp-left" aria-label="Visualizador reactivo">
        <div className="xp-orb-wrap">
          <DotOrb shape={orbShape} />
        </div>
        <LiveTelemetry step={step} />
      </section>

      <section className="xp-right" aria-live="polite">
        <p className="xp-context">{contextLines[step]}</p>

        <div className="xp-dots" aria-label={`Paso ${step + 1} de 4`}>
          {[0, 1, 2, 3].map((i) => (
            <button
              key={i}
              type="button"
              className={`xp-dot ${i === step ? "active" : i < step ? "done" : ""}`}
              aria-label={`Ir al paso ${i + 1}`}
              onClick={() => onStep(i)}
            />
          ))}
        </div>

        <h1 className="xp-headline">
          <TypewriterText text={prompts[step]} />
        </h1>

        <div className="xp-actions" key={`actions-${step}-${s.inputOpen}`}>
          {step === 0 && (
            <>
              <ScrambleButton label="Probar expo.mp3" variant="solid" onClick={() => void chooseDemo()} />
              <ScrambleButton label="Subir mi canción" variant="muted" delayMs={80} onClick={() => fileRef.current?.click()} />
              <ScrambleButton label="Entrar al atril" variant="outline" delayMs={160} onClick={() => goToScreen("play")} />
            </>
          )}

          {step === 1 && (
            <>
              <ScrambleButton label="Acordes completos" variant="solid" onClick={() => chooseStyle("full")} />
              <ScrambleButton label="Power chords (5)" variant="muted" delayMs={80} onClick={() => chooseStyle("power")} />
              <ScrambleButton label="Octavas (8)" variant="outline" delayMs={160} onClick={() => chooseStyle("octave")} />
            </>
          )}

          {step === 2 && (
            <>
              <ScrambleButton
                label={s.inputOpen ? "Continuar al escenario" : "Activar guitarra / micro"}
                variant="solid"
                disabled={s.inputOpening}
                onClick={() => void activateMic()}
              />
              {!s.inputOpen && (
                <ScrambleButton label="Explorar sin micro" variant="muted" delayMs={90} onClick={() => onStep(3)} />
              )}
              <ScrambleButton label="Ir al atril ya" variant="outline" delayMs={160} onClick={() => goToScreen("play")} />
            </>
          )}

          {step === 3 && (
            <>
              <ScrambleButton label="Entrar al atril (Tocar)" variant="solid" onClick={() => goToScreen("play")} />
              <ScrambleButton label="Abrir Estudio / Grabar" variant="muted" delayMs={80} onClick={() => goToScreen("studio")} />
              <ScrambleButton label="Rack / Ajustes" variant="outline" delayMs={160} onClick={() => goToScreen("prepare")} />
            </>
          )}
        </div>
      </section>
    </main>
  );
}
