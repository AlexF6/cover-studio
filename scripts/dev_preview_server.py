#!/usr/bin/env python3
"""Servidor local de vista previa dev sin dependencias externas.

Sirve la interfaz en http://127.0.0.1:4173 y conecta las llamadas /api/*
directamente con el binario Rust core-audio, ffmpeg y el sidecar Python ai-worker.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import mimetypes
import subprocess
import sys
import tempfile
import threading
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

REPO_ROOT = Path(__file__).resolve().parents[1]
UI_DIR = REPO_ROOT / "ui"
UI_DIST = UI_DIR / "dist"
_TMP = Path(tempfile.gettempdir())
CACHE_DIR = Path(os.environ.get("COVER_CACHE_DIR", _TMP / "cover_studio_cache"))
PROBE_CLI = Path(os.environ.get("COVER_PROBE_CLI", _TMP / ("cover_probe_cli.exe" if os.name == "nt" else "cover_probe_cli")))
# Orígenes de la app de escritorio (Tauri) y del servidor de desarrollo de Vite
ALLOWED_ORIGINS = {"tauri://localhost", "http://tauri.localhost", "https://tauri.localhost", "http://localhost:1420"}
WORKER_PY = REPO_ROOT / "ai-worker" / "worker.py"
AI_WORKER_DIR = REPO_ROOT / "ai-worker"
_VENV_PY = AI_WORKER_DIR / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
WORKER_PYTHON = str(_VENV_PY) if _VENV_PY.exists() else sys.executable
HOST = "127.0.0.1"
PORT = int(os.environ.get("COVER_PREVIEW_PORT", "4173"))
MAX_UPLOAD_BYTES = 120 * 1024 * 1024
_TRACK_HASH_RE = re.compile(r"^[0-9a-f]{16}$")

if str(AI_WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(AI_WORKER_DIR))

from providers import detect_accelerators  # noqa: E402
from security import parse_lrc_safe, sanitize_lyric_text  # noqa: E402


def run_probe_cli(args: list[str], timeout_s: int = 30) -> tuple[int, str]:
    proc = subprocess.run(
        [str(PROBE_CLI), *args],
        capture_output=True,
        text=True,
        check=False,
        timeout=timeout_s,
    )
    if proc.returncode != 0:
        return 500, json.dumps({"error": proc.stderr.strip() or "probe_cli error"})
    return 200, proc.stdout.strip()


def run_ai_worker_health() -> dict:
    payload = (
        '{"jsonrpc":"2.0","id":1,"method":"check_accelerators","params":{}}\n'
        '{"jsonrpc":"2.0","id":2,"method":"list_models","params":{}}\n'
    )
    proc = subprocess.run(
        [WORKER_PYTHON, str(WORKER_PY)],
        input=payload,
        capture_output=True,
        text=True,
        check=False,
        timeout=5,
    )
    lines = [line for line in proc.stdout.splitlines() if line.strip()]
    acc = json.loads(lines[0]).get("result") if len(lines) > 0 else None
    models_res = json.loads(lines[1]).get("result", {}) if len(lines) > 1 else {}
    return {"accelerators": acc, "models": models_res.get("models", [])}


def get_cached_track_dir(track_hash: str) -> Path | None:
    if not _TRACK_HASH_RE.match(track_hash):
        return None
    target = (CACHE_DIR / track_hash).resolve()
    if CACHE_DIR.resolve() not in target.parents or not target.is_dir():
        return None
    return target


def analyze_uploaded_audio(raw_audio: bytes, raw_filename: str) -> tuple[int, dict]:
    safe_ext = Path(re.sub(r"[^A-Za-z0-9_.-]", "_", raw_filename)).suffix.lower()
    if safe_ext not in {".mp3", ".wav", ".flac", ".ogg", ".m4a", ".aac", ".opus", ".webm"}:
        safe_ext = ".bin"

    track_hash = hashlib.sha256(raw_audio).hexdigest()[:16]
    track_dir = CACHE_DIR / track_hash
    track_dir.mkdir(parents=True, exist_ok=True)
    in_path = track_dir / f"upload{safe_ext}"
    wav_path = track_dir / "mono_22k.wav"

    if not in_path.exists():
        in_path.write_bytes(raw_audio)
    if not wav_path.exists():
        ff = subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-v",
                "error",
                "-i",
                str(in_path),
                "-vn",
                "-ac",
                "1",
                "-ar",
                "22050",
                "-f",
                "wav",
                "-c:a",
                "pcm_s16le",
                str(wav_path),
            ],
            capture_output=True,
            text=True,
            check=False,
            timeout=60,
        )
        if ff.returncode != 0 or not wav_path.exists():
            return 400, {"error": f"ffmpeg no pudo decodificar el audio: {ff.stderr.strip()}"}

    status, out = run_probe_cli(["analyze", str(wav_path)], timeout_s=60)
    if status != 200:
        return status, json.loads(out)

    analysis = json.loads(out)
    accel = detect_accelerators(AI_WORKER_DIR)
    whisper_ready = bool(accel.get("whisper_cpp_binary"))
    return 200, {
        "trackHash": track_hash,
        "localPath": str(in_path.resolve()),
        "analysis": analysis,
        "lyricsStatus": {
            "autoAsrAvailable": whisper_ready,
            "reason": (
                "whisper.cpp listo."
                if whisper_ready
                else "Transcripción automática de voz (whisper.cpp Vulkan + modelo GGML SHA-256) corresponde a Fase 2; ya puedes pegar letra o cargar .lrc y sincronizarla en vivo."
            ),
        },
    }


def qs_int(qs: dict, key: str, default: int, lo: int, hi: int) -> int:
    try:
        value = int(qs.get(key, [str(default)])[0])
    except (TypeError, ValueError):
        value = default
    return max(lo, min(hi, value))


def qs_float(qs: dict, key: str, default: float, lo: float, hi: float) -> float:
    try:
        value = float(qs.get(key, [str(default)])[0])
    except (TypeError, ValueError):
        value = default
    if value != value:  # NaN
        value = default
    return max(lo, min(hi, value))


_RUBBERBAND_AVAILABLE: bool | None = None


def has_rubberband() -> bool:
    global _RUBBERBAND_AVAILABLE
    if _RUBBERBAND_AVAILABLE is None:
        proc = subprocess.run(
            ["ffmpeg", "-hide_banner", "-filters"],
            capture_output=True,
            text=True,
            check=False,
            timeout=10,
        )
        _RUBBERBAND_AVAILABLE = " rubberband " in proc.stdout
    return _RUBBERBAND_AVAILABLE


def build_atempo_chain(ratio: float) -> list[str]:
    # atempo solo acepta 0.5..2.0 por instancia
    parts: list[str] = []
    while ratio < 0.5:
        parts.append("atempo=0.5")
        ratio /= 0.5
    while ratio > 2.0:
        parts.append("atempo=2.0")
        ratio /= 2.0
    parts.append(f"atempo={ratio:.6f}")
    return parts


PRACTICE_MIXES = {"original": None, "noguitar": "stems/no_guitar.wav", "guitar": "stems/guitar.wav"}


def render_practice_audio(
    track_dir: Path, semitones: int, speed: float, mix: str = "original"
) -> tuple[Path | None, str]:
    """Renderiza la pista (o un stem) en estéreo a resolución completa con tono/velocidad independientes."""
    stem_rel = PRACTICE_MIXES.get(mix)
    if stem_rel:
        stem = track_dir / stem_rel
        if not stem.exists():
            return None, "Los stems aún no están listos: espera a que termine el análisis profundo."
        sources = [stem]
        if semitones == 0 and abs(speed - 1.0) < 0.001:
            return stem, ""
    else:
        sources = sorted(p for p in track_dir.glob("upload.*") if p.is_file())
    if not sources:
        return None, "No se encuentra el audio original en caché; vuelve a insertar la pista."
    out_path = track_dir / f"practice_{mix}_{semitones:+d}_{speed:.2f}.wav"
    if out_path.exists():
        return out_path, ""

    pitch = 2.0 ** (semitones / 12.0)
    if has_rubberband():
        filt = (
            f"rubberband=tempo={speed:.4f}:pitch={pitch:.6f}"
            ":transients=crisp:pitchq=quality:channels=together"
        )
    else:
        # Fallback: re-muestreo para el tono + atempo para compensar duración y aplicar velocidad
        filt = ",".join(
            [
                "aresample=44100",
                f"asetrate={44100 * pitch:.0f}",
                "aresample=44100",
                *build_atempo_chain(speed / pitch),
            ]
        )
    ff = subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-i",
            str(sources[0]),
            "-vn",
            "-ac",
            "2",
            "-ar",
            "44100",
            "-af",
            filt,
            "-c:a",
            "pcm_s16le",
            str(out_path),
        ],
        capture_output=True,
        text=True,
        check=False,
        timeout=180,
    )
    if ff.returncode != 0 or not out_path.exists():
        out_path.unlink(missing_ok=True)
        return None, f"ffmpeg no pudo renderizar la práctica: {ff.stderr.strip()}"
    return out_path, ""


STAGE_WEIGHTS_STEMS = {"decode": 0.03, "stems": 0.72, "harmony": 0.05, "notes": 0.2}
STAGE_WEIGHTS_NO_STEMS = {"decode": 0.05, "stems": 0.0, "harmony": 0.35, "notes": 0.6}
_jobs: dict[str, dict] = {}
_jobs_lock = threading.Lock()


def _job_progress(weights: dict[str, float], stage: str, fraction: float) -> float:
    order = list(weights)
    if stage == "done":
        return 1.0
    if stage not in weights:
        return 0.0
    done = sum(weights[k] for k in order[: order.index(stage)])
    return round(done + weights[stage] * fraction, 3)


def _run_deep_analysis(track_hash: str, source: Path, stems: bool) -> None:
    weights = STAGE_WEIGHTS_STEMS if stems else STAGE_WEIGHTS_NO_STEMS
    request = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "analyze_track",
        "params": {"input_path": f"{track_hash}/{source.name}", "out_dir": track_hash, "stems": stems},
    }
    env = {**os.environ, "COVER_WORKSPACE": str(CACHE_DIR)}
    try:
        proc = subprocess.Popen(
            [WORKER_PYTHON, str(WORKER_PY)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
        )
        assert proc.stdin and proc.stdout
        proc.stdin.write(json.dumps(request) + "\n")
        proc.stdin.close()
        for line in proc.stdout:
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            with _jobs_lock:
                job = _jobs[track_hash]
                if msg.get("method") == "progress":
                    params = msg.get("params", {})
                    job["stage"] = params.get("stage", job["stage"])
                    job["progress"] = _job_progress(weights, job["stage"], float(params.get("progress", 0)))
                elif "result" in msg:
                    job.update(status="done", stage="done", progress=1.0)
                elif "error" in msg:
                    job.update(status="error", error=msg["error"].get("message", "Error desconocido"))
        proc.wait(timeout=30)
        with _jobs_lock:
            job = _jobs[track_hash]
            if job["status"] == "running":
                err = (proc.stderr.read() if proc.stderr else "").strip().splitlines()
                job.update(status="error", error=err[-1] if err else f"El worker terminó con código {proc.returncode}")
    except Exception as exc:  # noqa: BLE001
        with _jobs_lock:
            _jobs[track_hash].update(status="error", error=str(exc))


def deep_analysis_state(track_hash: str, start: bool, stems: bool = True) -> tuple[int, dict]:
    track_dir = get_cached_track_dir(track_hash)
    if not track_dir:
        return 404, {"error": "Pista no encontrada en caché."}
    result_file = track_dir / "analysis_v2.json"
    cached = json.loads(result_file.read_text()) if result_file.exists() else None
    # Los resultados anteriores a la v3 no traen la melodía vocal: al pedir un análisis nuevo se rehacen
    fresh = bool(cached) and cached.get("version", 0) >= 3
    with _jobs_lock:
        job = _jobs.get(track_hash)
        if cached and (fresh or not start) and (not job or job["status"] != "running"):
            return 200, {"status": "done", "progress": 1.0, "stage": "done", "result": cached}
        if job and (job["status"] == "running" or not start):
            return 200, dict(job)
        if not start:
            return 200, {"status": "idle", "progress": 0.0, "stage": ""}
        sources = sorted(p for p in track_dir.glob("upload.*") if p.is_file())
        if not sources:
            return 404, {"error": "No se encuentra el audio original en caché."}
        _jobs[track_hash] = {"status": "running", "stage": "queued", "progress": 0.0, "stems": stems}
        threading.Thread(target=_run_deep_analysis, args=(track_hash, sources[0], stems), daemon=True).start()
        return 202, dict(_jobs[track_hash])


def build_synced_lyrics(raw_content: str, duration_sec: float) -> dict:
    lrc_lines = parse_lrc_safe(raw_content)
    if lrc_lines:
        lines_out = []
        for idx, item in enumerate(lrc_lines):
            start_sec = item["start_ms"] / 1000.0
            end_sec = (
                lrc_lines[idx + 1]["start_ms"] / 1000.0
                if idx + 1 < len(lrc_lines)
                else max(start_sec + 3.0, duration_sec)
            )
            lines_out.append(
                {
                    "startSec": start_sec,
                    "endSec": end_sec,
                    "text": item["text"],
                    "synced": True,
                }
            )
        return {"format": "lrc", "needsManualSync": False, "lines": lines_out}

    sanitized = sanitize_lyric_text(raw_content)
    plain_lines = [ln.strip() for ln in sanitized.splitlines() if ln.strip()]
    if not plain_lines:
        return {"format": "empty", "needsManualSync": False, "lines": []}

    usable_dur = max(duration_sec, float(len(plain_lines) * 3))
    lead_in = min(3.0, usable_dur * 0.05)
    span = max(usable_dur - lead_in, float(len(plain_lines)))
    per_line = span / len(plain_lines)

    lines_out = []
    for idx, text in enumerate(plain_lines):
        s = lead_in + idx * per_line
        e = s + per_line
        lines_out.append({"startSec": s, "endSec": e, "text": text, "synced": False})

    return {"format": "plain_estimated", "needsManualSync": True, "lines": lines_out}


class PreviewHandler(BaseHTTPRequestHandler):
    def _cors(self) -> None:
        origin = self.headers.get("Origin", "")
        if origin in ALLOWED_ORIGINS:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(HTTPStatus.NO_CONTENT)
        self._cors()
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Filename")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _send_bytes(self, status: int, content_type: str, body: bytes) -> None:
        self.send_response(status)
        self._cors()
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _serve_file(self, file_path: Path, content_type: str) -> None:
        if not file_path.is_file():
            self._send_bytes(HTTPStatus.NOT_FOUND, "text/plain; charset=utf-8", b"Not found")
            return
        self._send_bytes(HTTPStatus.OK, content_type, file_path.read_bytes())

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)

        if not path.startswith("/api/"):
            rel = "index.html" if path in ("/", "/index.html") else path.lstrip("/")
            target = (UI_DIST / rel).resolve()
            if UI_DIST.resolve() not in target.parents:
                self._send_bytes(HTTPStatus.FORBIDDEN, "text/plain", b"Forbidden")
                return
            if not target.is_file():
                if not (UI_DIST / "index.html").exists():
                    self._send_bytes(
                        HTTPStatus.NOT_FOUND,
                        "text/plain; charset=utf-8",
                        "Falta el build de la UI: ejecuta `npm run build` en ui/.".encode("utf-8"),
                    )
                    return
                target = UI_DIST / "index.html"  # rutas del SPA
            ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
            if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
                ctype += "; charset=utf-8"
            self._serve_file(target, ctype)
            return

        if path == "/api/deep-analysis":
            status, payload = deep_analysis_state(qs.get("trackHash", [""])[0], start=False)
            self._send_bytes(status, "application/json; charset=utf-8", json.dumps(payload).encode("utf-8"))
            return

        if path == "/api/probe":
            mode = qs.get("mode", ["native"])[0]
            if mode not in {"native", "sim-4sio", "sim-4sio-conflict"}:
                mode = "native"
            status, out = run_probe_cli(["probe", mode])
            self._send_bytes(status, "application/json; charset=utf-8", out.encode("utf-8"))
            return

        if path == "/api/calibrate":
            sr = str(qs_int(qs, "sr", 48000, 8000, 192000))
            delay = str(qs_int(qs, "delay", 288, 0, 48000))
            status, out = run_probe_cli(["calibrate", sr, delay])
            self._send_bytes(status, "application/json; charset=utf-8", out.encode("utf-8"))
            return

        if path == "/api/validate":
            ch0 = str(qs_int(qs, "ch0", 0, 0, 63))
            ch1 = str(qs_int(qs, "ch1", 1, 0, 63))
            max_in = str(qs_int(qs, "maxIn", 2, 0, 64))
            status, out = run_probe_cli(["validate-dual", ch0, ch1, max_in])
            self._send_bytes(status, "application/json; charset=utf-8", out.encode("utf-8"))
            return

        if path == "/api/ai-health":
            data = run_ai_worker_health()
            self._send_bytes(
                HTTPStatus.OK,
                "application/json; charset=utf-8",
                json.dumps(data).encode("utf-8"),
            )
            return

        if path == "/api/export-midi":
            track_hash = qs.get("trackHash", [""])[0]
            transpose = qs_int(qs, "transpose", 0, -12, 12)
            track_dir = get_cached_track_dir(track_hash)
            if not track_dir or not (track_dir / "mono_22k.wav").exists():
                self._send_bytes(
                    HTTPStatus.NOT_FOUND,
                    "application/json; charset=utf-8",
                    json.dumps({"error": "Pista no encontrada en caché."}).encode("utf-8"),
                )
                return
            out_mid = track_dir / f"guitar_{transpose}.mid"
            status, out = run_probe_cli(
                ["export-midi", str(track_dir / "mono_22k.wav"), str(out_mid), str(transpose)],
                timeout_s=60,
            )
            if status != 200 or not out_mid.exists():
                self._send_bytes(status, "application/json; charset=utf-8", out.encode("utf-8"))
                return
            self.send_response(HTTPStatus.OK)
            self._cors()
            self.send_header("Content-Type", "audio/midi")
            self.send_header("Content-Disposition", 'attachment; filename="cover_guitar.mid"')
            midi_bytes = out_mid.read_bytes()
            self.send_header("Content-Length", str(len(midi_bytes)))
            self.end_headers()
            self.wfile.write(midi_bytes)
            return

        if path == "/api/render-practice":
            track_hash = qs.get("trackHash", [""])[0]
            semitones = qs_int(qs, "semitones", 0, -12, 12)
            speed = round(qs_float(qs, "speed", 1.0, 0.5, 1.5), 2)
            mix = qs.get("mix", ["original"])[0]
            if mix not in PRACTICE_MIXES:
                mix = "original"
            track_dir = get_cached_track_dir(track_hash)
            if not track_dir:
                self._send_bytes(
                    HTTPStatus.NOT_FOUND,
                    "application/json; charset=utf-8",
                    json.dumps({"error": "Pista no encontrada en caché."}).encode("utf-8"),
                )
                return
            out_path, err = render_practice_audio(track_dir, semitones, speed, mix)
            if not out_path:
                self._send_bytes(
                    HTTPStatus.INTERNAL_SERVER_ERROR,
                    "application/json; charset=utf-8",
                    json.dumps({"error": err}).encode("utf-8"),
                )
                return
            if qs.get("format", [""])[0] == "path":
                # El motor nativo lee el archivo directamente de la caché
                body = json.dumps({"path": str(out_path.resolve())}).encode("utf-8")
                self._send_bytes(HTTPStatus.OK, "application/json; charset=utf-8", body)
                return
            self._serve_file(out_path, "audio/wav")
            return

        if path == "/api/export-notes-midi":
            track_hash = qs.get("trackHash", [""])[0]
            source = "vocalNotes" if qs.get("source", ["guitar"])[0] == "voice" else "notes"
            transpose = qs_int(qs, "transpose", 0, -12, 12)
            track_dir = get_cached_track_dir(track_hash)
            result_file = track_dir / "analysis_v2.json" if track_dir else None
            if not result_file or not result_file.exists():
                self._send_bytes(
                    HTTPStatus.NOT_FOUND,
                    "application/json; charset=utf-8",
                    json.dumps({"error": "Aún no hay análisis profundo de esta pista."}).encode("utf-8"),
                )
                return
            from midi_write import notes_to_midi  # noqa: PLC0415

            data = json.loads(result_file.read_text())
            midi = notes_to_midi(data.get(source, []), float(data.get("bpm", 120)), transpose, program=27 if source == "notes" else 54)
            self.send_response(HTTPStatus.OK)
            self._cors()
            self.send_header("Content-Type", "audio/midi")
            self.send_header("Content-Length", str(len(midi)))
            self.end_headers()
            self.wfile.write(midi)
            return

        if path == "/api/pitch-shift":
            track_hash = qs.get("trackHash", [""])[0]
            semitones = qs_int(qs, "semitones", 0, -12, 12)
            track_dir = get_cached_track_dir(track_hash)
            if not track_dir or not (track_dir / "mono_22k.wav").exists():
                self._send_bytes(
                    HTTPStatus.NOT_FOUND,
                    "application/json; charset=utf-8",
                    json.dumps({"error": "Pista no encontrada en caché."}).encode("utf-8"),
                )
                return
            shifted_wav = track_dir / f"shifted_{semitones}.wav"
            if not shifted_wav.exists():
                status, out = run_probe_cli(
                    [
                        "pitch-shift",
                        str(track_dir / "mono_22k.wav"),
                        str(shifted_wav),
                        str(semitones),
                    ],
                    timeout_s=90,
                )
                if status != 200 or not shifted_wav.exists():
                    self._send_bytes(status, "application/json; charset=utf-8", out.encode("utf-8"))
                    return
            self._serve_file(shifted_wav, "audio/wav")
            return

        self._send_bytes(HTTPStatus.NOT_FOUND, "text/plain; charset=utf-8", b"Not found")

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        path = parsed.path
        if path == "/api/deep-analysis":
            qs = parse_qs(parsed.query)
            stems = qs.get("stems", ["1"])[0] != "0"
            status, payload = deep_analysis_state(qs.get("trackHash", [""])[0], start=True, stems=stems)
            self._send_bytes(status, "application/json; charset=utf-8", json.dumps(payload).encode("utf-8"))
            return
        content_len = int(self.headers.get("Content-Length", "0"))
        if content_len <= 0 or content_len > MAX_UPLOAD_BYTES:
            self._send_bytes(
                HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                "application/json; charset=utf-8",
                json.dumps({"error": "Archivo vacío o superior a 120 MB."}).encode("utf-8"),
            )
            return

        body = self.rfile.read(content_len)

        if path == "/api/analyze-track":
            qs = parse_qs(parsed.query)
            raw_name = qs.get("filename", [None])[0] or self.headers.get("X-Filename", "pista.mp3")
            filename = unquote(raw_name)
            status, payload = analyze_uploaded_audio(body, filename)
            self._send_bytes(
                status, "application/json; charset=utf-8", json.dumps(payload).encode("utf-8")
            )
            return

        if path == "/api/parse-lyrics":
            try:
                req = json.loads(body.decode("utf-8"))
                content = str(req.get("content", ""))
                duration_sec = float(req.get("durationSec", 180.0))
            except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
                self._send_bytes(
                    HTTPStatus.BAD_REQUEST,
                    "application/json; charset=utf-8",
                    json.dumps({"error": f"JSON inválido: {exc}"}).encode("utf-8"),
                )
                return

            payload = build_synced_lyrics(content, duration_sec)
            self._send_bytes(
                HTTPStatus.OK, "application/json; charset=utf-8", json.dumps(payload).encode("utf-8")
            )
            return

        self._send_bytes(HTTPStatus.NOT_FOUND, "text/plain; charset=utf-8", b"Not found")


def main() -> None:
    if not PROBE_CLI.exists():
        raise SystemExit(f"No existe {PROBE_CLI}; compila probe_cli.rs primero.")
    server = ThreadingHTTPServer((HOST, PORT), PreviewHandler)
    print(f"Cover Studio Dev Preview escuchando en http://{HOST}:{PORT}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
