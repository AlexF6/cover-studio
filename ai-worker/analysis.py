"""Análisis profundo de una canción para covers de guitarra (sin PyTorch).

1. Separación htdemucs_6s (ONNX, DirectML si existe) → stems guitarra / sin guitarra.
2. Pulsos, compases y tempo sobre batería+bajo (DSP).
3. Acordes y tonalidad sobre bajo+guitarra+piano+otros (cromagrama + HMM).
4. Notas de guitarra con Basic Pitch (ONNX) sobre la guitarra separada.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import time
from pathlib import Path
from typing import Callable

import numpy as np
from scipy.signal import resample_poly

import music_dsp as dsp

ProgressFn = Callable[[str, float], None]

STEM_SOURCES = ("drums", "bass", "other", "vocals", "guitar", "piano")
DEMUCS_SR = 44100
DEMUCS_SEGMENT = 343980  # 7.8 s, tamaño fijo de la exportación ONNX

BP_SR = 22050
BP_HOP = 256
BP_WINDOW = 43844  # 2 s - 1 hop
BP_OVERLAP_FRAMES = 30
BP_OVERLAP = BP_OVERLAP_FRAMES * BP_HOP
BP_STRIDE = BP_WINDOW - BP_OVERLAP
BP_IN = "serving_default_input_2:0"
BP_NOTE = "StatefulPartitionedCall:1"
BP_ONSET = "StatefulPartitionedCall:2"


def _noop(_stage: str, _p: float) -> None:
    pass


# ——— Audio I/O ———————————————————————————————————————————————————————————


def load_audio(path: Path, sr: int, channels: int) -> np.ndarray:
    """Decodifica cualquier formato con ffmpeg a float32 (channels, samples)."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg no está instalado o no está en el PATH.")
    proc = subprocess.run(
        [ffmpeg, "-v", "error", "-i", str(path), "-vn", "-ac", str(channels), "-ar", str(sr), "-f", "f32le", "-"],
        capture_output=True,
        check=False,
        timeout=300,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg no pudo decodificar el audio: {proc.stderr.decode(errors='replace').strip()}")
    data = np.frombuffer(proc.stdout, dtype=np.float32)
    return data.reshape(-1, channels).T.copy()


def write_wav(path: Path, audio: np.ndarray, sr: int) -> None:
    import soundfile as sf  # noqa: PLC0415

    path.parent.mkdir(parents=True, exist_ok=True)
    peak = float(np.abs(audio).max()) if audio.size else 0.0
    if peak > 0.999:
        audio = audio * (0.999 / peak)
    sf.write(str(path), audio.T, sr, subtype="PCM_16")


# ——— ONNX ———————————————————————————————————————————————————————————————


def make_session(model_path: Path, providers: list[str] | None = None):
    import onnxruntime as ort  # noqa: PLC0415

    available = ort.get_available_providers()
    wanted = providers or ["DmlExecutionProvider", "CPUExecutionProvider"]
    chosen = [p for p in wanted if p in available] or ["CPUExecutionProvider"]
    opts = ort.SessionOptions()
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    # htdemucs necesita ~6 GB en CPU; la arena de ORT añadiría ~2 GB más sin ganar velocidad
    opts.enable_cpu_mem_arena = False
    return ort.InferenceSession(str(model_path), sess_options=opts, providers=chosen)


def run_with_cpu_fallback(model_path: Path, providers: list[str] | None, work: Callable):
    """Ejecuta `work(session)`; si falla en DirectML (operadores no soportados, VRAM), reintenta en CPU."""
    session = make_session(model_path, providers)
    on_dml = session.get_providers()[0] == "DmlExecutionProvider"
    try:
        return work(session)
    except Exception as exc:  # noqa: BLE001
        if not on_dml:
            raise
        print(f"DirectML falló ({exc}); reintentando en CPU", flush=True)
        del session
        return work(make_session(model_path, ["CPUExecutionProvider"]))


def separate_stems(mix: np.ndarray, session, progress: ProgressFn = _noop) -> np.ndarray:
    """htdemucs_6s por bloques de 7.8 s con solape del 25 % y fundido lineal. Devuelve (6, 2, N)."""
    if mix.shape[0] == 1:
        mix = np.repeat(mix, 2, axis=0)
    total = mix.shape[1]
    overlap = DEMUCS_SEGMENT // 4
    stride = DEMUCS_SEGMENT - overlap
    n_chunks = max(1, -(-max(0, total - overlap) // stride))
    fade = np.linspace(0, 1, overlap, dtype=np.float32)
    window = np.ones(DEMUCS_SEGMENT, dtype=np.float32)
    window[:overlap] = fade
    window[-overlap:] = fade[::-1]
    out = np.zeros((len(STEM_SOURCES), 2, total), dtype=np.float32)
    weight = np.zeros(total, dtype=np.float32)
    for i in range(n_chunks):
        start = i * stride
        end = min(start + DEMUCS_SEGMENT, total)
        chunk = np.zeros((1, 2, DEMUCS_SEGMENT), dtype=np.float32)
        chunk[0, :, : end - start] = mix[:, start:end]
        stems = session.run(["stems"], {"mix": chunk})[0][0]
        w = window[: end - start].copy()
        # Sin fundido en los extremos de la canción: nada se solapa ahí
        if i == 0:
            w[: min(overlap, len(w))] = 1.0
        if end == total:
            w[max(0, len(w) - overlap) :] = 1.0
        out[:, :, start:end] += stems[:, :, : end - start] * w
        weight[start:end] += w
        progress("stems", (i + 1) / n_chunks)
    out /= np.maximum(weight, 1e-8)
    return out


def basic_pitch_activations(audio: np.ndarray, session, progress: ProgressFn = _noop) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Activaciones note/onset (frames, 88) y el tiempo de cada frame para audio mono a 22 050 Hz."""
    n_orig = len(audio)
    padded = np.concatenate([np.zeros(BP_OVERLAP // 2, dtype=np.float32), audio.astype(np.float32)])
    starts = list(range(0, len(padded), BP_STRIDE))
    notes, onsets, times = [], [], []
    trim = BP_OVERLAP_FRAMES // 2
    batch = 8
    for b in range(0, len(starts), batch):
        group = starts[b : b + batch]
        x = np.zeros((len(group), BP_WINDOW, 1), dtype=np.float32)
        for k, s in enumerate(group):
            seg = padded[s : s + BP_WINDOW]
            x[k, : len(seg), 0] = seg
        note, onset = session.run([BP_NOTE, BP_ONSET], {BP_IN: x})
        for k, s in enumerate(group):
            frames = note.shape[1] - 2 * trim
            notes.append(note[k, trim : trim + frames])
            onsets.append(onset[k, trim : trim + frames])
            # Frame j (tras recortar) de la ventana que empieza en s corresponde a la muestra original s + j·hop
            times.append((s + np.arange(frames) * BP_HOP) / BP_SR)
        progress("notes", min(1.0, (b + len(group)) / len(starts)))
    note_m = np.concatenate(notes)
    onset_m = np.concatenate(onsets)
    t = np.concatenate(times)
    keep = t < n_orig / BP_SR
    return note_m[keep], onset_m[keep], t[keep]


def decode_notes(
    note: np.ndarray,
    onset: np.ndarray,
    times: np.ndarray,
    onset_thresh: float = 0.5,
    frame_thresh: float = 0.3,
    min_frames: int = 11,
    energy_tol: int = 11,
) -> list[dict]:
    """Decodificación polifónica al estilo Basic Pitch: picos de onset que se extienden mientras la
    activación de nota supera el umbral (tolerando huecos cortos)."""
    remaining = note.copy()
    n_frames, n_pitch = note.shape
    peaks = (onset[1:-1] > onset[:-2]) & (onset[1:-1] >= onset[2:]) & (onset[1:-1] > onset_thresh)
    frame_idx, pitch_idx = np.where(peaks)
    frame_idx = frame_idx + 1
    order = np.argsort(-frame_idx)  # de la última a la primera, como la referencia
    out: list[dict] = []
    for i in order:
        f0, p = int(frame_idx[i]), int(pitch_idx[i])
        if remaining[f0, p] < frame_thresh:
            continue
        f, gap = f0, 0
        while f < n_frames - 1 and gap < energy_tol:
            f += 1
            gap = gap + 1 if remaining[f, p] < frame_thresh else 0
        f_end = f - gap + 1  # exclusivo: primer frame ya sin la nota
        if f_end - f0 < min_frames:
            continue
        conf = float(note[f0:f_end, p].mean())
        remaining[f0:f_end, p] = 0
        if p > 0:
            remaining[f0:f_end, p - 1] = 0
        if p < n_pitch - 1:
            remaining[f0:f_end, p + 1] = 0
        out.append(
            {
                "startSec": round(float(times[f0]), 4),
                "endSec": round(float(times[min(f_end, n_frames - 1)]), 4),
                "midi": p + 21,
                "confidence": round(conf, 3),
            }
        )
    out.sort(key=lambda n: (n["startSec"], n["midi"]))
    return out


def monophonic(notes: list[dict], min_sec: float = 0.08) -> list[dict]:
    """Melodía de una sola voz: ante notas solapadas gana la de mayor confianza y se recorta la anterior."""
    out: list[dict] = []
    for n in sorted(notes, key=lambda x: (x["startSec"], -x["confidence"])):
        n = dict(n)
        if out and n["startSec"] < out[-1]["endSec"]:
            prev = out[-1]
            overlap = prev["endSec"] - n["startSec"]
            if overlap > 0.5 * (n["endSec"] - n["startSec"]) and n["confidence"] <= prev["confidence"]:
                continue  # la nueva es casi toda un solape más débil: se descarta
            prev["endSec"] = round(n["startSec"], 4)
        out.append(n)
    return [n for n in out if n["endSec"] - n["startSec"] >= min_sec]


def vocal_melody(note: np.ndarray, onset: np.ndarray, times: np.ndarray) -> list[dict]:
    """Línea melódica de la voz: decodifica, deja una sola voz, une notas repetidas partidas por el
    vibrato y descarta lo que cae fuera de la tesitura de la propia canción (armónicos y ruido)."""
    raw = decode_notes(note, onset, times, onset_thresh=0.5, frame_thresh=0.3, min_frames=10)
    mono = monophonic(raw)
    merged: list[dict] = []
    for n in mono:
        prev = merged[-1] if merged else None
        if prev and prev["midi"] == n["midi"] and n["startSec"] - prev["endSec"] < 0.12:
            prev["endSec"] = n["endSec"]
            prev["confidence"] = max(prev["confidence"], n["confidence"])
        else:
            merged.append(dict(n))
    if not merged:
        return []
    centre = float(np.median([n["midi"] for n in merged]))
    return [n for n in merged if abs(n["midi"] - centre) <= 14 and 40 <= n["midi"] <= 84]


# ——— Pipeline ———————————————————————————————————————————————————————————


def analyze_rhythm_and_harmony(
    rhythm_src: np.ndarray, harmony_src: np.ndarray, bass_src: np.ndarray | None, sr: int, use_hpss: bool
) -> dict:
    """Tempo, pulsos, compás, acordes y tonalidad a partir de señales mono a `sr`."""
    n_fft_r, hop_r = 2048, 512
    mag_r = dsp.stft_mag(rhythm_src, n_fft_r, hop_r)
    if use_hpss:
        _, mag_r = dsp.hpss(mag_r)
    fps = sr / hop_r
    env = dsp.onset_envelope(mag_r, sr, n_fft_r)
    bpm0 = dsp.estimate_tempo(env, fps)
    beat_frames = dsp.track_beats(env, fps, bpm0)
    beat_times = beat_frames / fps
    # Pendiente de la recta tiempo↔índice de pulso: precisión sub-frame frente a la mediana de intervalos
    if len(beat_times) > 8:
        slope = np.polyfit(np.arange(len(beat_times)), beat_times, 1)[0]
        bpm = float(60.0 / slope)
    else:
        bpm = bpm0

    n_fft_h, hop_h = 8192, 1024
    mag_h = dsp.stft_mag(harmony_src, n_fft_h, hop_h)
    if use_hpss:
        mag_h, _ = dsp.hpss(mag_h)
    freqs = np.fft.rfftfreq(n_fft_h, 1.0 / sr)
    tuning = dsp.estimate_tuning_cents(mag_h, freqs)
    chroma = dsp.chroma_from_mag(mag_h, sr, n_fft_h, 90, 2000, tuning)
    bass_mag = dsp.stft_mag(bass_src, n_fft_h, hop_h) if bass_src is not None else mag_h
    bass = dsp.chroma_from_mag(bass_mag, sr, n_fft_h, 35, 250, tuning)

    # Pulsos en frames del análisis armónico
    beat_h = np.clip(np.round(beat_times * sr / hop_h).astype(int), 0, chroma.shape[0] - 1)
    chords = dsp.recognize_chords(dsp.beat_sync(chroma, beat_h), dsp.beat_sync(bass, beat_h))
    duration = len(harmony_src) / sr
    downbeats = beat_times[chords.downbeat_phase :: 4]
    return {
        "bpm": round(bpm, 2),
        "beats": [round(float(t), 4) for t in beat_times],
        "downbeats": [round(float(t), 4) for t in downbeats],
        "beatsPerBar": 4,
        "key": chords.key,
        "tuningCents": round(tuning, 1),
        "chords": [
            {**seg, "startSec": round(seg["startSec"], 4), "endSec": round(seg["endSec"], 4)}
            for seg in dsp.segments_from_beats(chords.labels, beat_times, duration)
        ],
    }


def run_analysis(
    input_path: Path,
    out_dir: Path,
    models: dict[str, Path | None],
    progress: ProgressFn = _noop,
    providers: list[str] | None = None,
) -> dict:
    """Ejecuta el análisis completo y escribe `analysis_v2.json` (+ stems) en `out_dir`."""
    t0 = time.time()
    timings: dict[str, float] = {}
    progress("decode", 0.0)
    mix = load_audio(input_path, DEMUCS_SR, 2)
    duration = mix.shape[1] / DEMUCS_SR
    timings["decode"] = round(time.time() - t0, 2)
    progress("decode", 1.0)

    stems_info = None
    stems_model = models.get("stems")
    used_stems = False
    if stems_model is not None:
        t = time.time()
        stems = run_with_cpu_fallback(stems_model, providers, lambda sess: separate_stems(mix, sess, progress))
        guitar = stems[STEM_SOURCES.index("guitar")]
        no_guitar = stems.sum(axis=0) - guitar
        write_wav(out_dir / "stems" / "guitar.wav", guitar, DEMUCS_SR)
        write_wav(out_dir / "stems" / "no_guitar.wav", no_guitar, DEMUCS_SR)
        write_wav(out_dir / "stems" / "vocals.wav", stems[STEM_SOURCES.index("vocals")], DEMUCS_SR)
        stems_info = {"guitar": "stems/guitar.wav", "noGuitar": "stems/no_guitar.wav", "vocals": "stems/vocals.wav"}
        timings["stems"] = round(time.time() - t, 2)

        def mono22(x: np.ndarray) -> np.ndarray:
            return resample_poly(x.mean(axis=0), 1, 2).astype(np.float32)

        idx = {name: i for i, name in enumerate(STEM_SOURCES)}
        rhythm = mono22(stems[idx["drums"]] + stems[idx["bass"]])
        harmony = mono22(stems[idx["guitar"]] + stems[idx["piano"]] + stems[idx["other"]] + stems[idx["bass"]])
        bass_src = mono22(stems[idx["bass"]])
        guitar22 = mono22(guitar)
        vocals22 = mono22(stems[idx["vocals"]])
        used_stems = True
        del stems
    else:
        mono = resample_poly(mix.mean(axis=0), 1, 2).astype(np.float32)
        rhythm, harmony, bass_src, guitar22 = mono, mono, None, mono
        vocals22 = None

    t = time.time()
    progress("harmony", 0.0)
    result = analyze_rhythm_and_harmony(rhythm, harmony, bass_src, BP_SR, use_hpss=not used_stems)
    timings["rhythmHarmony"] = round(time.time() - t, 2)
    progress("harmony", 1.0)

    notes: list[dict] = []
    vocal_notes: list[dict] = []
    notes_model = models.get("notes")
    if notes_model is not None:
        t = time.time()

        def transcribe(sess):
            gtr = decode_notes(*basic_pitch_activations(guitar22, sess, progress))
            if vocals22 is None:
                return gtr, []
            # La voz: una sola línea, sin armónicos ni saltos de octava imposibles
            return gtr, vocal_melody(*basic_pitch_activations(vocals22, sess))

        notes, vocal_notes = run_with_cpu_fallback(notes_model, providers, transcribe)
        timings["notes"] = round(time.time() - t, 2)

    result.update(
        {
            "version": 3,
            "durationSec": round(duration, 3),
            "stems": stems_info,
            "notes": notes,
            "vocalNotes": vocal_notes,
            "notesSource": "guitar_stem" if used_stems else "mix",
            "timings": timings,
        }
    )
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "analysis_v2.json").write_text(json.dumps(result), encoding="utf-8")
    progress("done", 1.0)
    return result
