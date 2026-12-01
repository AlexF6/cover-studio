import { useRef, useState } from "react";
import { transposeChord } from "../lib/chordCapo.js";
import type { GuitarTuningId } from "../lib/guitarTab.js";
import { getTuningStringLabels } from "../lib/guitarTab.js";
import { ClipLed, Icon, Meter, Segmented, Switch, TunerNeedle, TunerReadout } from "../components/common.js";
import { ChordStyleControl } from "../components/ChordStyleControl.js";
import { isStaticDemo, isTauri } from "../studio/api.js";
import { DEMO_TRACK_HASH } from "../studio/demoBackend.js";
import {
  deepStageLabel,
  detectedKey,
  exportMidi,
  goToScreen,
  handleTrackUpload,
  loadDemoTrack,
  recomputeGuitarTab,
  setPractice,
  startDeepAnalysis,
  stemsReady,
  toggleGuitarMonitor,
} from "../studio/actions.js";
import { autoCapo, currentCapo } from "../studio/draw.js";
import { engine, selectEngine } from "../studio/engine.js";
import { useFrame, useFrameText, useStudio } from "../studio/hooks.js";
import { bpm, fmtTime, guitarTrack, savePrefs, state, update, type PracticeMix } from "../studio/state.js";

export function Prepare() {
  const s = useStudio();
  return (
    <main className="screen">
      <div className="page-head">
        <div className="field">
          <h1 className="page-title">Antes de grabar</h1>
          <p className="muted" style={{ fontSize: 16 }}>
            Se hace una vez por sesión. Lo que ya está listo se queda en verde.
          </p>
        </div>
        <button type="button" className="btn btn-primary btn-lg" onClick={() => goToScreen("play")}>
          Empezar a tocar <Icon name="arrowRight" />
        </button>
      </div>
      <div className="grid-2">
        <SongCard />
        <InterfaceCard />
        <TunerCard />
        <LatencyCard />
      </div>
      {s.analyzing && <span className="sr-only">Analizando…</span>}
    </main>
  );
}

// ——— 1 · Canción ———

