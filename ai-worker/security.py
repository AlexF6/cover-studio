"""Controles de seguridad para descarga de modelos Hugging Face y sanitización de letras/metadatos."""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import struct
from pathlib import Path
from typing import Any

ALLOWED_FORMATS = frozenset({"onnx", "ggml", "safetensors"})
FORBIDDEN_EXTENSIONS = frozenset(
    {".pt", ".pth", ".pkl", ".pickle", ".ckpt", ".joblib", ".py", ".dll", ".exe", ".bat", ".ps1"}
)

_HEX_40_RE = re.compile(r"^[0-9a-fA-F]{40}$")
_HEX_64_RE = re.compile(r"^[0-9a-fA-F]{64}$")
_HF_REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_GH_PATH_RE = re.compile(r"^[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*$")
_ANSI_ESCAPE_RE = re.compile(r"\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])")
_LRC_LINE_RE = re.compile(r"^\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]\s*(.*)$")


class SecurityValidationError(ValueError):
    """Error lanzado al detectar un formato inseguro, hash inválido o ruta maliciosa."""


def validate_safe_filename(filename: str) -> str:
    if not filename or "/" in filename or "\\" in filename or ".." in filename:
        raise SecurityValidationError(f"Nombre de archivo inseguro: {filename!r}")
    lower = filename.lower()
    for ext in FORBIDDEN_EXTENSIONS:
        if lower.endswith(ext):
            raise SecurityValidationError(
                f"Extensión prohibida ({ext}) en {filename!r}: no se permiten archivos Pickle/ejecutables."
            )
    return filename


def validate_manifest_entry(entry: dict[str, Any]) -> None:
    fmt = entry.get("format")
    if fmt not in ALLOWED_FORMATS:
        raise SecurityValidationError(
            f"Formato no permitido {fmt!r} para modelo {entry.get('id')!r}. Solo se admiten {sorted(ALLOWED_FORMATS)}."
        )

    filename = validate_safe_filename(str(entry.get("filename", "")))
    if fmt == "onnx" and not filename.lower().endswith(".onnx"):
        raise SecurityValidationError(f"El modelo ONNX {filename!r} debe terminar en .onnx")
    if fmt == "safetensors" and not filename.lower().endswith(".safetensors"):
        raise SecurityValidationError(f"El modelo Safetensors {filename!r} debe terminar en .safetensors")

    source = str(entry.get("source", "huggingface"))
    if source == "huggingface":
        repo = str(entry.get("hf_repo", ""))
        if "PENDING_VERIFICATION" in repo or not _HF_REPO_RE.match(repo):
            raise SecurityValidationError(
                f"Repositorio Hugging Face no verificado o inválido para {entry.get('id')!r}: {repo!r}"
            )
    elif source == "github":
        repo = str(entry.get("gh_repo", ""))
        gh_path = str(entry.get("gh_path", ""))
        if not _HF_REPO_RE.match(repo) or not _GH_PATH_RE.match(gh_path) or ".." in gh_path:
            raise SecurityValidationError(
                f"Repositorio/ruta GitHub inválidos para {entry.get('id')!r}: {repo!r} {gh_path!r}"
            )
    else:
        raise SecurityValidationError(f"Origen de modelo no permitido {source!r} para {entry.get('id')!r}")

    revision = str(entry.get("revision", ""))
    if not _HEX_40_RE.match(revision):
        raise SecurityValidationError(
            f"Se requiere commit SHA-1 pineado de 40 hex chars para {entry.get('id')!r}, recibido: {revision!r}"
        )

    sha256 = str(entry.get("sha256", ""))
    if not _HEX_64_RE.match(sha256):
        raise SecurityValidationError(
            f"Se requiere SHA-256 de 64 hex chars verificado para {entry.get('id')!r}, recibido: {sha256!r}"
        )


def model_download_url(entry: dict[str, Any]) -> str:
    """URL inmutable (fijada por commit) desde la que se descarga un modelo ya validado."""
    validate_manifest_entry(entry)
    if entry.get("source", "huggingface") == "github":
        return (
            f"https://raw.githubusercontent.com/{entry['gh_repo']}/{entry['revision']}/{entry['gh_path']}"
        )
    return f"https://huggingface.co/{entry['hf_repo']}/resolve/{entry['revision']}/{entry['filename']}"


