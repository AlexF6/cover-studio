import { useRef, useState } from "react";
import { beatInBar, beatLengthSec } from "../lib/beatGrid.js";
import { chordIndexAt, nextChordChange } from "../lib/chordCapo.js";
import { ChordDiagram, Icon, Meter, Segmented, TunerReadout } from "../components/common.js";
import { ChordStyleControl } from "../components/ChordStyleControl.js";
import { SpeedControl } from "../components/SpeedControl.js";
import { chordViews, detectedKey, exportNotesMidi, hasVoiceMelody, setPractice, setTabSource, toggleGuitarMonitor } from "../studio/actions.js";
import { currentCapo, drawChordLane, drawFretboard, drawGuitarTab } from "../studio/draw.js";
import { getChordDiagram } from "../lib/chordCapo.js";
import { engine } from "../studio/engine.js";
import { useFrame, useFrameCanvas, useFrameText, useStudio } from "../studio/hooks.js";
import { bpm, fmtTime, guitarTrack, savePrefs, songDurationSec, state, update } from "../studio/state.js";

export function Play() {
  const s = useStudio();
  return (
    <>
      {s.recording && <RecordingBanner />}
      <main className="screen play">
        <NowNext />
        <ChordLane />
        {s.showTab && <TabPanel />}
        <CountInOverlay />
      </main>
      <Dock />
    </>
  );
}

function RecordingBanner() {
  const s = useStudio();
  const passes = Math.max(1, s.segments.length);
  return (
    <div className="rec-banner" role="status">
      <span className="rec-dot" />
      <strong style={{ color: "#fff" }}>Grabando{s.loopEnabled ? ` · pasada ${passes}` : ""}</strong>
      <span>
        {s.loopEnabled
          ? `Loop ${fmtTime(s.loopStartSec)} → ${fmtTime(s.loopEndSec)} · cada vuelta se guarda como una toma`
          : `Desde ${fmtTime(s.punchInSec)}`}
      </span>
      <span className="spacer" />
      <span>
        Pulsa <kbd>R</kbd> para detener
      </span>
    </div>
  );
}

function NowNext() {
  useStudio();
  const views = chordViews();
  const [idx, setIdx] = useState(-1);
  const [nextStart, setNextStart] = useState<number | null>(null);
  const capo = currentCapo();

  useFrame((_n, t) => {
    const i = chordIndexAt(views, t);
    if (i !== idx) setIdx(i);
    const nx = nextChordChange(views, t);
    const ns = nx ? nx.startSec : null;
    if (ns !== nextStart) setNextStart(ns);
  });

  const current = idx >= 0 ? views[idx] : null;
  const next = nextStart !== null ? views.find((v) => v.startSec === nextStart) ?? null : null;
  const barLen = beatLengthSec(bpm()) * 4;

  const countdown = useFrameText((t) => {
    if (!next) return views.length ? "" : "Sin acordes todavía";
    const beats = Math.ceil((next.startSec - t) / beatLengthSec(bpm()));
    return beats <= 0 ? "ya" : `en ${beats} ${beats === 1 ? "tiempo" : "tiempos"}`;
  });
  const barInfo = useFrameText((t) => {
    const bar = Math.floor((t - state.beatOffsetSec) / barLen) + 1;
    const parts = [bar > 0 ? `Compás ${bar}` : "Intro"];
    if (current && state.chordStyle === "power") parts.push(`power chord · ${current.sounding}`);
    else if (current && state.chordStyle === "octave") parts.push(`octava · ${current.sounding}`);
    else if (current && capo > 0) parts.push(`suena ${current.sounding} con capo ${capo}`);
    else if (detectedKey()) parts.push(`tonalidad ${detectedKey()}`);
    return parts.join(" · ");
  });
  const beatsRef = useBeatDots();

  return (
    <div className="chord-cards">
      <section className="chord-card now" aria-label="Acorde actual">
        <div className="info">
          <span className="eyebrow">AHORA</span>
          <span className={`chord-huge ${current ? "" : "empty"}`}>{current?.chord ?? "–"}</span>
          <span ref={barInfo} className="chord-sub" />
        </div>
        <ChordDiagram chord={current?.chord ?? null} emphasis className="diagram-lg" />
      </section>
      <section className="chord-card" aria-label="Siguiente acorde">
        <div className="info">
          <span className="eyebrow">SIGUIENTE</span>
          <span className={`chord-mid ${next ? "" : "empty"}`}>{next?.chord ?? "–"}</span>
          <span ref={countdown} className="countdown" />
          <div ref={beatsRef} className="beats" aria-hidden="true">
            <span className="beat" />
            <span className="beat" />
            <span className="beat" />
            <span className="beat" />
          </div>
        </div>
        {next && getChordDiagram(next.chord) && <ChordDiagram chord={next.chord} emphasis={false} className="diagram-md" />}
      </section>
    </div>
  );
}