function SongCard() {
  const s = useStudio();
  const fileInput = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const taps = useRef<number[]>([]);

  const pick = (files: FileList | null | undefined) => {
    const file = files?.[0];
    if (file) void handleTrackUpload(file);
  };
  const setBpm = (v: number) => {
    if (!Number.isFinite(v)) return;
    update((st) => (st.bpmOverride = Math.max(30, Math.min(260, Math.round(v * 10) / 10))));
  };
  const tap = () => {
    const now = performance.now();
    taps.current = [...taps.current.filter((t) => now - t < 3000), now].slice(-6);
    if (taps.current.length >= 3) {
      const iv = (taps.current[taps.current.length - 1] - taps.current[0]) / (taps.current.length - 1);
      setBpm(60000 / iv);
    }
  };

  const capo = currentCapo();
  const key = detectedKey();
  const mixOptions: Array<{ value: PracticeMix; label: string; disabled?: boolean; title?: string }> = [
    { value: "original", label: "Original" },
    { value: "noguitar", label: "Sin guitarra", disabled: !stemsReady(), title: stemsReady() ? undefined : "Disponible al terminar la separación" },
    { value: "guitar", label: "Solo guitarra", disabled: !stemsReady(), title: stemsReady() ? undefined : "Disponible al terminar la separación" },
  ];

  return (
    <section className="card" aria-labelledby="t-song">
      <div className="card-head">
        <h2 id="t-song" className="card-title">
          1 · Canción
        </h2>
        {s.trackName && (
          <div className="row">
            {isStaticDemo() && s.trackHash !== DEMO_TRACK_HASH && (
              <button type="button" className="btn btn-sm" disabled={s.analyzing || s.recording} onClick={() => void loadDemoTrack()}>
                Canción demo
              </button>
            )}
            {s.trackHash && (!isStaticDemo() || s.trackHash === DEMO_TRACK_HASH) && (
              <button type="button" className="btn btn-sm" onClick={exportMidi} title="Notas detectadas como MIDI">
                Exportar MIDI
              </button>
            )}
            <button type="button" className="btn btn-sm" disabled={s.analyzing || s.recording} onClick={() => fileInput.current?.click()}>
              Cambiar
            </button>
          </div>
        )}
      </div>
      <input ref={fileInput} type="file" accept="audio/*,.mp3,.wav,.flac,.ogg,.m4a" hidden onChange={(e) => pick(e.target.files)} />

      {!s.trackName ? (
        <button
          type="button"
          className={`dropzone ${dragging ? "dragging" : ""}`}
          onClick={() => fileInput.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            pick(e.dataTransfer.files);
          }}
        >
          <Icon name="music" />
          <strong>Arrastra la canción original o haz clic para elegirla</strong>
          <span className="muted">MP3, WAV, FLAC, M4A. También puedes grabar sin canción, solo con metrónomo.</span>
        </button>
      ) : (
        <div
          className="file-row"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            pick(e.dataTransfer.files);
          }}
        >
          <Icon name="music" />
          <div className="field" style={{ gap: 2, flex: 1, minWidth: 0 }}>
            <strong>{s.trackName}</strong>
            <span className="muted">
              {s.analyzing
                ? `${s.analyzeStage || "Procesando recorte…"} (${Math.round(s.analyzeProgress * 100)} %)`
                : s.analysis
                  ? `${fmtTime(s.analysis.durationSec)}${s.clipInfo?.wasClipped ? ` · recorte demo (original ${fmtTime(s.clipInfo.originalSec)})` : ""} · ${s.analysis.chords.length} acordes`
                  : ""}
            </span>
          </div>
        </div>
      )}

      {s.analyzing && (
        <div className="field" aria-live="polite">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <span className="label">{s.analyzeStage || "Procesando recorte de hasta 45 s…"}</span>
            <span className="mono muted">{Math.round(s.analyzeProgress * 100)} %</span>
          </div>
          <div className="progress">
            <div style={{ width: `${Math.max(6, Math.round(s.analyzeProgress * 100))}%` }} />
          </div>
          {isStaticDemo() && (
            <span className="muted">En la demo web se analiza un recorte de hasta 45 s para extraer acordes y notas rápido sin servidor.</span>
          )}
        </div>
      )}

      {s.deep.status === "running" && (
        <div className="field" aria-live="polite">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <span className="label">{deepStageLabel()} (GPU si hay DirectML)</span>
            <span className="mono muted">{Math.round(s.deep.progress * 100)} %</span>
          </div>
          <div className="progress">
            <div style={{ width: `${Math.round(s.deep.progress * 100)}%` }} />
          </div>
        </div>
      )}
      {s.deep.status === "error" && (
        <div className="sub-card">
          <span className="muted">El análisis profundo falló: {s.deep.error}</span>
          <button type="button" className="btn btn-sm" onClick={() => void startDeepAnalysis()}>
            Reintentar
          </button>
        </div>
      )}

      {s.analysis && (
        <div className="stats">
          <div className="stat">
            <label htmlFor="bpm" className="stat-label">
              TEMPO {s.bpmOverride !== null && "· manual"}
            </label>
            <div className="row" style={{ gap: 6 }}>
              <input
                id="bpm"
                key={bpm()}
                className="bpm-input"
                inputMode="decimal"
                defaultValue={Math.round(bpm() * 10) / 10}
                onBlur={(e) => setBpm(Number(e.target.value))}
                onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
              />
              <span className="muted">BPM</span>
            </div>
            <div className="row" style={{ gap: 6 }}>
              <button type="button" className="btn btn-sm" aria-label="Mitad de tempo" onClick={() => setBpm(bpm() / 2)}>
                ÷2
              </button>
              <button type="button" className="btn btn-sm" aria-label="Doble de tempo" onClick={() => setBpm(bpm() * 2)}>
                ×2
              </button>
              <button type="button" className="btn btn-sm" onClick={tap} title="Pulsa al ritmo de la canción">
                Tap
              </button>
              {s.bpmOverride !== null && (
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => update((st) => (st.bpmOverride = null))} title="Volver al detectado">
                  ↺
                </button>
              )}
            </div>
          </div>
          <div className="stat">
            <span className="stat-label">TONALIDAD</span>
            <span className="stat-value">{key || "—"}</span>
            <span className="muted">{key && capo > 0 ? `Se toca en ${transposeChord(key, -capo)}` : s.deepResult ? "Análisis profundo" : "Estimación rápida"}</span>
          </div>
          <div className="stat">
            <label htmlFor="capo" className="stat-label">
              CAPO
            </label>
            <select
              id="capo"
              value={String(s.capoMode)}
              onChange={(e) => {
                update((st) => (st.capoMode = e.target.value === "auto" ? "auto" : Number(e.target.value)));
                savePrefs();
              }}
            >
              <option value="auto">Auto · {autoCapo.value === 0 ? "sin capo" : `traste ${autoCapo.value}`}</option>
              {Array.from({ length: 8 }, (_, i) => (
                <option key={i} value={i}>
                  {i === 0 ? "Sin capo" : `Traste ${i}`}
                </option>
              ))}
            </select>
            <span className="muted">{capo > 0 ? `Traste ${capo}` : "Sin capo"}</span>
          </div>
        </div>
      )}

      {s.analysis && (
        <div className="field">
          <span style={{ fontWeight: 600 }}>Qué escuchas al tocar</span>
          <Segmented
            label="Mezcla de práctica"
            value={s.practiceMix}
            options={mixOptions}
            onChange={(mix) => void setPractice(s.transpose, s.speed, mix)}
          />
          <span className="muted">
            {stemsReady()
              ? "Pistas separadas con htdemucs 6 stems. «Sin guitarra» te deja el hueco para tocar tú."
              : s.deep.status === "running"
                ? "Separando la guitarra de la mezcla…"
                : isStaticDemo()
                  ? "En la app de escritorio Windows, htdemucs 6 stems separa guitarra y base en GPU. En la demo web puedes usar acordes, capo, tablatura, velocidad/tono y grabación."
                  : "La separación de pistas se activa al terminar el análisis profundo."}
          </span>
          <span style={{ fontWeight: 600, marginTop: 6 }}>Cómo sugerir los acordes</span>
          <ChordStyleControl />
        </div>
      )}
    </section>
  );
}

