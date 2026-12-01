import { useEffect, useState } from "react";
import { DiagnosticsModal, DriverPill, HelpModal, Icon, ToastView } from "./components/common.js";
import { Play } from "./screens/Play.js";
import { Prepare } from "./screens/Prepare.js";
import { Studio } from "./screens/Studio.js";
import { goToScreen, installShortcuts, loadAiStatus, loadDemoTrack, loadProbe, stemsReady } from "./studio/actions.js";
import { initBackend, isStaticDemo, isTauri } from "./studio/api.js";
import { DEMO_TRACK_HASH } from "./studio/demoBackend.js";
import { engine, selectEngine } from "./studio/engine.js";
import { startFrameLoop, useStudio } from "./studio/hooks.js";
import { bpm, state, update, type Screen } from "./studio/state.js";

const SCREENS: Array<{ id: Screen; label: string; key: string }> = [
  { id: "prepare", label: "Preparar", key: "1" },
  { id: "play", label: "Tocar", key: "2" },
  { id: "studio", label: "Estudio", key: "3" },
];

export function App() {
  const s = useStudio();
  const [showDemoBanner, setShowDemoBanner] = useState(isStaticDemo);

  useEffect(() => {
    let cancelled = false;
    const uninstall = installShortcuts();
    startFrameLoop();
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
      uninstall();
    };
  }, []);

  return (
    <div className="app">
      <header className="app-header">
        <div className="brand">
          <span className="brand-mark" />
          Cover Studio
        </div>
        <nav className="modes" aria-label="Modo">
          {SCREENS.map((sc) => (
            <button
              key={sc.id}
              type="button"
              className="mode-btn"
              aria-current={s.screen === sc.id ? "page" : undefined}
              onClick={() => goToScreen(sc.id)}
            >
              {sc.label}
              <kbd>{sc.key}</kbd>
            </button>
          ))}
        </nav>
        <span className="spacer" />
        {s.screen === "prepare" ? <PrepChips /> : <SongInfo />}
        <DriverPill />
        <button type="button" className="btn btn-icon btn-ghost" aria-label="Atajos y ayuda" onClick={() => update((st) => (st.modal = "help"))}>
          <Icon name="help" />
        </button>
      </header>

      {showDemoBanner && (
        <div className="demo-banner" role="note">
          <span className="chip ok">Demo Web</span>
          <span>
            Canción <strong>expo.mp3</strong> precargada con análisis real de Rust (<span className="mono">core-audio</span>). Prueba acordes, capo, tablatura, velocidad/tono, afinador y grabación en vivo. La app de escritorio Windows añade ASIO / WASAPI RAW y separación IA en GPU.
          </span>
          <span className="spacer" />
          {s.trackHash !== DEMO_TRACK_HASH && (
            <button type="button" className="btn btn-sm" onClick={() => void loadDemoTrack()}>
              Cargar expo.mp3
            </button>
          )}
          {s.screen === "prepare" && (
            <button type="button" className="btn btn-sm btn-primary" onClick={() => goToScreen("play")}>
              Ir a Tocar
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            aria-label="Ocultar aviso de demo"
            onClick={() => setShowDemoBanner(false)}
          >
            ×
          </button>
        </div>
      )}

      {s.screen === "prepare" && <Prepare />}
      {s.screen === "play" && <Play />}
      {s.screen === "studio" && <Studio />}

      <ToastView />
      {s.modal === "help" && <HelpModal />}
      {s.modal === "diag" && <DiagnosticsModal />}
    </div>
  );
}

function SongInfo() {
  const s = useStudio();
  if (!s.trackName) return <span className="muted">Sin canción · lienzo libre</span>;
  const unexported = s.takes.filter((t) => !t.exported).length;
  return (
    <div className="header-song">
      <strong>{s.trackName.replace(/\.[^.]+$/, "")}</strong>
      <span className="muted">
        {Math.round(bpm())} BPM · {s.takes.length} {s.takes.length === 1 ? "toma" : "tomas"}
        {unexported ? ` · ${unexported} sin exportar` : ""}
      </span>
    </div>
  );
}

function PrepChips() {
  const s = useStudio();
  const tuned = s.tunedStrings.filter(Boolean).length;
  return (
    <div className="row" aria-label="Progreso de preparación">
      <span className={`chip ${s.songLoaded ? "ok" : ""}`}>
        {s.songLoaded ? "✓ " : ""}Canción{s.deep.status === "running" ? ` · ${Math.round(s.deep.progress * 100)} %` : stemsReady() ? " + stems" : ""}
      </span>
      <span className={`chip ${s.inputOpen ? "ok" : ""}`}>{s.inputOpen ? "✓ " : ""}Interfaz</span>
      <span className={`chip ${tuned === 6 ? "ok" : tuned > 0 ? "warn" : ""}`}>{tuned === 6 ? "✓ Afinada" : `Afinación ${tuned}/6`}</span>
      <span className={`chip ${s.latencyCalibrated ? "ok" : ""}`}>{s.latencyCalibrated ? "✓ " : ""}Latencia</span>
    </div>
  );
}
