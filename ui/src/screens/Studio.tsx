import { useRef, useState } from "react";
import { Icon } from "../components/common.js";
import { SpeedControl } from "../components/SpeedControl.js";
import { chordViews, setDownbeatHere, setLoopPoint, toggleGuitarMonitor } from "../studio/actions.js";
import { drawTakeLane, drawTimeline, type DragSelection } from "../studio/draw.js";
import { engine } from "../studio/engine.js";
import { useFrameCanvas, useFrameText, useStudio } from "../studio/hooks.js";
import { fmtTime, guitarTrack, savePrefs, state, timelineLengthSec, update, type RecordedTake } from "../studio/state.js";

const MIX_LABEL = { original: "original", noguitar: "sin guitarra", guitar: "solo guitarra" } as const;

export function Studio() {
  return (
    <>
      <Toolbar />
      <main className="screen">
        <div className="studio-body">
          <Timeline />
          <Inspector />
        </div>
      </main>
    </>
  );
}

function Toolbar() {
  const s = useStudio();
  const clock = useFrameText((t) => fmtTime(t, true));
  const monOn = guitarTrack().monitoring === "software";
  return (
    <div className="toolbar">
      <button type="button" className="btn btn-icon" aria-label="Volver al inicio o al punto A" onClick={() => engine.seekTo(s.loopEnabled && engine.hasValidLoop() ? s.loopStartSec : 0)}>
        <Icon name="prev" />
      </button>
      <button type="button" className="btn btn-primary btn-icon" style={{ width: 52 }} aria-label={s.playing ? "Pausar" : "Reproducir"} onClick={() => engine.togglePlay()}>
        <Icon name={s.playing && !s.recording ? "pause" : "play"} />
      </button>
      <button type="button" className={`rec-btn compact ${s.recording ? "recording" : ""}`} onClick={() => engine.toggleRecording()}>
        <span className="rec-shape" />
        {s.recording ? "Detener" : "Grabar"}
      </button>
      <span ref={clock} className="clock" />
      <span className="vsep" />
      <button type="button" className="btn" aria-pressed={s.loopEnabled} onClick={() => update((st) => (st.loopEnabled = !st.loopEnabled))}>
        Loop {fmtTime(s.loopStartSec)} → {fmtTime(s.loopEndSec)}
      </button>
      <button type="button" className="btn btn-sm" onClick={() => setLoopPoint("a")} title="Inicio del loop en el cursor (A)">
        A
      </button>
      <button type="button" className="btn btn-sm" onClick={() => setLoopPoint("b")} title="Final del loop en el cursor (B)">
        B
      </button>
      <button type="button" className="btn" aria-pressed={s.metronomeEnabled} onClick={() => update((st) => (st.metronomeEnabled = !st.metronomeEnabled))}>
        Metrónomo
      </button>
      <button
        type="button"
        className="btn"
        aria-pressed={monOn}
        title="Escuchar la guitarra en vivo por la app (fuera de grabación y grabando)"
        onClick={() => toggleGuitarMonitor()}
      >
        Monitor
      </button>
      <SpeedControl />
      <label className="row muted">
        Cuenta
        <select
          value={s.countInBars}
          onChange={(e) => {
            update((st) => (st.countInBars = Number(e.target.value)));
            savePrefs();
          }}
        >
          <option value={0}>Sin cuenta</option>
          <option value={1}>1 compás</option>
          <option value={2}>2 compases</option>
        </select>
      </label>
      <label className="row muted">
        Pre-roll
        <select
          value={s.prerollSec}
          onChange={(e) => {
            update((st) => (st.prerollSec = Number(e.target.value)));
            savePrefs();
          }}
        >
          {[0, 2, 4, 8].map((v) => (
            <option key={v} value={v}>
              {v} s
            </option>
          ))}
        </select>
      </label>
      <span className="spacer" />
      <button type="button" className="btn btn-sm" onClick={setDownbeatHere} title="Alinea la rejilla del metrónomo con el compás real">
        Tiempo 1 aquí
      </button>
    </div>
  );
}

// ——— Timeline ———

