#!/usr/bin/env python3
"""Generate SHA-256, byte size, and data row count manifest for data/raw/trai/*.csv."""

from __future__ import annotations

import csv
import hashlib
import json
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
RAW_DIR = REPO_ROOT / "data" / "raw" / "trai"
OUTPUT_PATH = Path(__file__).resolve().parent / "output" / "input-manifest.json"


def build_manifest(raw_dir: Path = RAW_DIR) -> dict:
    if not raw_dir.is_dir():
        raise FileNotFoundError(f"Input directory not found: {raw_dir}")

    csv_files = sorted(raw_dir.glob("*.csv"))
    entries = []
    total_bytes = 0
    total_rows = 0

    for path in csv_files:
        raw_bytes = path.read_bytes()
        sha256 = hashlib.sha256(raw_bytes).hexdigest()
        size_bytes = len(raw_bytes)
        with path.open("r", newline="", encoding="utf-8") as fh:
            reader = csv.reader(fh)
            header = next(reader, None)
            row_count = sum(1 for _ in reader)
        total_bytes += size_bytes
        total_rows += row_count
        entries.append(
            {
                "filename": path.name,
                "sha256": sha256,
                "size_bytes": size_bytes,
                "header": header,
                "row_count": row_count,
            }
        )

    return {
        "source_dir": str(raw_dir.relative_to(REPO_ROOT)) if raw_dir.is_relative_to(REPO_ROOT) else str(raw_dir),
        "file_count": len(entries),
        "total_size_bytes": total_bytes,
        "total_rows": total_rows,
        "files": entries,
    }


def main() -> None:
    manifest = build_manifest()
    OUTPUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT_PATH.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote manifest ({manifest['file_count']} files, {manifest['total_rows']} rows) -> {OUTPUT_PATH}")


if __name__ == "__main__":
    main()
