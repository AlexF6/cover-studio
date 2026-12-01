import { detectedKey, goToScreen, loadDemoTrack } from "../studio/actions.js";
import { DEMO_TRACK_HASH } from "../studio/demoBackend.js";
import { engine } from "../studio/engine.js";
import { useStudio } from "../studio/hooks.js";
import { emitOrbImpulse, playClickPulse, playHoverTick } from "../studio/uxFx.js";
import { bpm, update, type Screen } from "../studio/state.js";

const NAV_ITEMS: Array<{ id: Screen; label: string; hint: string }> = [
  { id: "experience", label: "Experiencia", hint: "00 · Inicio guiado" },
  { id: "play", label: "Tocar", hint: "01 · Atril de acordes y tablatura" },
  { id: "studio", label: "Estudio", hint: "02 · Timeline, loop y tomas 24-bit" },
  { id: "prepare", label: "Preparar", hint: "03 · Interfaz, afinador y latencia" },
];

/** Menú flotante a pantalla completa estilo Psychoactive (enlaces 48px + estado de audio). */
export function ExperienceMenu({ open, onClose }: { open: boolean; onClose: () => void }) {
  const s = useStudio();

  const nav = (screen: Screen) => {
    playClickPulse(392);
    emitOrbImpulse(0, 0, 1.1);
    goToScreen(screen);
    onClose();
  };

  return (
    <div
      className={`xp-menu ${open ? "is-open" : ""}`}
      role="dialog"
      aria-modal={open || undefined}
      aria-hidden={!open}
      aria-label="Navegación"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="xp-menu-inner">
        <div className="xp-menu-meta">
          <span className="eyebrow">COVER STUDIO · PORTFOLIO DEMO</span>
          <p className="xp-menu-desc">
            Estudio interactivo para covers de guitarra: motor Web Audio + WSOLA en el navegador,
            análisis armónico en Rust (<span className="mono">core-audio</span>) y versión nativa Windows con ASIO / WASAPI RAW + IA en GPU.
          </p>
          <div className="xp-menu-track">
            <div className="field" style={{ gap: 2 }}>
              <strong>{s.trackName || "expo.mp3"}</strong>
              <span className="muted mono">
                {bpm().toFixed(1)} BPM · {detectedKey() || "Fm"} · {s.playing ? "SONANDO" : "EN PAUSA"}
              </span>
            </div>
            <button type="button" className="xp-pill xp-pill--solid" onClick={() => engine.togglePlay()}>
              {s.playing ? "PAUSAR" : "REPRODUCIR"}
            </button>
          </div>
          <div className="row" style={{ gap: 10, flexWrap: "wrap", marginTop: 8 }}>
            {s.trackHash !== DEMO_TRACK_HASH && (
              <button
                type="button"
                className="xp-pill xp-pill--outline"
                onClick={() => {
                  void loadDemoTrack();
                  onClose();
                }}
              >
                CARGAR EXPO.MP3
              </button>
            )}
            <button
              type="button"
              className="xp-pill xp-pill--outline"
              onClick={() => {
                update((st) => (st.modal = "diag"));
                onClose();
              }}
            >
              DIAGNÓSTICO AUDIO / IA
            </button>
            <button
              type="button"
              className="xp-pill xp-pill--outline"
              onClick={() => {
                update((st) => (st.modal = "help"));
                onClose();
              }}
            >
              ATAJOS DE TECLADO
            </button>
          </div>
        </div>

        <nav className="xp-menu-links" aria-label="Pantallas">
          {NAV_ITEMS.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              className={`xp-menu-link ${s.screen === item.id ? "active" : ""}`}
              onPointerEnter={() => playHoverTick(540 + idx * 70)}
              onClick={() => nav(item.id)}
            >
              <span className="xp-menu-link-label">{item.label}</span>
              <span className="xp-menu-link-hint mono">{item.hint}</span>
            </button>
          ))}
        </nav>
      </div>
    </div>
  );
}
