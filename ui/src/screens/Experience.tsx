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
    const clip = state.clipInfo?.wasClipped ? ` · RECORTE ${state.clipInfo.clipSec}S` : "";
    return `${status} · ${name.toUpperCase()}${clip} · ${bpm().toFixed(1)} BPM · ${key}`;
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
  const [hoverShape, setHoverShape] = useState<OrbShape | null>(null);
  const [hoverHint, setHoverHint] = useState<string>("");

  const key = detectedKey() || "—";
  const chordCount = s.analysis?.chords.length ?? 0;
  const noteCount = s.analysis?.notes.length ?? 0;

  const chooseDemo = async () => {
    setHoverShape(null);
    setHoverHint("");
    if (!s.songLoaded || s.trackHash !== DEMO_TRACK_HASH) {
      await loadDemoTrack(true);
    }
    if (!state.playing) engine.togglePlay();
    onStep(1);
  };

  const chooseStyle = (style: ChordStyle) => {
    setHoverShape(null);
    setHoverHint("");
    setChordStyle(style);
    onStep(2);
  };

  const activateMic = async () => {
    setHoverShape(null);
    setHoverHint("");
    if (!state.inputOpen) {
      const ok = await engine.openInput();
      if (ok) return;
    }
    onStep(3);
  };

  const onFilePicked = async (f: File) => {
    setHoverShape(null);
    setHoverHint("");
    emitOrbImpulse(0, 0, 1.3);
    await handleTrackUpload(f);
    if (state.songLoaded) {
      emitOrbImpulse(0, 0, 1.5);
      if (!state.playing) engine.togglePlay();
      onStep(1);
    }
  };

  const clipSummary = s.clipInfo?.wasClipped
    ? ` (recorte de ${s.clipInfo.clipSec} s de ${fmtTime(s.clipInfo.originalSec)})`
    : "";

  const contextLines = [
    "Hola, soy Cover Studio. Audio limpio, cero latencia y acordes en vivo.",
    `«${s.trackName || "expo.mp3"}» lista${clipSummary} — ${bpm().toFixed(1)} BPM · ${key} · ${chordCount} acordes y ${noteCount} notas extraídas.`,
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

  const baseShape: OrbShape = step === 0 && s.playing ? "vinyl" : (SHAPES[step] ?? "pick");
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
        <LiveTelemetry step={step} />
      </section>

      <section className="xp-right" aria-live="polite">
        {s.analyzing ? (
          <>
            <p className="xp-context">
              Analizando un recorte de los primeros {DEMO_CLIP_MAX_SEC} s de «{s.trackName}» para extraer acordes rápido en el navegador…
            </p>
            <div className="xp-dots" aria-hidden="true">
              {[0, 1, 2, 3].map((i) => (
                <span key={i} className="xp-dot active" />
              ))}
            </div>
            <h1 className="xp-headline">
              {s.analyzeStage || "Procesando acordes y tempo…"}
            </h1>
            <div className="xp-progress-wrap">
              <div className="xp-progress-track">
                <div className="xp-progress-fill" style={{ width: `${Math.max(8, Math.round(s.analyzeProgress * 100))}%` }} />
              </div>
              <div className="row" style={{ justifyContent: "space-between", width: "100%" }}>
                <span className="muted mono">RECORTE DEMO · HASTA {DEMO_CLIP_MAX_SEC} S</span>
                <span className="mono" style={{ fontSize: 13 }}>{Math.round(s.analyzeProgress * 100)} %</span>
              </div>
            </div>
          </>
        ) : (
          <>
            <p className="xp-context">{contextLines[step]}</p>

            <div className="xp-dots" aria-label={`Paso ${step + 1} de 4`}>
              {[0, 1, 2, 3].map((i) => (
                <button
                  key={i}
                  type="button"
                  data-interactive="dot"
                  className={`xp-dot ${i === step ? "active" : i < step ? "done" : ""}`}
                  aria-label={`Ir al paso ${i + 1}`}
                  onClick={() => {
                    emitOrbImpulse(0, 0, 0.9);
                    onStep(i);
                  }}
                />
              ))}
            </div>

            <h1 className="xp-headline">
              <TypewriterText text={prompts[step]} />
            </h1>

            <div className="xp-actions" key={`actions-${step}-${s.inputOpen}`}>
              {step === 0 && (
                <>
                  <ScrambleButton
                    label="Probar expo.mp3"
                    variant="solid"
                    toneHz={329.63}
                    onHover={preview("vinyl", "30 s · análisis precalculado en Rust (80.7 BPM · Fm · 40 acordes).")}
                    onClick={() => void chooseDemo()}
                  />
                  <ScrambleButton
                    label="Subir mi canción"
                    variant="muted"
                    delayMs={80}
                    toneHz={392}
                    onHover={preview("analyzing", `Recorta automáticamente los primeros ${DEMO_CLIP_MAX_SEC} s para extraer acordes y notas rápido en el navegador.`)}
                    onClick={() => fileRef.current?.click()}
                  />
                  <ScrambleButton
                    label="Entrar al atril"
                    variant="outline"
                    delayMs={160}
                    toneHz={440}
                    onHover={preview("stage", "Salta directo a la vista de acordes en vivo y tablatura.")}
                    onClick={() => goToScreen("play")}
                  />
                </>
              )}

              {step === 1 && (
                <>
                  <ScrambleButton
                    label="Acordes completos"
                    variant="solid"
                    toneHz={329.63}
                    onHover={preview("chords", "Diagramas abiertos y cejillas con capo automático.")}
                    onClick={() => chooseStyle("full")}
                  />
                  <ScrambleButton
                    label="Power chords (5)"
                    variant="muted"
                    delayMs={80}
                    toneHz={392}
                    onHover={preview("strings", "Quintas móviles en 6.ª y 5.ª cuerda para rock y punk.")}
                    onClick={() => chooseStyle("power")}
                  />
                  <ScrambleButton
                    label="Octavas (8)"
                    variant="outline"
                    delayMs={160}
                    toneHz={440}
                    onHover={preview("stage", "Octavas limpias y expresivas a lo largo del mástil.")}
                    onClick={() => chooseStyle("octave")}
                  />
                </>
              )}

              {step === 2 && (
                <>
                  <ScrambleButton
                    label={s.inputOpen ? "Continuar al escenario" : "Activar guitarra / micro"}
                    variant="solid"
                    toneHz={329.63}
                    disabled={s.inputOpening}
                    onHover={preview("strings", "Captura RAW sin noise suppression, eco ni AGC (configurable en Preparar).")}
                    onClick={() => void activateMic()}
                  />
                  {!s.inputOpen && (
                    <ScrambleButton
                      label="Explorar sin micro"
                      variant="muted"
                      delayMs={90}
                      toneHz={392}
                      onHover={preview("stage", "Puedes activar el micrófono o interfaz en cualquier momento con la tecla T.")}
                      onClick={() => onStep(3)}
                    />
                  )}
                  <ScrambleButton
                    label="Ir al atril ya"
                    variant="outline"
                    delayMs={160}
                    toneHz={440}
                    onHover={preview("stage", "Abre el atril de acordes inmediatamente.")}
                    onClick={() => goToScreen("play")}
                  />
                </>
              )}

              {step === 3 && (
                <>
                  <ScrambleButton
                    label="Entrar al atril (Tocar)"
                    variant="solid"
                    toneHz={329.63}
                    onHover={preview("stage", "Acorde actual + siguiente, diagrama, tablatura, tono y velocidad WSOLA.")}
                    onClick={() => goToScreen("play")}
                  />
                  <ScrambleButton
                    label="Abrir Estudio / Grabar"
                    variant="muted"
                    delayMs={80}
                    toneHz={392}
                    onHover={preview("vinyl", "Timeline multipasada, loop A/B, comping y exportación WAV 24-bit.")}
                    onClick={() => goToScreen("studio")}
                  />
                  <ScrambleButton
                    label="Rack / Ajustes"
                    variant="outline"
                    delayMs={160}
                    toneHz={440}
                    onHover={preview("strings", "Afinador por cuerdas, ganancia, efectos opcionales y calibración de latencia.")}
                    onClick={() => goToScreen("prepare")}
                  />
                </>
              )}
            </div>

            <p className="xp-hint mono">
              {hoverHint ||
                (step === 0
                  ? `Si subes un archivo propio, se procesará un recorte de hasta ${DEMO_CLIP_MAX_SEC} s para extraer acordes rápido.`
                  : "Consejo: mueve el cursor o haz clic sobre el orbe de la izquierda.")}
            </p>
          </>
        )}
      </section>
    </main>
  );
}