def compute_sha256(file_path: Path, chunk_size: int = 1024 * 1024) -> str:
    digest = hashlib.sha256()
    with file_path.open("rb") as fh:
        while True:
            chunk = fh.read(chunk_size)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def check_magic_bytes(file_path: Path, expected_format: str) -> None:
    """Comprueba la cabecera binaria para rechazar archivos Pickle/ZIP disfrazados."""
    if expected_format not in ALLOWED_FORMATS:
        raise SecurityValidationError(f"Formato desconocido: {expected_format!r}")

    with file_path.open("rb") as fh:
        header = fh.read(16)

    if len(header) < 4:
        raise SecurityValidationError(f"Archivo demasiado pequeño o vacío: {file_path}")

    # Rechazar archivos ZIP (como PyTorch .pt/.pth) y opcodes Pickle (proto 2..5)
    if header.startswith(b"PK\x03\x04") or header[:2] in {
        b"\x80\x02",
        b"\x80\x03",
        b"\x80\x04",
        b"\x80\x05",
    }:
        raise SecurityValidationError(
            f"Detectada firma ZIP/Pickle potencialmente ejecutable dentro de {file_path.name}"
        )

    if expected_format == "ggml":
        valid_ggml = (b"ggml", b"ggjt", b"gguf", b"lmgg", b"tjgg", b"fugg")
        if not any(header.startswith(sig) for sig in valid_ggml):
            raise SecurityValidationError(
                f"Firma GGML/GGUF inválida en {file_path.name}: {header[:4]!r}"
            )
    elif expected_format == "safetensors":
        if len(header) < 9:
            raise SecurityValidationError(f"Cabecera Safetensors incompleta en {file_path.name}")
        header_len = struct.unpack("<Q", header[:8])[0]
        if header_len == 0 or header_len > 100 * 1024 * 1024 or header[8:9] != b"{":
            raise SecurityValidationError(f"Cabecera Safetensors inválida en {file_path.name}")


def verify_model_file(file_path: Path, expected_format: str, expected_sha256: str) -> str:
    if not _HEX_64_RE.match(expected_sha256):
        raise SecurityValidationError("El SHA-256 esperado no está verificado (64 hex chars requeridos).")
    validate_safe_filename(file_path.name)
    check_magic_bytes(file_path, expected_format)
    actual = compute_sha256(file_path)
    if not hmac.compare_digest(actual.lower(), expected_sha256.lower()):
        raise SecurityValidationError(
            f"Mismatch SHA-256 en {file_path.name}: esperado {expected_sha256}, obtenido {actual}"
        )
    return actual


def safe_resolve_under_dir(base_dir: Path, target_path: str) -> Path:
    resolved_base = base_dir.resolve()
    candidate = (resolved_base / target_path).resolve()
    if candidate != resolved_base and resolved_base not in candidate.parents:
        raise SecurityValidationError(
            f"Acceso fuera del directorio permitido bloqueado: {target_path!r}"
        )
    return candidate


def sanitize_lyric_text(raw_text: str, max_chars: int = 50_000) -> str:
    """Limpia secuencias de control/ANSI y limita longitud para tratar letras como datos inertes."""
    if not isinstance(raw_text, str):
        raise SecurityValidationError("La letra debe ser una cadena UTF-8.")
    cleaned = _ANSI_ESCAPE_RE.sub("", raw_text)
    cleaned = cleaned.replace("\r\n", "\n").replace("\r", "\n")
    cleaned = "".join(ch for ch in cleaned if ch == "\n" or ch == "\t" or ord(ch) >= 32)
    return cleaned[:max_chars]


def parse_lrc_safe(lrc_content: str) -> list[dict[str, Any]]:
    sanitized = sanitize_lyric_text(lrc_content)
    lines: list[dict[str, Any]] = []
    for raw_line in sanitized.splitlines():
        stripped = raw_line.strip()
        if not stripped:
            continue
        match = _LRC_LINE_RE.match(stripped)
        if not match:
            continue
        minutes = int(match.group(1))
        seconds = int(match.group(2))
        frac_str = match.group(3) or "0"
        millis = int(frac_str.ljust(3, "0")[:3])
        text = match.group(4).strip()
        start_ms = (minutes * 60 + seconds) * 1000 + millis
        lines.append({"start_ms": start_ms, "text": text})
    lines.sort(key=lambda item: item["start_ms"])
    return lines


def load_manifest(manifest_path: Path) -> dict[str, Any]:
    with manifest_path.open("r", encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict) or "models" not in data:
        raise SecurityValidationError("Manifiesto models.lock.json mal formado.")
    return data
