"""Sidecar JSON-RPC 2.0 sobre stdio para Cover Studio (sin PyTorch ni LLMs)."""

from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path
from typing import Any, Callable

from providers import detect_accelerators
from security import (
    SecurityValidationError,
    load_manifest,
    parse_lrc_safe,
    safe_resolve_under_dir,
    sanitize_lyric_text,
    validate_manifest_entry,
    verify_model_file,
)

WORKER_DIR = Path(__file__).resolve().parent
DEFAULT_MANIFEST = WORKER_DIR / "models.lock.json"
MODELS_DIR = WORKER_DIR / "models"
# Directorio donde el host deja las canciones y recoge resultados; el worker no lee ni escribe fuera
WORKSPACE_DIR = Path(os.environ.get("COVER_WORKSPACE", Path(tempfile.gettempdir()) / "cover_studio_cache"))

Notify = Callable[[dict[str, Any]], None]
_verified_models: dict[str, Path] = {}


def resolve_verified_model(model_id: str, manifest_path: Path = DEFAULT_MANIFEST) -> Path | None:
    """Ruta del modelo si existe y su SHA-256 coincide con el manifiesto (se verifica una vez por proceso)."""
    if model_id in _verified_models:
        return _verified_models[model_id]
    manifest = load_manifest(manifest_path)
    entry = next((m for m in manifest["models"] if m.get("id") == model_id), None)
    if entry is None:
        return None
    validate_manifest_entry(entry)
    path = MODELS_DIR / str(entry["filename"])
    if not path.exists():
        return None
    verify_model_file(path, entry["format"], entry["sha256"])
    _verified_models[model_id] = path
    return path


def handle_request(
    request: dict[str, Any], workspace_root: Path | None = None, notify: Notify | None = None
) -> dict[str, Any]:
    req_id = request.get("id")
    if request.get("jsonrpc") != "2.0" or not isinstance(request.get("method"), str):
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32600, "message": "Invalid JSON-RPC 2.0 request"},
        }

    method = request["method"]
    params = request.get("params") or {}
    if not isinstance(params, dict):
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32602, "message": "Params must be a JSON object"},
        }

    try:
        if method == "health":
            return {"jsonrpc": "2.0", "id": req_id, "result": {"status": "ok", "version": "0.1.0"}}

        if method == "check_accelerators":
            return {"jsonrpc": "2.0", "id": req_id, "result": detect_accelerators(WORKER_DIR)}

        if method == "list_models":
            manifest = load_manifest(DEFAULT_MANIFEST)
            enriched = []
            for entry in manifest["models"]:
                item = dict(entry)
                try:
                    validate_manifest_entry(item)
                    item["locked_and_verified"] = True
                    item["validation_error"] = None
                except SecurityValidationError as exc:
                    item["locked_and_verified"] = False
                    item["validation_error"] = str(exc)
                enriched.append(item)
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"policy": manifest["policy"], "models": enriched},
            }

        if method == "verify_model_file":
            base_dir = Path(workspace_root or WORKER_DIR / "models")
            rel_path = str(params.get("relative_path", ""))
            expected_format = str(params.get("format", ""))
            expected_sha256 = str(params.get("sha256", ""))
            resolved = safe_resolve_under_dir(base_dir, rel_path)
            actual_sha256 = verify_model_file(resolved, expected_format, expected_sha256)
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"verified": True, "sha256": actual_sha256, "path": str(resolved)},
            }

        if method == "analyze_track":
            base_dir = Path(workspace_root or WORKSPACE_DIR)
            input_path = safe_resolve_under_dir(base_dir, str(params.get("input_path", "")))
            out_dir = safe_resolve_under_dir(base_dir, str(params.get("out_dir", "")))
            if not input_path.is_file():
                raise SecurityValidationError(f"No existe el audio de entrada: {input_path.name}")
            use_stems = bool(params.get("stems", True))
            models = {
                "stems": resolve_verified_model("stems_htdemucs_6s") if use_stems else None,
                "notes": resolve_verified_model("notes_basic_pitch"),
            }
            missing = [k for k, v in models.items() if v is None and (k != "stems" or use_stems)]

            def progress(stage: str, fraction: float) -> None:
                if notify:
                    notify({"jsonrpc": "2.0", "method": "progress", "params": {"id": req_id, "stage": stage, "progress": round(fraction, 3)}})

            import analysis  # noqa: PLC0415 (numpy/onnxruntime solo cuando se analiza)

            result = analysis.run_analysis(input_path, out_dir, models, progress)
            result["missingModels"] = missing
            return {"jsonrpc": "2.0", "id": req_id, "result": result}

        if method == "parse_lyrics_safe":
            raw_text = str(params.get("content", ""))
            mode = str(params.get("mode", "lrc"))
            if mode == "lrc":
                result: Any = {"lines": parse_lrc_safe(raw_text)}
            else:
                result = {"text": sanitize_lyric_text(raw_text)}
            return {"jsonrpc": "2.0", "id": req_id, "result": result}

        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32601, "message": f"Method not found: {method}"},
        }
    except SecurityValidationError as exc:
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32001, "message": f"Security validation error: {exc}"},
        }
    except Exception as exc:  # pragma: no cover
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32000, "message": str(exc)},
        }


def main() -> None:
    for line in sys.stdin:
        stripped = line.strip()
        if not stripped:
            continue
        try:
            payload = json.loads(stripped)
        except json.JSONDecodeError as exc:
            resp = {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32700, "message": f"Parse error: {exc}"},
            }
        else:
            resp = handle_request(payload, notify=_emit)
        _emit(resp)


def _emit(message: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()
