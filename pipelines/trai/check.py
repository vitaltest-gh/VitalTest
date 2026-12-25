#!/usr/bin/env python3
"""Compare pipelines/trai/output/summary.json against expected audit values."""

from __future__ import annotations

import json
import sys
from pathlib import Path

SUMMARY_PATH = Path(__file__).resolve().parent / "output" / "summary.json"
PERCENTILE_TOLERANCE_RATIO = 0.005  # 0.5%

EXPECTED_COUNTS = [
    ("cohort_rows_before_cleaning", ("stage_counts", "cohort_rows_before_cleaning"), 64210),
    ("excluded_non_cohort_lsa_op_date", ("stage_counts", "excluded_non_cohort_lsa_op_date"), 16),
    ("excluded_non_4g", ("stage_counts", "excluded_non_4g"), 5),
    ("rows_removed_by_cleaning", ("stage_counts", "rows_removed_by_cleaning"), 16741),
    ("cleaned_rows_dl", ("stage_counts", "cleaned_rows_dl"), 23651),
    ("cleaned_rows_ul", ("stage_counts", "cleaned_rows_ul"), 23818),
    ("files_with_drops_count", None, 4),
]

EXPECTED_METRICS = [
    ("cleaned_dl_p10", ("cleaned_pooled", "download_kbps", "p10"), 1850),
    ("cleaned_dl_p20", ("cleaned_pooled", "download_kbps", "p20"), 4087),
    ("cleaned_dl_p25", ("cleaned_pooled", "download_kbps", "p25"), 5387),
    ("cleaned_dl_p50", ("cleaned_pooled", "download_kbps", "p50"), 12790),
    ("cleaned_dl_mean", ("cleaned_pooled", "download_kbps", "mean"), 18896),
    ("cleaned_ul_p10", ("cleaned_pooled", "upload_kbps", "p10"), 323),
    ("cleaned_ul_p20", ("cleaned_pooled", "upload_kbps", "p20"), 802),
    ("cleaned_ul_p25", ("cleaned_pooled", "upload_kbps", "p25"), 1107),
    ("cleaned_ul_p50", ("cleaned_pooled", "upload_kbps", "p50"), 3671),
    ("cleaned_ul_mean", ("cleaned_pooled", "upload_kbps", "mean"), 7157),
    ("raw_dl_p10", ("raw_pooled", "download_kbps", "p10"), 2532),
    ("raw_dl_p50", ("raw_pooled", "download_kbps", "p50"), 20042),
    ("weak_dl_p10", ("weak_signal_cleaned", "download_kbps", "p10"), 1454),
    ("weak_dl_p20", ("weak_signal_cleaned", "download_kbps", "p20"), 3020),
    ("weak_dl_p50", ("weak_signal_cleaned", "download_kbps", "p50"), 9375),
]


def get_path(obj: dict, path: tuple[str, ...]):
    cur = obj
    for key in path:
        cur = cur[key]
    return cur


def main() -> int:
    summary = json.loads(SUMMARY_PATH.read_text(encoding="utf-8"))
    mismatches = 0

    print(f"{'metric':<32} | {'status':<8} | {'actual':>10} | {'expected':>10} | {'delta':>10}")
    print("-" * 82)

    for label, path, expected in EXPECTED_COUNTS:
        if label == "files_with_drops_count":
            actual = len(summary["stage_counts"]["files_with_drops"])
        else:
            actual = get_path(summary, path)
        ok = actual == expected
        if not ok:
            mismatches += 1
        print(
            f"{label:<32} | {'MATCH' if ok else 'MISMATCH':<8} | {actual:>10} | {expected:>10} | {actual - expected:>+10}"
        )

    for label, path, expected in EXPECTED_METRICS:
        actual = get_path(summary, path)
        diff_ratio = abs(actual - expected) / expected if expected else abs(actual)
        ok = diff_ratio <= PERCENTILE_TOLERANCE_RATIO
        if not ok:
            mismatches += 1
        pct_str = f"{((actual - expected) / expected) * 100:+.2f}%"
        print(
            f"{label:<32} | {'MATCH' if ok else 'MISMATCH':<8} | {actual:>10.2f} | {expected:>10.2f} | {pct_str:>10}"
        )

    print("-" * 82)
    print(f"Summary: {len(EXPECTED_COUNTS) + len(EXPECTED_METRICS) - mismatches} MATCH, {mismatches} MISMATCH")
    return 1 if mismatches > 0 else 0


if __name__ == "__main__":
    sys.exit(main())
