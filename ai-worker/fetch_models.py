"""Descarga los modelos de models.lock.json desde URLs fijadas por commit y verifica su SHA-256.

Uso:
    python fetch_models.py            # modelos del modo guitarra
    python fetch_models.py --all      # incluye los opcionales (modo voz)
"""

from __future__ import annotations

import argparse
import sys
import urllib.request
from pathlib import Path

from security import (
    SecurityValidationError,
    check_magic_bytes,
    compute_sha256,
    load_manifest,
    model_download_url,
    validate_manifest_entry,
    validate_safe_filename,
    verify_model_file,
)

WORKER_DIR = Path(__file__).resolve().parent
MODELS_DIR = WORKER_DIR / "models"


def fetch_entry(entry: dict, models_dir: Path = MODELS_DIR) -> Path:
    validate_manifest_entry(entry)
    filename = validate_safe_filename(str(entry["filename"]))
    target = models_dir / filename
    if target.exists():
        try:
            verify_model_file(target, entry["format"], entry["sha256"])
            print(f"✓ {entry['id']}: ya verificado", flush=True)
            return target
        except SecurityValidationError:
            target.unlink()

    models_dir.mkdir(parents=True, exist_ok=True)
    partial = models_dir / f"{filename}.part"
    url = model_download_url(entry)
    print(f"↓ {entry['id']}: {url}", flush=True)
    with urllib.request.urlopen(url, timeout=60) as resp, partial.open("wb") as out:  # noqa: S310 (URL fijada)
        while True:
            chunk = resp.read(1024 * 1024)
            if not chunk:
                break
            out.write(chunk)
    # Se verifica el archivo temporal antes de darlo por bueno
    try:
        check_magic_bytes(partial, entry["format"])
        actual = compute_sha256(partial)
        if actual.lower() != str(entry["sha256"]).lower():
            raise SecurityValidationError(
                f"SHA-256 no coincide para {entry['id']}: esperado {entry['sha256']}, obtenido {actual}"
            )
    except SecurityValidationError:
        partial.unlink(missing_ok=True)
        raise
    partial.replace(target)
    print(f"✓ {entry['id']}: verificado", flush=True)
    return target


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--all", action="store_true", help="Incluir modelos opcionales (modo voz).")
    args = parser.parse_args()
    manifest = load_manifest(WORKER_DIR / "models.lock.json")
    failures = 0
    for entry in manifest["models"]:
        if entry.get("optional") and not args.all:
            continue
        try:
            fetch_entry(entry)
        except (SecurityValidationError, OSError) as exc:
            failures += 1
            print(f"✗ {entry.get('id')}: {exc}", file=sys.stderr, flush=True)
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
