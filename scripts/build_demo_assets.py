#!/usr/bin/env python3
"""Regenera los assets profundos de la demo (`deep.json`, `guitar.mp3`, `noguitar.mp3`)
usando `ai-worker` (htdemucs_6s + music_dsp + Basic Pitch) sobre `ui/public/demo/expo.mp3`.

Ejecutar en Windows (donde está `ai-worker/.venv` con los modelos descargados):
    ai-worker\\.venv\\Scripts\\python.exe scripts\\build_demo_assets.py
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "ai-worker"))

import analysis  # noqa: E402


def wav_to_mp3(src: Path, dst: Path) -> None:
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-i", str(src), "-codec:a", "libmp3lame", "-b:a", "128k", str(dst)],
        check=True,
    )


def main() -> None:
    demo_dir = ROOT / "ui" / "public" / "demo"
    src_audio = demo_dir / "expo.mp3"
    if not src_audio.exists():
        raise SystemExit(f"No se encontró {src_audio}")

    with tempfile.TemporaryDirectory(prefix="cover_demo_") as tmp:
        out_dir = Path(tmp)
        print(f"Analizando {src_audio.name} con ai-worker...")
        res = analysis.analyze_song(
            src_audio,
            out_dir,
            progress=lambda stage, pct: print(f"  [{stage}] {round(pct * 100)}%"),
        )
        stems = res.get("stems") or {}
        if stems.get("guitar") and stems.get("noGuitar"):
            wav_to_mp3(out_dir / stems["guitar"], demo_dir / "guitar.mp3")
            wav_to_mp3(out_dir / stems["noGuitar"], demo_dir / "noguitar.mp3")
            res["stems"] = {"guitar": "demo/guitar.mp3", "noGuitar": "demo/noguitar.mp3"}
        else:
            res["stems"] = None

        deep_path = demo_dir / "deep.json"
        deep_path.write_text(json.dumps(res, ensure_ascii=False), encoding="utf-8")
        analysis_path = demo_dir / "analysis.json"
        if analysis_path.exists():
            a = json.loads(analysis_path.read_text(encoding="utf-8"))
            a["hasDeep"] = True
            analysis_path.write_text(json.dumps(a, ensure_ascii=False), encoding="utf-8")
        print(f"Listo: {deep_path}")


if __name__ == "__main__":
    main()