/** Pulsos del compás: los ya sonados en ámbar, el actual en blanco. */
function useBeatDots() {
  const ref = useRef<HTMLDivElement | null>(null);
  useFrame((_n, t) => {
    const el = ref.current;
    if (!el) return;
    const beat = state.playing && !engine.isCountingIn() ? beatInBar(t, bpm(), state.beatOffsetSec) : -1;
    Array.from(el.children).forEach((child, i) => {
      child.classList.toggle("on", i === beat);
      child.classList.toggle("past", beat >= 0 && i < beat);
    });
  });
  return ref;
}

function ChordLane() {
  const s = useStudio();
  const views = chordViews();
  const ref = useFrameCanvas((canvas, t) => drawChordLane(canvas, t, views));
  const dur = songDurationSec();
  const fillRef = useRef<HTMLDivElement | null>(null);
  const headRef = useRef<HTMLDivElement | null>(null);
  const posText = useFrameText((t) => `${fmtTime(t, true)} / ${fmtTime(dur)}`);
  const barRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);

  useFrame((_n, t) => {
    const pct = dur > 0 ? Math.max(0, Math.min(100, (t / dur) * 100)) : 0;
    if (fillRef.current) fillRef.current.style.width = `${pct.toFixed(2)}%`;
    if (headRef.current) headRef.current.style.left = `${pct.toFixed(2)}%`;
  });

  const seekClientX = (clientX: number) => {
    const el = barRef.current;
    if (!el || dur <= 0) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    engine.seekTo(ratio * dur);
  };

  return (
    <section className="lane-card" aria-label="Carril de acordes">
      <div className="row muted" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
        <span>Ahora</span>
        <ChordStyleControl />
        <span className="row" style={{ gap: 10 }}>
          {s.clipInfo?.wasClipped && <span className="chip mono">Recorte {s.clipInfo.clipSec}s</span>}
          <span ref={posText} className="mono" />
        </span>
      </div>
      <canvas ref={ref} className="lane-canvas-play" />
      {dur > 0 && (
        <div className="play-scrub-wrap">
          <div
            ref={barRef}
            className="play-scrub"
            role="slider"
            tabIndex={0}
            aria-label="Progreso de la canción y mapa de acordes"
            aria-valuemin={0}
            aria-valuemax={Math.round(dur)}
            data-interactive="scrubber"
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              draggingRef.current = true;
              seekClientX(e.clientX);
            }}
            onPointerMove={(e) => {
              if (draggingRef.current) seekClientX(e.clientX);
            }}
            onPointerUp={() => {
              draggingRef.current = false;
            }}
          >
            {s.loopEnabled && engine.hasValidLoop() && (
              <div
                className="play-scrub-loop"
                style={{
                  left: `${(s.loopStartSec / dur) * 100}%`,
                  width: `${((s.loopEndSec - s.loopStartSec) / dur) * 100}%`,
                }}
              />
            )}
            <div ref={fillRef} className="play-scrub-fill" />
            <div className="play-scrub-chords" aria-hidden="true">
              {views.map((v, i) => {
                const left = (v.startSec / dur) * 100;
                const width = Math.max(0.5, ((v.endSec - v.startSec) / dur) * 100);
                return (
                  <span
                    key={`${i}-${v.startSec}`}
                    className="play-scrub-seg mono"
                    style={{ left: `${left}%`, width: `${width}%` }}
                    title={`${v.chord} (${fmtTime(v.startSec)})`}
                  >
                    {width >= 4.2 ? v.chord : ""}
                  </span>
                );
              })}
            </div>
            <div ref={headRef} className="play-scrub-head" />
          </div>
        </div>
      )}
    </section>
  );
}

