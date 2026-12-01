import { useEffect, useRef, type ReactNode } from "react";
import { getChordDiagram } from "../lib/chordCapo.js";
import { formatDriverBadge, pickActiveDriver } from "../lib/driverStatus.js";
import { openAsioControlPanel } from "../lib/tauriBridge.js";
import { loadProbe, runRustLoopbackSelfTest } from "../studio/actions.js";
import { drawChordDiagram, drawTuner } from "../studio/draw.js";
import { useFrame, useFrameCanvas, useStudio } from "../studio/hooks.js";
import { state, update, type ProbeMode } from "../studio/state.js";

// ——— Iconos (trazo, heredan el color del texto) ———

const ICON_PATHS = {
  prev: <><line x1="6" y1="5" x2="6" y2="19" /><path d="M19 5 9 12l10 7z" /></>,
  play: <path d="M8 5v14l11-7z" fill="currentColor" stroke="none" />,
  pause: <><rect x="7" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none" /><rect x="13" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none" /></>,
  stop: <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none" />,
  arrowRight: <><line x1="5" y1="12" x2="19" y2="12" /><path d="m13 6 6 6-6 6" /></>,
  music: <><path d="M9 18V5l12-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" /></>,
  close: <><line x1="6" y1="6" x2="18" y2="18" /><line x1="18" y1="6" x2="6" y2="18" /></>,
  download: <><path d="M12 4v11" /><path d="m7 10 5 5 5-5" /><line x1="5" y1="20" x2="19" y2="20" /></>,
  star: <path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z" />,
  loop: <><path d="M17 2l4 4-4 4" /><path d="M3 11V9a3 3 0 0 1 3-3h15" /><path d="M7 22l-4-4 4-4" /><path d="M21 13v2a3 3 0 0 1-3 3H3" /></>,
  metronome: <><path d="M8 21h8l-3-17h-2z" /><line x1="12" y1="15" x2="17" y2="6" /></>,
  help: <><circle cx="12" cy="12" r="9" /><path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6V14" /><line x1="12" y1="17" x2="12" y2="17.01" /></>,
} as const;

export type IconName = keyof typeof ICON_PATHS;

export function Icon({ name, className = "icon" }: { name: IconName; className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {ICON_PATHS[name]}
    </svg>
  );
}

// ——— Controles ———

export function Segmented<T extends string | number>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: Array<{ value: T; label: string; disabled?: boolean; title?: string }>;
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          className="seg-btn"
          aria-pressed={o.value === value}
          disabled={o.disabled}
          title={o.title}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Switch({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      className="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  );
}

// ——— Diagramas y medidores ———

export function ChordDiagram({ chord, emphasis, className }: { chord: string | null; emphasis: boolean; className: string }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const draw = () => ref.current && drawChordDiagram(ref.current, chord ? getChordDiagram(chord) : null, emphasis);
    draw();
    window.addEventListener("resize", draw);
    return () => window.removeEventListener("resize", draw);
  }, [chord, emphasis]);
  return <canvas ref={ref} className={className} role="img" aria-label={chord ? `Diagrama de ${chord}` : "Sin acorde"} />;
}

/** Medidor de entrada en dBFS (-60..0) con zonas: verde < -12, ámbar hasta -3, rojo arriba. */
export function Meter({ channel, slim = false }: { channel: 0 | 1; slim?: boolean }) {
  const fill = useRef<HTMLDivElement | null>(null);
  useFrame(() => {
    const el = fill.current;
    if (!el) return;
    const db = 20 * Math.log10(Math.max(1e-5, state.levels[channel]));
    const pct = Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
    el.style.width = `${pct}%`;
    el.dataset.zone = db > -3 ? "hot" : db > -12 ? "warm" : "ok";
  });
  return (
    <div className={`meter ${slim ? "slim" : ""}`} role="meter" aria-label={`Nivel de la entrada ${channel + 1}`}>
      {!slim && <span className="meter-zone-warm" />}
      {!slim && <span className="meter-zone-hot" />}
      <div ref={fill} className="meter-fill" />
    </div>
  );
}

export function ClipLed({ channel }: { channel: 0 | 1 }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  useFrame((now) => ref.current?.classList.toggle("on", state.clipUntil[channel] > now));
  return (
    <span ref={ref} className="clip-led">
      CLIP
    </span>
  );
}

