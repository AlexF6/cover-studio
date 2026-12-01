import { useEffect, useRef, useState } from "react";
import { DiagnosticsModal, HelpModal, ToastView } from "./components/common.js";
import { CursorAura } from "./components/CursorAura.js";
import { ExperienceMenu } from "./components/ExperienceMenu.js";
import { MistField } from "./components/MistField.js";
import { Experience } from "./screens/Experience.js";
import { Play } from "./screens/Play.js";
import { Prepare } from "./screens/Prepare.js";
import { Studio } from "./screens/Studio.js";
import { DEMO_CLIP_MAX_SEC } from "./lib/clientAnalyzer.js";
import { goToScreen, installShortcuts, loadAiStatus, loadDemoTrack, loadProbe } from "./studio/actions.js";
import { initBackend, isStaticDemo, isTauri } from "./studio/api.js";
import { engine, selectEngine } from "./studio/engine.js";
import { startFrameLoop, useStudio } from "./studio/hooks.js";
import { emitOrbImpulse, playClickPulse, playHoverTick } from "./studio/uxFx.js";
import { savePrefs, state, update, type Screen } from "./studio/state.js";

const SCREENS: Array<{ id: Screen; label: string }> = [
  { id: "experience", label: "Inicio" },
  { id: "play", label: "Tocar" },
  { id: "studio", label: "Estudio" },
  { id: "prepare", label: "Preparar" },
];

