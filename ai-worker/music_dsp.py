"""DSP musical sin modelos: tempo, pulsos, compases, cromagrama, acordes (HMM) y tonalidad.

Todo es numpy/scipy puro. Se alimenta preferentemente de stems separados
(batería+bajo para el pulso; bajo+guitarra+piano+otros para la armonía), pero
funciona sobre la mezcla completa con HPSS como respaldo.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from scipy.ndimage import median_filter, uniform_filter1d

NOTE_NAMES = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")

# Plantillas de acordes: intervalos y pesos. Las cuatriadas y el power chord llevan penalización
# para que solo ganen cuando la evidencia es clara (evita "C7" por un armónico suelto).
CHORD_QUALITIES: dict[str, tuple[tuple[int, ...], tuple[float, ...], float]] = {
    "": ((0, 4, 7), (1.0, 0.85, 0.9), 0.0),
    "m": ((0, 3, 7), (1.0, 0.85, 0.9), 0.0),
    "7": ((0, 4, 7, 10), (1.0, 0.8, 0.85, 0.7), 0.035),
    "m7": ((0, 3, 7, 10), (1.0, 0.8, 0.85, 0.7), 0.035),
    "5": ((0, 7), (1.0, 0.9), 0.05),
}

# Perfiles de Krumhansl-Kessler para estimar la tonalidad
_KK_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
_KK_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])


# ——— Espectro ———————————————————————————————————————————————————————————


def stft_mag(x: np.ndarray, n_fft: int, hop: int) -> np.ndarray:
    """Magnitud STFT (frames, bins) con ventana Hann y frames centrados."""
    x = np.asarray(x, dtype=np.float32)
    pad = n_fft // 2
    xp = np.pad(x, (pad, pad), mode="constant")
    n_frames = 1 + max(0, (len(xp) - n_fft) // hop)
    window = np.hanning(n_fft).astype(np.float32)
    out = np.empty((n_frames, n_fft // 2 + 1), dtype=np.float32)
    block = 256  # por bloques para acotar memoria en canciones largas
    for start in range(0, n_frames, block):
        idx = np.arange(start, min(n_frames, start + block))
        frames = np.stack([xp[i * hop : i * hop + n_fft] for i in idx]) * window
        out[idx] = np.abs(np.fft.rfft(frames, axis=1))
    return out


def hpss(mag: np.ndarray, kernel: int = 17) -> tuple[np.ndarray, np.ndarray]:
    """Separación armónico/percusiva por filtrado de mediana (Fitzgerald 2010), máscaras suaves."""
    harm = median_filter(mag, size=(kernel, 1), mode="nearest")
    perc = median_filter(mag, size=(1, kernel), mode="nearest")
    total = harm**2 + perc**2 + 1e-12
    return mag * (harm**2 / total), mag * (perc**2 / total)


# ——— Pulso y tempo ———————————————————————————————————————————————————————


def onset_envelope(mag: np.ndarray, sr: int, n_fft: int) -> np.ndarray:
    """Flujo espectral log-comprimido, rectificado y sin tendencia (una muestra por frame)."""
    freqs = np.fft.rfftfreq(n_fft, 1.0 / sr)
    band = freqs <= 8000
    log_s = np.log1p(100.0 * mag[:, band])
    flux = np.maximum(0.0, np.diff(log_s, axis=0, prepend=log_s[:1])).sum(axis=1)
    local_mean = uniform_filter1d(flux, size=max(3, int(0.5 * sr / (n_fft // 4))), mode="nearest")
    env = np.maximum(0.0, flux - local_mean)
    std = env.std()
    return env / std if std > 1e-9 else env


def _comb_score(ac: np.ndarray, lag: float) -> float:
    total = 0.0
    for k in range(1, 5):
        pos = lag * k
        i = int(pos)
        if i + 1 >= len(ac):
            break
        frac = pos - i
        total += ((1 - frac) * ac[i] + frac * ac[i + 1]) / k
    return total


def estimate_tempo(
    env: np.ndarray, fps: float, lo_bpm: float = 60.0, hi_bpm: float = 200.0, prior_bpm: float = 110.0
) -> float:
    """Tempo por autocorrelación con peine de armónicos y prior log-normal (evita doble/mitad)."""
    e = env - env.mean()
    n = len(e)
    if n < 8:
        return prior_bpm
    spec = np.fft.rfft(e, 2 * n)
    ac = np.fft.irfft(spec * np.conj(spec))[:n]
    ac = ac / (ac[0] + 1e-12)
    best_bpm, best_score = prior_bpm, -np.inf
    for bpm in np.arange(lo_bpm, hi_bpm, 0.25):
        lag = 60.0 * fps / bpm
        prior = np.exp(-0.5 * (np.log2(bpm / prior_bpm) / 0.9) ** 2)
        score = _comb_score(ac, lag) * prior
        if score > best_score:
            best_score, best_bpm = score, bpm
    return float(best_bpm)


def track_beats(env: np.ndarray, fps: float, bpm: float, tightness: float = 100.0) -> np.ndarray:
    """Seguimiento de pulsos por programación dinámica (Ellis 2007). Devuelve índices de frame."""
    n = len(env)
    period = 60.0 * fps / bpm
    if n == 0 or period <= 1:
        return np.array([], dtype=int)
    score = env.astype(np.float64).copy()
    back = np.full(n, -1, dtype=int)
    lo_off, hi_off = int(round(2 * period)), max(1, int(round(period / 2)))
    for t in range(n):
        hi = t - hi_off
        if hi < 0:
            continue
        lo = max(0, t - lo_off)
        prev = np.arange(lo, hi + 1)
        cand = score[prev] - tightness * np.log((t - prev) / period) ** 2
        i = int(np.argmax(cand))
        if cand[i] > 0:
            score[t] = env[t] + cand[i]
            back[t] = prev[i]

    tail = max(1, int(round(period)))
    t = n - tail + int(np.argmax(score[n - tail :]))
    beats = [t]
    while back[t] >= 0:
        t = back[t]
        beats.append(t)
    beats = np.array(beats[::-1], dtype=int)

    # Quita pulsos en silencio al principio/final de la pista
    active = uniform_filter1d(env, size=max(3, int(period)), mode="nearest")
    thresh = 0.15 * np.median(active[active > 0]) if np.any(active > 0) else 0.0
    keep = np.where(active[beats] > thresh)[0]
    if len(keep) == 0:
        return beats
    return beats[keep[0] : keep[-1] + 1]


# ——— Armonía ————————————————————————————————————————————————————————————


def estimate_tuning_cents(mag: np.ndarray, freqs: np.ndarray) -> float:
    """Desafinación global respecto a La 440 (media circular de las desviaciones de los picos)."""
    band = (freqs > 80) & (freqs < 2000)
    spec = mag[:, band].mean(axis=0)
    f = freqs[band]
    peaks = (spec[1:-1] > spec[:-2]) & (spec[1:-1] > spec[2:])
    idx = np.where(peaks)[0] + 1
    if len(idx) == 0:
        return 0.0
    top = idx[np.argsort(spec[idx])[-40:]]
    dev = 12 * np.log2(f[top] / 440.0)
    angles = 2 * np.pi * (dev - np.round(dev))
    w = spec[top]
    mean_angle = np.arctan2((w * np.sin(angles)).sum(), (w * np.cos(angles)).sum())
    return float(mean_angle / (2 * np.pi) * 100)


def chroma_from_mag(
    mag: np.ndarray, sr: int, n_fft: int, fmin: float, fmax: float, tuning_cents: float = 0.0
) -> np.ndarray:
    """Cromagrama (frames, 12) con asignación suave a semitonos, compresión log y normalización."""
    freqs = np.fft.rfftfreq(n_fft, 1.0 / sr)
    band = (freqs >= fmin) & (freqs <= fmax)
    f = freqs[band]
    midi = 69 + 12 * np.log2(f / 440.0) - tuning_cents / 100.0
    nearest = np.round(midi)
    weight = np.cos(np.clip(midi - nearest, -0.5, 0.5) * np.pi) ** 2
    pcs = (nearest.astype(int) % 12 + 12) % 12
    energy = mag[:, band] ** 2 * weight
    chroma = np.zeros((mag.shape[0], 12), dtype=np.float64)
    for pc in range(12):
        sel = pcs == pc
        if np.any(sel):
            chroma[:, pc] = energy[:, sel].sum(axis=1)
    chroma = np.log1p(100.0 * chroma / (chroma.max() + 1e-12))
    return chroma


def beat_sync(features: np.ndarray, beat_frames: np.ndarray) -> np.ndarray:
    """Media de las features entre pulsos consecutivos (un vector por pulso)."""
    bounds = list(beat_frames) + [features.shape[0]]
    out = np.zeros((len(beat_frames), features.shape[1]))
    for i in range(len(beat_frames)):
        a, b = bounds[i], max(bounds[i] + 1, bounds[i + 1])
        out[i] = features[a:b].mean(axis=0)
    return out


def _templates() -> tuple[list[str], np.ndarray, np.ndarray, np.ndarray]:
    labels, mats, penalties, roots = [], [], [], []
    for root in range(12):
        for quality, (ivs, weights, penalty) in CHORD_QUALITIES.items():
            v = np.zeros(12)
            for iv, w in zip(ivs, weights):
                v[(root + iv) % 12] = w
            mats.append(v / np.linalg.norm(v))
            labels.append(f"{NOTE_NAMES[root]}{quality}")
            penalties.append(penalty)
            roots.append(root)
    return labels, np.array(mats), np.array(penalties), np.array(roots)


def estimate_key(chroma_sum: np.ndarray) -> tuple[str, int, bool]:
    """Tonalidad por correlación con perfiles de Krumhansl-Kessler. Devuelve (nombre, tónica, es_mayor)."""
    best = (-np.inf, 0, True)
    for tonic in range(12):
        for major, profile in ((True, _KK_MAJOR), (False, _KK_MINOR)):
            r = np.corrcoef(chroma_sum, np.roll(profile, tonic))[0, 1]
            if r > best[0]:
                best = (r, tonic, major)
    _, tonic, major = best
    return f"{NOTE_NAMES[tonic]}{'' if major else 'm'}", tonic, major


def _diatonic_bonus(labels: list[str], roots: np.ndarray, tonic: int, major: bool) -> np.ndarray:
    # Grados diatónicos (relativos a la tónica mayor) y su calidad triádica
    rel_major = tonic if major else (tonic + 3) % 12
    degrees = {0: "", 2: "m", 4: "m", 5: "", 7: "", 9: "m"}
    bonus = np.zeros(len(labels))
    for i, (label, root) in enumerate(zip(labels, roots)):
        rel = (root - rel_major) % 12
        quality = label[len(NOTE_NAMES[root]) :]
        base = quality.rstrip("7") if quality in ("7", "m7") else quality
        if rel in degrees and (degrees[rel] == base or quality == "5"):
            bonus[i] = 0.03
        if not major and rel == 4 and base == "":  # V mayor en tonalidad menor (armónica)
            bonus[i] = 0.03
    return bonus


def _viterbi(scores: np.ndarray, change_penalty: np.ndarray) -> np.ndarray:
    """scores: (T, S) log-verosimilitud; change_penalty: (T,) coste de cambiar de estado en t."""
    n, s = scores.shape
    dp = scores[0].copy()
    back = np.zeros((n, s), dtype=int)
    for t in range(1, n):
        best_prev = int(np.argmax(dp))
        switch = dp[best_prev] - change_penalty[t]
        stay_better = dp >= switch
        back[t] = np.where(stay_better, np.arange(s), best_prev)
        dp = np.where(stay_better, dp, switch) + scores[t]
    path = np.zeros(n, dtype=int)
    path[-1] = int(np.argmax(dp))
    for t in range(n - 1, 0, -1):
        path[t - 1] = back[t, path[t]]
    return path


@dataclass
class ChordAnalysis:
    labels: list[str]  # una etiqueta por pulso ("N" = sin acorde)
    key: str
    downbeat_phase: int


def recognize_chords(
    beat_chroma: np.ndarray,
    beat_bass: np.ndarray | None,
    beats_per_bar: int = 4,
    beta: float = 25.0,
    change_cost: float = 3.5,
) -> ChordAnalysis:
    """Acordes por pulso: plantillas + bonificación de bajo + prior tonal, suavizado con Viterbi.

    Los cambios en el tiempo 1 del compás cuestan la mitad; la fase del compás se estima
    primero con una pasada sin ese sesgo (donde caen los cambios de acorde).
    """
    n = beat_chroma.shape[0]
    labels, mats, penalties, roots = _templates()
    if n == 0:
        return ChordAnalysis([], "C", 0)

    energy = beat_chroma.sum(axis=1)
    norm = beat_chroma / (np.linalg.norm(beat_chroma, axis=1, keepdims=True) + 1e-9)
    sim = norm @ mats.T - penalties  # (T, S)
    if beat_bass is not None:
        bass_norm = beat_bass / (beat_bass.max(axis=1, keepdims=True) + 1e-9)
        sim += 0.12 * bass_norm[:, roots]
    key, tonic, major = estimate_key(beat_chroma.sum(axis=0))
    sim += _diatonic_bonus(labels, roots, tonic, major)

    # Estado "N" (sin acorde) para silencios
    quiet = energy < 0.08 * (np.median(energy) + 1e-9)
    n_score = np.where(quiet, 1.0, 0.3)
    sim = np.concatenate([sim, n_score[:, None]], axis=1)
    all_labels = labels + ["N"]
    scores = beta * sim

    first = _viterbi(scores, np.full(n, change_cost))
    changes = np.where(np.diff(first) != 0)[0] + 1
    phase_votes = np.bincount(changes % beats_per_bar, minlength=beats_per_bar)
    phase = int(np.argmax(phase_votes)) if len(changes) else 0

    penalty = np.full(n, change_cost)
    penalty[(np.arange(n) - phase) % beats_per_bar == 0] = change_cost * 0.5
    path = _viterbi(scores, penalty)
    return ChordAnalysis([all_labels[i] for i in path], key, phase)


def segments_from_beats(labels: list[str], beat_times: np.ndarray, end_time: float) -> list[dict]:
    """Agrupa etiquetas por pulso en segmentos {startSec, endSec, chord}; omite "N"."""
    segs: list[dict] = []
    for i, label in enumerate(labels):
        start = float(beat_times[i])
        end = float(beat_times[i + 1]) if i + 1 < len(beat_times) else end_time
        if segs and segs[-1]["chord"] == label and abs(segs[-1]["endSec"] - start) < 1e-6:
            segs[-1]["endSec"] = end
        else:
            segs.append({"startSec": start, "endSec": end, "chord": label})
    return [s for s in segs if s["chord"] != "N"]