export function TunerNeedle({ className = "tuner-canvas" }: { className?: string }) {
  const ref = useFrameCanvas((canvas) => drawTuner(canvas));
  return <canvas ref={ref} className={className} role="img" aria-label="Aguja del afinador" />;
}

/** Nota del afinador + detalle; `compact` para el mini afinador del dock. */
export function TunerReadout({ compact = false }: { compact?: boolean }) {
  const note = useRef<HTMLSpanElement | null>(null);
  const detail = useRef<HTMLSpanElement | null>(null);
  useFrame(() => {
    const r = state.tuner;
    const live = state.livePitchMidi !== null;
    if (note.current) {
      note.current.textContent = r ? r.noteName.replace(/(\d+)$/, "") : "—";
      note.current.classList.toggle("live", live);
      note.current.classList.toggle("tuned", live && !!r && Math.abs(r.cents) <= 5);
    }
    if (detail.current) {
      let text = state.inputOpen ? "Toca una cuerda" : "Entrada inactiva";
      if (r && live) {
        const sc = r.stringCents;
        const near = Math.abs(sc) < 150;
        const c = near ? sc : r.cents;
        const hint = Math.abs(c) <= 5 ? "afinada" : c < 0 ? "aprieta" : "afloja";
        text = compact
          ? `${c > 0 ? "+" : ""}${c}¢ ${hint}`
          : near
            ? `${c > 0 ? "+" : ""}${c}¢ · ${hint} · cuerda ${6 - r.stringIdx} (${r.stringNoteName})`
            : `${c > 0 ? "+" : ""}${c}¢ · ${r.freqHz.toFixed(1)} Hz`;
      }
      if (detail.current.textContent !== text) detail.current.textContent = text;
    }
  });
  return (
    <>
      <span ref={note} className={compact ? "note" : "tuner-note"}>
        —
      </span>
      <span ref={detail} className={compact ? "muted" : "chord-sub"} />
    </>
  );
}

// ——— Avisos ———

export function ToastView() {
  const s = useStudio();
  if (!s.toast) return null;
  const kind = s.toast.kind;
  return (
    <div className="toast" role={kind === "error" ? "alert" : "status"}>
      <span className={`dot ${kind === "error" ? "err" : kind === "warn" ? "warn" : kind === "info" ? "info-dot" : ""}`} />
      <span style={{ flex: 1 }}>{s.toast.text}</span>
      <button type="button" aria-label="Cerrar aviso" onClick={() => update((st) => (st.toast = null))}>
        <Icon name="close" />
      </button>
    </div>
  );
}

// ——— Modales ———