export function App() {
  const s = useStudio();
  const [xpStep, setXpStep] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const lastVolRef = useRef(0.8);

  const setVolume = (v: number) => {
    const clamped = Math.max(0, Math.min(1.2, v));
    if (clamped > 0.01) lastVolRef.current = clamped;
    update(() => engine.setBackingVolume(clamped));
  };

  const toggleMute = () => {
    playClickPulse(311.13);
    if (state.backingVolume > 0.01) {
      lastVolRef.current = state.backingVolume;
      setVolume(0);
    } else {
      setVolume(lastVolRef.current || 0.8);
    }
    savePrefs();
  };

  useEffect(() => {
    let cancelled = false;
    const uninstall = installShortcuts();
    startFrameLoop();
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("keydown", onEsc);
    void (async () => {
      const backendReady = initBackend().catch((err) => {
        if (!cancelled) {
          update((st) => (st.toast = { id: Date.now(), text: `No se pudo iniciar el backend de análisis: ${String(err)}`, kind: "error" }));
        }
      });
      if (isTauri() && state.engineKind === "native") await selectEngine("native");
      else state.engineKind = "web";
      if (cancelled) return;
      await engine.refreshInputDevices();
      update(() => undefined);
      await backendReady;
      if (cancelled) return;
      void loadProbe();
      void loadAiStatus();
      if (isStaticDemo() && !state.songLoaded) void loadDemoTrack(true);
    })();
    return () => {
      cancelled = true;
      window.removeEventListener("keydown", onEsc);
      uninstall();
    };
  }, []);

  const isExperience = s.screen === "experience";

  return (
    <div className={`app ${isExperience ? "app--experience" : ""}`}>
      <MistField />
      <CursorAura />

      <header className={`xp-chrome ${isExperience ? "xp-chrome--floating" : "xp-chrome--studio"}`}>
        {/* Izquierda: emblema minimalista Cover Studio */}
        <button
          type="button"
          className="xp-logo"
          aria-label="Cover Studio — volver a la experiencia"
          title="Cover Studio"
          onClick={() => {
            setMenuOpen(false);
            setXpStep(0);
            goToScreen("experience");
          }}
        >
          <svg width="34" height="34" viewBox="0 0 36 36" fill="none" aria-hidden="true">
            <circle cx="18" cy="18" r="16" fill="#ffffff" />
            <path
              d="M18 8.5C13.2 8.5 10.6 11.1 10.6 15.1C10.6 20.5 15.6 26.8 18 28.2C20.4 26.8 25.4 20.5 25.4 15.1C25.4 11.1 22.8 8.5 18 8.5Z"
              fill="#101012"
            />
            <path
              d="M13.5 16.5C15.1 14.7 16.6 18.3 18.2 16.5C19.8 14.7 21.1 17.8 22.5 16.3"
              stroke="#ffffff"
              strokeWidth="1.9"
              strokeLinecap="round"
            />
          </svg>
        </button>

        {/* Centro: píldora BACK en la experiencia, o conmutador discreto de modos en el estudio */}
        <div className="xp-chrome-center">
          {isExperience ? (
            <button
              type="button"
              className="xp-back-pill mono"
              onPointerEnter={() => playHoverTick(620)}
              onClick={() => {
                playClickPulse(293.66);
                emitOrbImpulse(0, 0, 1);
                if (xpStep > 0) setXpStep(xpStep - 1);
                else goToScreen("play");
              }}
            >
              {xpStep > 0 ? "← VOLVER" : "IR AL ATRIL →"}
            </button>
          ) : (
            <nav className="xp-mode-pill" aria-label="Modo">
              {SCREENS.map((sc) => (
                <button
                  key={sc.id}
                  type="button"
                  className="xp-mode-item mono"
                  aria-current={s.screen === sc.id ? "page" : undefined}
                  onPointerEnter={() => playHoverTick(640)}
                  onClick={() => {
                    playClickPulse(349.23);
                    goToScreen(sc.id);
                  }}
                >
                  {sc.label}
                </button>
              ))}
            </nav>
          )}
        </div>

        {/* Derecha: botón circular blanco 4 puntos (menú) + botón circular de audio reactivo */}
        <div className="xp-chrome-right">
          <button
            type="button"
            className={`xp-circle xp-circle--light ${menuOpen ? "open" : ""}`}
            aria-label={menuOpen ? "Cerrar menú" : "Abrir menú"}
            aria-expanded={menuOpen}
            onPointerEnter={() => playHoverTick(760)}
            onClick={() => {
              playClickPulse(392);
              setMenuOpen((v) => !v);
            }}
          >
            {menuOpen ? (
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M3.5 3.5L12.5 12.5M12.5 3.5L3.5 12.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
              </svg>
            ) : (
              <span className="xp-grid-dots" aria-hidden="true">
                <i />
                <i />
                <i />
                <i />
              </span>
            )}
          </button>

          <div className="xp-audio-row">
            <div className="xp-vol-pill" data-interactive="volume">
              <button
                type="button"
                className="xp-vol-btn"
                aria-label={s.backingVolume <= 0.01 ? "Activar volumen" : "Silenciar"}
                title={s.backingVolume <= 0.01 ? "Activar volumen" : "Silenciar"}
                onClick={toggleMute}
              >
                {s.backingVolume <= 0.01 ? (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M11 5L6 9H2v6h4l5 4V5z" />
                    <path d="M22 9l-6 6M16 9l6 6" />
                  </svg>
                ) : (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M11 5L6 9H2v6h4l5 4V5z" />
                    <path d="M15.5 8.5a5 5 0 0 1 0 7" />
                    {s.backingVolume > 0.55 && <path d="M19 5.5a9.5 9.5 0 0 1 0 13" />}
                  </svg>
                )}
              </button>
              <input
                type="range"
                className="xp-vol-slider"
                min={0}
                max={1.2}
                step={0.01}
                value={s.backingVolume}
                aria-label="Volumen de la canción"
                onChange={(e) => setVolume(Number(e.target.value))}
                onPointerUp={savePrefs}
              />
              <span className="xp-vol-pct mono">{Math.round(s.backingVolume * 100)}%</span>
            </div>

            <button
              type="button"
              className={`xp-circle xp-circle--dark ${s.playing ? "playing" : ""}`}
              aria-label={s.playing ? "Pausar audio" : "Reproducir pista"}
              title={s.playing ? "Pausar reproducción (Espacio · bucle activo)" : "Reproducir pista en bucle (Espacio)"}
              onPointerEnter={() => playHoverTick(700)}
              onClick={() => {
                emitOrbImpulse(0, 0, 1.2);
                engine.togglePlay();
              }}
            >
              <span className="xp-eq" aria-hidden="true">
                <i />
                <i />
                <i />
                <i />
                <i />
              </span>
            </button>
          </div>
        </div>
      </header>

      {s.screen === "experience" && <Experience step={xpStep} onStep={setXpStep} />}
      {s.screen === "prepare" && <Prepare />}
      {s.screen === "play" && <Play />}
      {s.screen === "studio" && <Studio />}

      <ExperienceMenu open={menuOpen} onClose={() => setMenuOpen(false)} />
      {s.analyzing && s.analyzingModal && (
        <div className="xp-analyze-overlay" role="status" aria-live="polite">
          <div className="xp-analyze-card">
            <div className="row" style={{ justifyContent: "space-between", width: "100%" }}>
              <span className="chip ok mono">RECORTE DEMO · HASTA {DEMO_CLIP_MAX_SEC} S</span>
              <span className="mono" style={{ fontSize: 14, color: "#74d4f7" }}>
                {Math.max(5, Math.round(s.analyzeProgress * 100))} %
              </span>
            </div>
            <h2 className="xp-analyze-title">Extrayendo acordes y notas…</h2>
            <p className="muted" style={{ fontSize: 14 }}>
              <strong>{s.trackName}</strong> — {s.analyzeStage || "Procesando recorte en el navegador…"}
            </p>
            <div className="xp-progress-track">
              <div
                className="xp-progress-fill"
                style={{ width: `${Math.max(8, Math.round(s.analyzeProgress * 100))}%` }}
              />
            </div>
            <span className="muted mono" style={{ fontSize: 11 }}>
              Se procesa un recorte de hasta {DEMO_CLIP_MAX_SEC} s para detectar tempo, tonalidad y acordes en segundos sin servidor.
            </span>
          </div>
        </div>
      )}
      <ToastView />
      {s.modal === "help" && <HelpModal />}
      {s.modal === "diag" && <DiagnosticsModal />}
    </div>
  );
}