// ——— 2 · Interfaz ———

function LevelFeedback() {
  const peakHold = useRef<{ db: number; at: number }>({ db: -120, at: 0 });
  const ref = useFrameText((_t, now) => {
    if (!state.inputOpen) return "Activa la entrada para medir el nivel.";
    const db = 20 * Math.log10(Math.max(1e-5, state.levels[guitarTrack().inputChannelIndex >= 1 ? 1 : 0]));
    const hold = peakHold.current;
    if (db > hold.db || now - hold.at > 3000) {
      hold.db = db;
      hold.at = now;
    }
    if (hold.db < -40) return "Toca fuerte unos segundos para ajustar el nivel.";
    if (hold.db > -1) return "Demasiado alto: baja la ganancia (o la de tu interfaz) para no saturar.";
    if (hold.db < -18) return "Algo bajo: sube un poco la ganancia.";
    return `Bien: picos a ${Math.round(hold.db)} dBFS, sin saturar.`;
  });
  return <span ref={ref} className="muted" aria-live="polite" />;
}

function InterfaceCard() {
  const s = useStudio();
  const gt = guitarTrack();
  const gch = (gt.inputChannelIndex >= 1 ? 1 : 0) as 0 | 1;
  const voice = s.tracks.find((t) => t.role === "voice")!;
  const usingAsio =
    s.engineKind === "native" &&
    (s.engineHostName || s.nativeHost || s.nativeHosts.find((h) => h.toLowerCase() === "asio") || "").toLowerCase() === "asio";
  const applyEffectsChange = (mutate: (st: typeof state) => void) => {
    update(mutate);
    savePrefs();
    void engine.reopenInput();
  };
  return (
    <section className="card" aria-labelledby="t-iface">
      <div className="card-head">
        <h2 id="t-iface" className="card-title">
          2 · Interfaz y nivel
        </h2>
        <button
          type="button"
          className={`btn btn-sm ${s.inputOpen ? "" : "btn-primary"}`}
          disabled={s.inputOpening}
          onClick={() => void (s.inputOpen ? engine.closeInput() : engine.openInput())}
        >
          {s.inputOpening ? "Abriendo…" : s.inputOpen ? "Cerrar entrada" : "Activar entrada"}
        </button>
      </div>

      {isTauri() && (
        <div className="field">
          <span className="label">Motor de audio</span>
          <Segmented
            label="Motor de audio"
            value={s.engineKind}
            options={[
              { value: "native", label: "Nativo (ASIO / WASAPI)" },
              { value: "web", label: "Navegador" },
            ]}
            onChange={(kind) =>
              void selectEngine(kind).then(async () => {
                update((st) => (st.engineKind = kind));
                savePrefs();
                await engine.refreshInputDevices();
              })
            }
          />
        </div>
      )}

      {s.engineKind === "native" && !s.nativeHosts.some((h) => h.toLowerCase() === "asio") && (
        <span className="muted">
          Esta compilación usa WASAPI (latencia de decenas de ms). Para ASIO compila con <span className="mono">cargo tauri dev --features windows-asio</span>.
        </span>
      )}
      {s.engineKind === "native" && s.nativeHosts.length > 1 && (
        <label className="field">
          <span>Driver</span>
          <select
            value={s.nativeHost}
            disabled={s.recording}
            onChange={(e) => {
              state.nativeHost = e.target.value;
              state.inputDeviceId = "";
              state.outputDeviceId = "";
              savePrefs();
              void engine.refreshInputDevices().then(() => engine.reopenInput());
            }}
          >
            <option value="">Automático (ASIO si está disponible)</option>
            {s.nativeHosts.map((h) => (
              <option key={h} value={h}>
                {h}
              </option>
            ))}
          </select>
        </label>
      )}

      <label className="field">
        <span>Dispositivo</span>
        <select
          value={s.inputDeviceId}
          disabled={s.recording}
          onChange={(e) => {
            state.inputDeviceId = e.target.value;
            savePrefs();
            void engine.reopenInput();
          }}
        >
          <option value="">Predeterminado del sistema</option>
          {s.inputDevices
            .filter((d) => d.deviceId && d.deviceId !== "default")
            .map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label}
              </option>
            ))}
        </select>
      </label>

      {s.engineKind === "native" && (s.nativeHost || s.nativeHosts.find((h) => h.toLowerCase() === "asio") || "").toLowerCase() !== "asio" && (
        <label className="field">
          <span>Salida (auriculares o monitores)</span>
          <select
            value={s.outputDeviceId}
            disabled={s.recording}
            onChange={(e) => {
              state.outputDeviceId = e.target.value;
              savePrefs();
              void engine.reopenInput();
            }}
          >
            <option value="">Predeterminada del sistema</option>
            {s.outputDevices.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label}
              </option>
            ))}
          </select>
          <span className="muted">Debe trabajar a la misma frecuencia que la entrada. Evita altavoces Bluetooth: añaden mucha latencia.</span>
        </label>
      )}

      <div className="field">
        <span className="label">Entrada de la guitarra</span>
        <Segmented
          label="Entrada de la guitarra"
          value={gt.inputChannelIndex}
          options={[
            { value: 0, label: "Entrada 1" },
            { value: 1, label: "Entrada 2", disabled: s.inputOpen && s.inputChannels < 2 },
          ]}
          onChange={(v) => {
            update(() => (gt.inputChannelIndex = v));
            engine.applyMonitoring();
            savePrefs();
          }}
        />
      </div>

      <div className="field">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <span className="label">Nivel</span>
          <ClipLed channel={gch} />
        </div>
        <Meter channel={gch} />
        <div className="meter-scale">
          <span>−60</span>
          <span style={{ marginLeft: "auto", marginRight: "13%" }}>−12</span>
          <span>−3</span>
          <span style={{ marginLeft: 16 }}>0 dB</span>
        </div>
        <LevelFeedback />
      </div>

      <label className="field">
        <span>
          Ganancia digital: <span className="mono">{s.inputGainDb > 0 ? "+" : ""}{s.inputGainDb} dB</span>
        </span>
        <input
          type="range"
          min={-24}
          max={24}
          step={1}
          value={s.inputGainDb}
          onChange={(e) => update(() => engine.setInputGainDb(Number(e.target.value)))}
          onMouseUp={savePrefs}
        />
      </label>

      <div className="sub-card">
        <div className="field" style={{ gap: 2 }}>
          <span style={{ fontWeight: 600 }}>Escucharme por la app</span>
          <span className="muted">Añade ~{Math.round(engine.autoLatencyMs())} ms. Mejor el monitoreo directo de la interfaz.</span>
        </div>
        <Switch
          label="Monitoreo por software"
          checked={gt.monitoring === "software"}
          onChange={(on) => toggleGuitarMonitor(on)}
        />
      </div>

      <div className="sub-card">
        <div className="field" style={{ gap: 2 }}>
          <span style={{ fontWeight: 600 }}>Efectos de entrada (noise suppression, etc.)</span>
          <span className="muted">
            {usingAsio
              ? "Con ASIO la señal entra siempre limpia directo del driver."
              : s.engineKind === "native"
                ? s.inputEffectsEnabled
                  ? "WASAPI estándar: permite los efectos y mejoras de Windows."
                  : "WASAPI RAW: sonido limpio sin supresión de ruido ni efectos de Windows."
                : s.inputEffectsEnabled
                  ? "Activos en el navegador. Elige abajo qué efectos aplicar."
                  : "Sonido limpio: sin supresión de ruido, eco, AGC ni aislamiento de voz."}
          </span>
        </div>
        <Switch
          label="Efectos de entrada"
          checked={!usingAsio && s.inputEffectsEnabled}
          disabled={s.recording || usingAsio}
          onChange={(on) => applyEffectsChange((st) => (st.inputEffectsEnabled = on))}
        />
      </div>

      {s.engineKind === "web" && s.inputEffectsEnabled && (
        <div className="field" style={{ gap: 6, paddingLeft: 12 }}>
          {(
            [
              ["fxNoiseSuppression", "Supresión de ruido (noise suppression)"],
              ["fxEchoCancellation", "Cancelación de eco (echo cancellation)"],
              ["fxAutoGainControl", "Control automático de ganancia (AGC)"],
              ["fxVoiceIsolation", "Aislamiento de voz (voice isolation)"],
            ] as const
          ).map(([key, label]) => (
            <label key={key} className="check-row">
              <input
                type="checkbox"
                checked={s[key]}
                disabled={s.recording}
                onChange={(e) => applyEffectsChange((st) => (st[key] = e.target.checked))}
              />
              {label}
            </label>
          ))}
        </div>
      )}

      <div className="sub-card">
        <div className="field" style={{ gap: 2 }}>
          <span style={{ fontWeight: 600 }}>Grabar también la voz</span>
          <span className="muted">Por la entrada {voice.inputChannelIndex + 1}, en un carril aparte.</span>
        </div>
        <Switch
          label="Grabar voz"
          checked={s.recordVoice}
          onChange={(on) => {
            update((st) => {
              st.recordVoice = on;
              voice.inputChannelIndex = gt.inputChannelIndex === 0 ? 1 : 0;
            });
            savePrefs();
          }}
        />
      </div>
    </section>
  );
}