function TabPanel() {
  const s = useStudio();
  const tab = useFrameCanvas((canvas, t) => drawGuitarTab(canvas, t));
  const fret = useFrameCanvas((canvas, t) => {
    const views = chordViews();
    const idx = chordIndexAt(views, t);
    const shape = idx >= 0 && state.tuning !== "dropd" ? getChordDiagram(views[idx].chord) : null;
    drawFretboard(canvas, t, shape);
  });
  return (
    <section className="lane-card" aria-label="Tablatura y diapasón">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <Segmented
          label="Línea a mostrar"
          value={s.tabSource}
          options={[
            { value: "guitar", label: "Guitarra" },
            { value: "voice", label: "Melodía de la voz", title: hasVoiceMelody() ? "Toca la melodía cantada con tu guitarra" : "Disponible al terminar el análisis profundo" },
          ]}
          onChange={setTabSource}
        />
        <span className="muted">
          {s.tabSource === "voice" ? "Melodía vocal en tu mástil (transcrita del stem de voz)" : s.deepResult ? "Guitarra separada del original" : "Estimación rápida"} · Azul: canción · Verde: lo que tocas
        </span>
        <button type="button" className="btn btn-sm" disabled={!s.deepResult} onClick={exportNotesMidi} title="Descarga la línea mostrada como MIDI">
          Exportar MIDI
        </button>
      </div>
      <canvas ref={tab} className="tab-canvas" />
      <canvas ref={fret} className="fret-canvas" />
    </section>
  );
}

function CountInOverlay() {
  const [n, setN] = useState(0);
  useFrame(() => {
    const left = engine.countInBeatsLeft();
    if (left !== n) setN(left);
  });
  if (!n) return null;
  return (
    <div className="countin" aria-live="assertive">
      <span className="countin-num">{n}</span>
      <span className="chord-sub" style={{ color: "#c9ced6" }}>
        Cuenta previa · la grabación entra en {fmtTime(state.punchInSec)}
      </span>
    </div>
  );
}

// ——— Dock de transporte ———

export function Dock() {
  const s = useStudio();
  const clock = useFrameText((t) => fmtTime(t, true));
  const gt = guitarTrack();
  const gch = (gt.inputChannelIndex >= 1 ? 1 : 0) as 0 | 1;
  const monOn = gt.monitoring === "software";
  return (
    <footer className="dock">
      <div className="row" style={{ gap: 14 }}>
        <button
          type="button"
          className="t-btn"
          aria-label="Volver al inicio o al punto A"
          onClick={() => engine.seekTo(s.loopEnabled && engine.hasValidLoop() ? s.loopStartSec : 0)}
        >
          <Icon name="prev" />
        </button>
        <button type="button" className="play-btn" aria-label={s.playing ? "Pausar" : "Reproducir"} onClick={() => engine.togglePlay()}>
          <Icon name={s.playing && !s.recording ? "pause" : "play"} />
        </button>
        <button
          type="button"
          className={`rec-btn ${s.recording ? "recording" : ""}`}
          aria-label={s.recording ? "Detener grabación" : "Grabar"}
          onClick={() => engine.toggleRecording()}
        >
          <span className="rec-shape" />
          {s.recording ? "Detener" : "Grabar"}
          <kbd>R</kbd>
        </button>
      </div>

      <div className="field" style={{ gap: 2 }}>
        <span ref={clock} className={`clock-big ${s.recording ? "recording" : ""}`} />
        <span className="muted">
          de {fmtTime(songDurationSec())}
          {s.loopEnabled ? ` · Loop ${fmtTime(s.loopStartSec)} → ${fmtTime(s.loopEndSec)}` : ""}
        </span>
      </div>

      <div className="row">
        <button type="button" className="btn" aria-pressed={s.loopEnabled} onClick={() => update((st) => (st.loopEnabled = !st.loopEnabled))}>
          <Icon name="loop" /> Loop
        </button>
        <button type="button" className="btn" aria-pressed={s.metronomeEnabled} onClick={() => update((st) => (st.metronomeEnabled = !st.metronomeEnabled))}>
          <Icon name="metronome" /> Metrónomo
        </button>
        <SpeedControl />
        <select
          aria-label="Tono"
          value={s.transpose}
          disabled={s.renderingPractice || s.recording}
          onChange={(e) => void setPractice(Number(e.target.value), s.speed, s.practiceMix)}
        >
          {Array.from({ length: 13 }, (_, i) => i - 6).map((v) => (
            <option key={v} value={v}>
              Tono {v > 0 ? "+" : ""}
              {v}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="btn"
          aria-pressed={s.showTab}
          onClick={() => {
            update((st) => (st.showTab = !st.showTab));
            savePrefs();
          }}
        >
          Tablatura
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
        {s.renderingPractice && <span className="muted">Preparando pista…</span>}
      </div>

      <div className="spacer" />

      <div className="mini-tuner">
        <div className="field" style={{ alignItems: "center", gap: 2, minWidth: 64 }}>
          <TunerReadout compact />
        </div>
        <div className="field" style={{ width: 170, gap: 6 }}>
          <span className="muted">{s.inputOpen ? `Entrada ${gch + 1} · guitarra` : "Entrada cerrada (T)"}</span>
          <Meter channel={gch} slim />
        </div>
      </div>
    </footer>
  );
}