function Modal({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="modal-backdrop" onClick={(e) => e.target === e.currentTarget && update((s) => (s.modal = null))}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title}>
        <div className="card-head">
          <h2 className="card-title">{title}</h2>
          <button type="button" className="btn btn-sm" onClick={() => update((s) => (s.modal = null))}>
            Cerrar
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

const SHORTCUTS: Array<[string, string]> = [
  ["Espacio", "Reproducir / pausar"],
  ["R", "Grabar / detener"],
  ["L", "Loop A–B"],
  ["A / B", "Marcar inicio / final del loop en el cursor"],
  ["← / →", "±5 s (Mayús: un compás)"],
  ["Inicio", "Volver al inicio o al punto A"],
  ["[ / ]", "Velocidad −/+ 0.05 (sin cambiar el tono)"],
  ["K", "Metrónomo"],
  ["T", "Abrir / cerrar la entrada de audio"],
  ["1 / 2 / 3", "Preparar / Tocar / Estudio"],
  ["?", "Esta ayuda"],
];

export function HelpModal() {
  return (
    <Modal title="Atajos y consejos">
      <div className="keys">
        {SHORTCUTS.map(([k, d]) => (
          <div key={k} style={{ display: "contents" }}>
            <kbd>{k}</kbd>
            <span>{d}</span>
          </div>
        ))}
      </div>
      <ul className="steps">
        <li>Ajusta la ganancia para que los golpes fuertes lleguen a la zona ámbar, nunca a CLIP.</li>
        <li>Usa el monitoreo directo de tu interfaz si lo tiene: el de la app añade latencia.</li>
        <li>Calibra la latencia una vez (salida de auriculares → entrada) y las tomas caerán a tiempo.</li>
        <li>Para un pasaje difícil: arrastra sobre la onda en Estudio, activa la cuenta previa y graba varias vueltas; elige la mejor.</li>
        <li>«Sin guitarra» quita la guitarra original para tocar encima; «Solo guitarra» sirve para sacarla de oído.</li>
      </ul>
    </Modal>
  );
}

export function DiagnosticsModal() {
  const s = useStudio();
  const probe = s.probe;
  const active = probe ? pickActiveDriver(probe) : null;
  const modes: Array<[ProbeMode, string]> = [
    ["native", "Sondeo real del sistema"],
    ["sim-4sio", "Simular Windows 4SIO / ASIO4ALL"],
    ["sim-4sio-conflict", "Simular conflicto exclusivo WDM"],
  ];
  return (
    <Modal title="Diagnóstico de audio e IA">
      <label className="field">
        <span>Backend de sondeo</span>
        <select
          value={s.probeMode}
          onChange={(e) => {
            state.probeMode = e.target.value as ProbeMode;
            void loadProbe();
          }}
        >
          {modes.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
      </label>
      {probe && (
        <section className="field">
          <h3 className="label">Drivers ({probe.targetOs})</h3>
          <ul className="list">
            {probe.drivers.map((d) => (
              <li key={d.id} className={active?.id === d.id ? "selected" : ""}>
                <div>
                  <strong>{d.displayName}</strong>
                  <div className="muted">
                    {d.kind} · {d.diagnostic.summary}
                  </div>
                </div>
                <span className="chip">{d.latency.roundTripMs.toFixed(1)} ms</span>
              </li>
            ))}
          </ul>
          {active?.supportsControlPanel && (
            <button type="button" className="btn btn-sm" onClick={() => void openAsioControlPanel().then((m) => update((st) => (st.toast = { id: Date.now(), text: m, kind: "info" })))}>
              Abrir panel ASIO
            </button>
          )}
        </section>
      )}
      <section className="field">
        <div className="card-head">
          <h3 className="label">Autoprueba de loopback (core-audio)</h3>
          <button type="button" className="btn btn-sm" onClick={() => void runRustLoopbackSelfTest()}>
            Ejecutar
          </button>
        </div>
        {s.calibration && <p className={s.calibration.valid ? "muted" : "chip warn"}>{s.calibration.message}</p>}
      </section>
      <section className="field">
        <h3 className="label">Sidecar IA (sin PyTorch)</h3>
        {s.ai.accelerators && (
          <p className="muted">
            onnxruntime: {s.ai.accelerators.onnxruntime_available ? s.ai.accelerators.onnxruntime_providers.join(", ") : "no instalado"} · DirectML:{" "}
            {s.ai.accelerators.directml_ready ? "activo" : "no (solo Windows)"} · ffmpeg: {s.ai.accelerators.ffmpeg_binary ? "sí" : "no"}
          </p>
        )}
        <ul className="list">
          {s.ai.models.map((m) => (
            <li key={m.id}>
              <span>
                <strong>{m.id}</strong> <span className="muted">{m.format}{m.optional ? " · modo voz (no se usa para guitarra)" : ""}</span>
              </span>
              <span className={`chip ${m.locked_and_verified ? "ok" : ""}`}>{m.locked_and_verified ? "Fijado + SHA-256" : m.optional ? "Sin descargar" : "Pendiente"}</span>
            </li>
          ))}
        </ul>
      </section>
    </Modal>
  );
}

export function DriverPill() {
  const s = useStudio();
  const badge = s.probe ? formatDriverBadge(s.probe) : null;
  const engineLabel = s.engineKind === "native" ? "Nativo" : "Navegador";
  const sev = s.inputOpen ? "" : "warn";
  const text = s.inputOpen
    ? s.engineKind === "native" && s.engineHostName
      ? `${s.engineHostName} · ${s.engineInputName || "sin entrada"} · ${Math.round(s.inputSampleRate / 100) / 10} kHz`
      : `${engineLabel} · ${s.inputChannels === 2 ? "2 entradas" : "1 entrada"} · ${Math.round(s.inputSampleRate / 100) / 10} kHz`
    : badge
      ? `${engineLabel} · ${badge.title}`
      : `${engineLabel} · entrada cerrada`;
  return (
    <button type="button" className="pill" onClick={() => update((st) => (st.modal = "diag"))} title="Diagnóstico de audio e IA">
      <span className={`dot ${sev}`} />
      {text}
    </button>
  );
}