// ——— 3 · Afinar ———

function TunerCard() {
  const s = useStudio();
  const labels = getTuningStringLabels(s.tuning);
  const holdRef = useRef<{ idx: number; since: number }>({ idx: -1, since: 0 });
  const [current, setCurrent] = useState(-1);

  // Marca una cuerda como afinada tras mantenerse ±5¢ durante medio segundo
  useFrame((now) => {
    const r = state.tuner;
    const live = state.livePitchMidi !== null && r && Math.abs(r.stringCents) < 150;
    const idx = live ? r!.stringIdx : -1;
    if (idx !== current) setCurrent(idx);
    if (!live || Math.abs(r!.stringCents) > 5) {
      holdRef.current = { idx: -1, since: 0 };
      return;
    }
    if (holdRef.current.idx !== idx) holdRef.current = { idx, since: now };
    else if (now - holdRef.current.since > 500 && !state.tunedStrings[idx]) {
      update((st) => (st.tunedStrings[idx] = true));
    }
  });

  const tunings: Array<[GuitarTuningId, string]> = [
    ["standard", "Estándar E"],
    ["dropd", "Drop D"],
    ["eb", "Medio tono abajo (Eb)"],
  ];
  return (
    <section className="card" aria-labelledby="t-tune">
      <div className="card-head">
        <h2 id="t-tune" className="card-title">
          3 · Afinar
        </h2>
        <div className="row">
          <select
            aria-label="Afinación"
            value={s.tuning}
            onChange={(e) => {
              update((st) => {
                st.tuning = e.target.value as GuitarTuningId;
                st.tunedStrings = [false, false, false, false, false, false];
              });
              recomputeGuitarTab();
              savePrefs();
            }}
          >
            {tunings.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
          <select
            aria-label="Referencia La4"
            value={s.a4Hz}
            onChange={(e) => {
              update((st) => (st.a4Hz = Number(e.target.value)));
              savePrefs();
            }}
          >
            {[432, 438, 440, 442, 444].map((f) => (
              <option key={f} value={f}>
                La4 {f} Hz
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="tuner-big">
        <TunerNeedle />
        <div className="field" style={{ gap: 6 }}>
          <TunerReadout />
        </div>
      </div>
      <div className="strings" role="group" aria-label="Estado de las cuerdas">
        {labels.map((label, idx) => (
          <button
            key={idx}
            type="button"
            className={`string-btn ${s.tunedStrings[idx] ? "ok" : ""} ${current === idx ? "current" : ""}`}
            title={s.tunedStrings[idx] ? "Afinada (clic para repetir)" : `Cuerda ${6 - idx}`}
            onClick={() => update((st) => (st.tunedStrings[idx] = false))}
          >
            {label} {s.tunedStrings[idx] ? "✓" : ""}
          </button>
        ))}
      </div>
      {!s.inputOpen && <span className="muted">Activa la entrada (tarjeta 2) y toca cada cuerda al aire.</span>}
    </section>
  );
}

// ——— 4 · Sincronía ———

function LatencyCard() {
  const s = useStudio();
  const total = Math.round((engine.autoLatencyMs() + s.latencyManualMs) * 10) / 10;
  return (
    <section className="card" aria-labelledby="t-lat">
      <h2 id="t-lat" className="card-title">
        4 · Sincronía de las tomas
      </h2>
      <div className="row" style={{ gap: 20 }}>
        <div className="field" style={{ gap: 4 }}>
          <span className="latency-value">
            {total.toFixed(1)}
            <span className="muted" style={{ fontSize: 22 }}>
              {" "}
              ms
            </span>
          </span>
          <span className={s.latencyCalibrated ? "chip ok" : "chip warn"}>
            {s.latencyCalibrated ? "✓ Calibrada" : "Estimada: calibra una vez"}
          </span>
        </div>
        <div className="spacer" />
        <button type="button" className="btn" disabled={s.playing || s.recording} onClick={() => void engine.calibrateLatency()}>
          {s.latencyCalibrated ? "Calibrar de nuevo" : "Calibrar"}
        </button>
      </div>
      <ol className="steps">
        <li>Conecta la salida de auriculares a la entrada (o acerca el micro al altavoz).</li>
        <li>Pulsa calibrar: suenan 8 clics y se mide cuánto tardan en volver.</li>
        <li>Desde entonces cada toma se coloca exactamente a tiempo.</li>
      </ol>
      <details className="fine">
        <summary>Ajuste fino manual</summary>
        <label className="row" style={{ marginTop: 12 }}>
          <span className="muted">Desplazar</span>
          <input
            type="range"
            min={-150}
            max={300}
            step={1}
            value={s.latencyManualMs}
            style={{ flex: 1 }}
            onChange={(e) => update((st) => (st.latencyManualMs = Number(e.target.value)))}
            onMouseUp={savePrefs}
          />
          <span className="mono muted">
            {s.latencyManualMs > 0 ? "+" : ""}
            {s.latencyManualMs} ms
          </span>
        </label>
      </details>
    </section>
  );
}