function Timeline() {
  const s = useStudio();
  const drag = useRef<(DragSelection & { startX: number; moved: boolean }) | null>(null);
  const views = chordViews();
  const canvas = useFrameCanvas((c, t) => {
    const recordFrom = state.recording && !engine.isCountingIn() ? state.punchInSec : null;
    drawTimeline(c, t, views.map((v) => ({ ...v, confidence: 1 })), recordFrom, drag.current);
  });

  const secAt = (clientX: number): number => {
    const rect = canvas.current!.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) * timelineLengthSec();
  };

  const takes = s.takes.filter((t) => t.trackId === "guitar-main" || s.recordVoice);
  return (
    <section className="timeline" aria-label="Timeline">
      <div className="lane" style={{ cursor: "default" }}>
        <div className="lane-head">
          <span className="lane-name">Canción · {MIX_LABEL[s.practiceMix]}</span>
          <div className="row" style={{ gap: 6 }}>
            <span className="lane-badge">Fondo</span>
            <input
              type="range"
              min={0}
              max={1.5}
              step={0.01}
              value={s.backingVolume}
              aria-label="Volumen de la canción"
              style={{ width: 110 }}
              onChange={(e) => update(() => engine.setBackingVolume(Number(e.target.value)))}
              onMouseUp={savePrefs}
            />
          </div>
        </div>
        <canvas
          ref={canvas}
          className="timeline-canvas"
          aria-label="Forma de onda: clic para saltar, arrastrar para crear un loop"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            const t = secAt(e.clientX);
            drag.current = { fromSec: t, toSec: t, startX: e.clientX, moved: false };
          }}
          onPointerMove={(e) => {
            if (!drag.current) return;
            drag.current.toSec = secAt(e.clientX);
            if (Math.abs(e.clientX - drag.current.startX) > 5) drag.current.moved = true;
          }}
          onPointerUp={() => {
            const d = drag.current;
            drag.current = null;
            if (!d) return;
            if (d.moved && Math.abs(d.toSec - d.fromSec) > 0.5) {
              update((st) => {
                st.loopStartSec = Math.min(d.fromSec, d.toSec);
                st.loopEndSec = Math.max(d.fromSec, d.toSec);
                st.loopEnabled = true;
              });
            } else {
              engine.seekTo(d.fromSec);
            }
          }}
        />
      </div>

      {takes.length === 0 ? (
        <div className="empty">
          <strong>Aún no hay tomas.</strong> Pulsa <kbd>R</kbd> para grabar. Con el loop activo cada vuelta se guarda como una toma distinta
          para que te quedes con la mejor.
        </div>
      ) : (
        takes.map((take) => <TakeLane key={take.id} take={take} />)
      )}
      <p className="muted">Arrastra sobre la canción para marcar un loop · Clic en una toma para seleccionarla · Doble clic para escucharla sola</p>
    </section>
  );
}

function TakeLane({ take }: { take: RecordedTake }) {
  const s = useStudio();
  const ref = useFrameCanvas((c, t) => drawTakeLane(c, take, t));
  const active = s.soloTakeId ? s.soloTakeId === take.id : !take.muted;
  return (
    <div
      className={`lane ${s.selectedTakeId === take.id ? "selected" : ""} ${active ? "" : "muted"}`}
      onClick={() => update((st) => (st.selectedTakeId = take.id))}
      onDoubleClick={() => {
        update((st) => (st.soloTakeId = st.soloTakeId === take.id ? null : take.id));
        engine.refreshPlayback();
      }}
    >
      <div className="lane-head">
        <span className="lane-name">
          {take.starred && <span style={{ color: "var(--accent)" }}>★ </span>}
          {take.name}
        </span>
        <div className="row" style={{ gap: 6 }}>
          <span className={`lane-badge ${active ? "active" : ""}`}>{s.soloTakeId === take.id ? "Sola" : active ? "Activa" : "Guardada"}</span>
          <span className="muted">
            {fmtTime(take.startSec)} → {fmtTime(take.startSec + take.durationSec)}
          </span>
        </div>
      </div>
      <canvas ref={ref} className="take-canvas" aria-label={`Forma de onda de ${take.name}`} />
    </div>
  );
}

// ——— Inspector ———

function overlapping(take: RecordedTake): RecordedTake[] {
  const end = take.startSec + take.durationSec;
  return state.takes.filter((t) => t.trackId === take.trackId && t.startSec < end && take.startSec < t.startSec + t.durationSec);
}

