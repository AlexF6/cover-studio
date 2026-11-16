"""Detección de aceleradores locales para AMD RX 6600 (DirectML + Vulkan) sin PyTorch."""

from __future__ import annotations

import platform
import shutil
from pathlib import Path
from typing import Any


def detect_accelerators(worker_dir: Path | None = None) -> dict[str, Any]:
    os_name = platform.system().lower()
    ort_providers: list[str] = []
    ort_available = False

    try:
        import onnxruntime as ort  # type: ignore

        ort_available = True
        ort_providers = list(ort.get_available_providers())
    except ImportError:
        ort_providers = []

    directml_ready = "DmlExecutionProvider" in ort_providers
    preferred_ort_provider = (
        "DmlExecutionProvider"
        if directml_ready
        else ("CPUExecutionProvider" if "CPUExecutionProvider" in ort_providers else None)
    )

    base = worker_dir or Path(__file__).resolve().parent
    whisper_candidates = [
        base / "bin" / "whisper-cli.exe",
        base / "bin" / "whisper-cli",
        shutil.which("whisper-cli") or "",
        shutil.which("whisper-vulkan") or "",
    ]
    whisper_bin = next(
        (str(p) for p in whisper_candidates if p and Path(p).exists()),
        None,
    )

    ffmpeg_bin = shutil.which("ffmpeg")

    return {
        "os": os_name,
        "pytorch_installed": False,  # Diseño libre de PyTorch por seguridad y tamaño
        "onnxruntime_available": ort_available,
        "onnxruntime_providers": ort_providers,
        "directml_ready": directml_ready,
        "preferred_ort_provider": preferred_ort_provider,
        "whisper_cpp_binary": whisper_bin,
        "ffmpeg_binary": ffmpeg_bin,
    }