function Inspector() {
  const s = useStudio();
  const selected = s.takes.find((t) => t.id === s.selectedTakeId) ?? null;
  const [exportKind, setExportKind] = useState<"mix" | "guitar" | "takes">("guitar");
  const [normalize, setNormalize] = useState(true);
  const competitors = selected ? overlapping(selected) : [];

  return (
    <aside className="inspector" aria-label="Inspector">
      {selected ? (
        <section className="card">
          <div className="row">
            <button
              type="button"
              className="btn btn-icon"
              aria-pressed={selected.starred}
              aria-label={selected.starred ? "Quitar de favoritas" : "Marcar como favorita"}
              style={{ color: selected.starred ? "var(--accent)" : undefined }}
              onClick={() => update(() => (selected.starred = !selected.starred))}
            >
              <Icon name="star" />
            </button>
            <label className="sr-only" htmlFor="take-name">
              Nombre de la toma
            </label>
            <input
              id="take-name"
              key={selected.id}
              className="input"
              style={{ flex: 1, minWidth: 0, fontWeight: 650 }}
              defaultValue={selected.name}
              onBlur={(e) => update(() => (selected.name = e.target.value.trim() || selected.name))}
            />
          </div>
          <span className="muted">
            {fmtTime(selected.startSec, true)} → {fmtTime(selected.startSec + selected.durationSec, true)} · pico {selected.peakDb.toFixed(1)} dBFS
            {selected.peakDb >= -0.1 ? " · ⚠ clipping" : ""}
          </span>
          <label className="row">
            <span className="muted" style={{ width: 70 }}>
              Volumen
            </span>
            <input
              type="range"
              min={0}
              max={1.5}
              step={0.01}
              value={selected.volume}
              style={{ flex: 1 }}
              onChange={(e) => update(() => (selected.volume = Number(e.target.value)))}
              onMouseUp={() => engine.refreshPlayback()}
            />
            <span className="mono muted">{selected.volume === 0 ? "−∞" : `${(20 * Math.log10(selected.volume)).toFixed(1)} dB`}</span>
          </label>
          <div className="row">
            <button
              type="button"
              className="btn"
              aria-pressed={s.soloTakeId === selected.id}
              onClick={() => {
                update((st) => (st.soloTakeId = st.soloTakeId === selected.id ? null : selected.id));
                engine.refreshPlayback();
              }}
            >
              Escuchar sola
            </button>
            <button type="button" className="btn" onClick={() => void engine.downloadTake(selected)}>
              <Icon name="download" /> WAV
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => {
                if (confirm(`¿Eliminar «${selected.name}»?`)) engine.deleteTake(selected);
              }}
            >
              Eliminar
            </button>
          </div>
        </section>
      ) : (
        <section className="card">
          <h2 className="card-title">Tomas</h2>
          <p className="muted">Selecciona una toma en el timeline para renombrarla, compararla o exportarla.</p>
        </section>
      )}

      {selected && competitors.length > 1 && (
        <section className="card">
          <h2 className="card-title" style={{ fontSize: 16 }}>
            Elegir la mejor pasada
          </h2>
          <span className="muted">Solo suena una toma por tramo. Las demás se guardan.</span>
          <fieldset style={{ margin: 0, padding: 0, border: "none", display: "flex", flexDirection: "column", gap: 6 }}>
            <legend className="sr-only">Toma activa del tramo</legend>
            {competitors.map((t) => (
              <label key={t.id} className={`take-option ${!t.muted ? "checked" : ""}`}>
                <input
                  type="radio"
                  name="comp"
                  checked={!t.muted}
                  onChange={() => {
                    update(() => competitors.forEach((c) => (c.muted = c !== t)));
                    engine.refreshPlayback();
                  }}
                />
                {t.name} {t.starred ? "★" : ""}
                <span className="muted" style={{ marginLeft: "auto" }}>
                  {t.peakDb >= -0.1 ? "clip" : `${t.peakDb.toFixed(0)} dBFS`}
                </span>
              </label>
            ))}
          </fieldset>
        </section>
      )}

      <section className="card">
        <h2 className="card-title" style={{ fontSize: 16 }}>
          Exportar
        </h2>
        <fieldset style={{ margin: 0, padding: 0, border: "none", display: "flex", flexDirection: "column", gap: 8 }}>
          <legend className="sr-only">Qué exportar</legend>
          {(
            [
              ["mix", "Mezcla final (canción + tomas activas)"],
              ["guitar", "Solo guitarra, alineada desde 0:00"],
              ["takes", "Cada toma por separado"],
            ] as const
          ).map(([v, l]) => (
            <label key={v} className="radio-row">
              <input type="radio" name="exp" checked={exportKind === v} onChange={() => setExportKind(v)} /> {l}
            </label>
          ))}
        </fieldset>
        <label className="check-row">
          <input type="checkbox" checked={normalize} onChange={(e) => setNormalize(e.target.checked)} /> Normalizar a −1 dBFS
        </label>
        <span className="muted">WAV 24-bit · {Math.round(s.inputSampleRate / 100) / 10} kHz</span>
        <button
          type="button"
          className="btn btn-primary btn-lg"
          disabled={s.takes.length === 0 || s.recording}
          onClick={() => void engine.exportMix(exportKind, normalize)}
        >
          Exportar
        </button>
      </section>
    </aside>
  );
}
