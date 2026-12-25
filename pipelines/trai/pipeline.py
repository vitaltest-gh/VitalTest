#!/usr/bin/env python3
"""Offline TRAI MySpeed cohort filtering, signal-bin cleaning, and percentile summary.

Uses only the Python 3 standard library. Quantiles use linear interpolation (type 7),
matching pandas.Series.quantile() and numpy.percentile() default behavior.
"""

from __future__ import annotations

import collections
import csv
import json
import math
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
RAW_DIR = REPO_ROOT / "data" / "raw" / "trai"
OUTPUT_PATH = Path(__file__).resolve().parent / "output" / "summary.json"

EXPECTED_HEADER = (
    "operator",
    "technology",
    "download",
    "speed_kbps",
    "signal_strength",
    "lsa",
    "month",
    "year",
)

# Cohort filter constants
ALLOWED_LSAS = frozenset(
    {
        "Andhra Pradesh",
        "Assam",
        "Bihar",
        "Karnataka",
        "Madhya Pradesh",
        "Orissa",
        "Rajasthan",
        "UP East",
    }
)
ALLOWED_OPERATORS = frozenset({"AIRTEL", "JIO", "Vi India"})
ALLOWED_YEAR_MONTHS = frozenset({(2025, 2), (2025, 3)})
ALLOWED_TECHNOLOGY = "4G"

# Signal-bin cleaning rule constants (per LSA x operator x integer dBm bin)
CLEAN_SIGNAL_MIN_DBM = -72
CLEAN_BIN_MIN_N = 30
CLEAN_BIN_DL_MEDIAN_MIN_KBPS = 50_000.0

# Weak-signal subset threshold (inclusive)
WEAK_SIGNAL_MAX_DBM = -100


def percentile_linear(values: list[float], q: float) -> float | None:
    """Type-7 linear interpolation quantile matching pandas.Series.quantile(q)."""
    if not values:
        return None
    s = sorted(values)
    n = len(s)
    if n == 1:
        return float(s[0])
    pos = q * (n - 1)
    lo = math.floor(pos)
    hi = math.ceil(pos)
    if lo == hi:
        return float(s[lo])
    frac = pos - lo
    return float(s[lo] + frac * (s[hi] - s[lo]))


def summarize_speeds(values: list[float]) -> dict[str, Any]:
    if not values:
        return {
            "n": 0,
            "p10": None,
            "p20": None,
            "p25": None,
            "p50": None,
            "mean": None,
        }
    return {
        "n": len(values),
        "p10": round(percentile_linear(values, 0.10), 2),
        "p20": round(percentile_linear(values, 0.20), 2),
        "p25": round(percentile_linear(values, 0.25), 2),
        "p50": round(percentile_linear(values, 0.50), 2),
        "mean": round(sum(values) / len(values), 2),
    }


def parse_signal_dbm(raw: str) -> int | None:
    text = raw.strip()
    if text.lower() == "na" or text == "":
        return None
    return int(text)


def load_rows(raw_dir: Path) -> list[dict[str, Any]]:
    csv_files = sorted(raw_dir.glob("*.csv"))
    if not csv_files:
        raise FileNotFoundError(f"No CSV files found in {raw_dir}")

    rows: list[dict[str, Any]] = []
    for path in csv_files:
        with path.open("r", newline="", encoding="utf-8") as fh:
            reader = csv.DictReader(fh)
            header = tuple(reader.fieldnames or [])
            if header != EXPECTED_HEADER:
                raise ValueError(
                    f"Unexpected header in {path.name}: {header} (expected {EXPECTED_HEADER})"
                )
            for row in reader:
                rows.append(
                    {
                        "file": path.name,
                        "operator": row["operator"].strip(),
                        "technology": row["technology"].strip(),
                        "direction": row["download"].strip().lower(),
                        "speed_kbps": float(row["speed_kbps"].strip()),
                        "signal_dbm": parse_signal_dbm(row["signal_strength"]),
                        "lsa": row["lsa"].strip(),
                        "month": int(row["month"].strip()),
                        "year": int(row["year"].strip()),
                    }
                )
    return rows


def filter_cohort(
    rows: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    cohort: list[dict[str, Any]] = []
    excluded_lsa_op_date = 0
    excluded_non_4g = 0

    for row in rows:
        in_lsa_op_date = (
            row["lsa"] in ALLOWED_LSAS
            and row["operator"] in ALLOWED_OPERATORS
            and (row["year"], row["month"]) in ALLOWED_YEAR_MONTHS
        )
        if not in_lsa_op_date:
            excluded_lsa_op_date += 1
            continue
        if row["technology"] != ALLOWED_TECHNOLOGY:
            excluded_non_4g += 1
            continue
        cohort.append(row)

    counts = {
        "total_raw_rows_all_files": len(rows),
        "excluded_non_cohort_lsa_op_date": excluded_lsa_op_date,
        "excluded_non_4g": excluded_non_4g,
        "cohort_rows_before_cleaning": len(cohort),
    }
    return cohort, counts


def apply_cleaning_rule(
    cohort_rows: list[dict[str, Any]],
    signal_min_dbm: int = CLEAN_SIGNAL_MIN_DBM,
    bin_min_n: int = CLEAN_BIN_MIN_N,
    bin_dl_median_min_kbps: float = CLEAN_BIN_DL_MEDIAN_MIN_KBPS,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Drop per-(LSA, operator, integer dBm) bins where:
      - signal_dbm is not None (rows with 'na' signal are ALWAYS kept)
      - signal_dbm >= signal_min_dbm (-72)
      - bin total row count n >= bin_min_n (30)
      - bin download median >= bin_dl_median_min_kbps (50,000 kbps)
    """
    bins: dict[tuple[str, str, int], list[dict[str, Any]]] = collections.defaultdict(list)
    for row in cohort_rows:
        sig = row["signal_dbm"]
        if sig is not None:
            bins[(row["lsa"], row["operator"], sig)].append(row)

    dropped_keys: set[tuple[str, str, int]] = set()
    dropped_bins_report: list[dict[str, Any]] = []

    for key, bin_rows in sorted(bins.items()):
        lsa, operator, sig = key
        if sig < signal_min_dbm:
            continue
        n_total = len(bin_rows)
        if n_total < bin_min_n:
            continue
        dl_speeds = [r["speed_kbps"] for r in bin_rows if r["direction"] == "download"]
        dl_med = percentile_linear(dl_speeds, 0.50)
        if dl_med is None or dl_med < bin_dl_median_min_kbps:
            continue
        dropped_keys.add(key)
        files = sorted({r["file"] for r in bin_rows})
        dropped_bins_report.append(
            {
                "lsa": lsa,
                "operator": operator,
                "signal_dbm": sig,
                "n_total": n_total,
                "n_dl": len(dl_speeds),
                "n_ul": n_total - len(dl_speeds),
                "dl_median_kbps": round(dl_med, 2),
                "files": files,
            }
        )

    cleaned: list[dict[str, Any]] = []
    for row in cohort_rows:
        sig = row["signal_dbm"]
        if sig is not None and (row["lsa"], row["operator"], sig) in dropped_keys:
            continue
        cleaned.append(row)

    return cleaned, dropped_bins_report


def equal_weight_by_circle(cleaned_rows: list[dict[str, Any]]) -> dict[str, Any]:
    by_lsa_dl: dict[str, list[float]] = collections.defaultdict(list)
    by_lsa_ul: dict[str, list[float]] = collections.defaultdict(list)
    for r in cleaned_rows:
        if r["direction"] == "download":
            by_lsa_dl[r["lsa"]].append(r["speed_kbps"])
        elif r["direction"] == "upload":
            by_lsa_ul[r["lsa"]].append(r["speed_kbps"])

    def avg_stats(bucket: dict[str, list[float]]) -> dict[str, Any]:
        lsas = sorted(bucket.keys())
        per_lsa = [summarize_speeds(bucket[lsa]) for lsa in lsas]
        keys = ("p10", "p20", "p25", "p50", "mean")
        out: dict[str, Any] = {"circle_count": len(lsas)}
        for k in keys:
            vals = [s[k] for s in per_lsa if s[k] is not None]
            out[k] = round(sum(vals) / len(vals), 2) if vals else None
        return out

    return {
        "download_kbps": avg_stats(by_lsa_dl),
        "upload_kbps": avg_stats(by_lsa_ul),
    }


def run_pipeline(raw_dir: Path = RAW_DIR) -> dict[str, Any]:
    all_rows = load_rows(raw_dir)
    cohort_rows, stage_counts = filter_cohort(all_rows)
    cleaned_rows, dropped_bins = apply_cleaning_rule(cohort_rows)

    rows_removed = len(cohort_rows) - len(cleaned_rows)
    files_with_drops = sorted({f for b in dropped_bins for f in b["files"]})

    raw_dl = [r["speed_kbps"] for r in cohort_rows if r["direction"] == "download"]
    raw_ul = [r["speed_kbps"] for r in cohort_rows if r["direction"] == "upload"]
    clean_dl = [r["speed_kbps"] for r in cleaned_rows if r["direction"] == "download"]
    clean_ul = [r["speed_kbps"] for r in cleaned_rows if r["direction"] == "upload"]
    weak_dl = [
        r["speed_kbps"]
        for r in cleaned_rows
        if r["direction"] == "download"
        and r["signal_dbm"] is not None
        and r["signal_dbm"] <= WEAK_SIGNAL_MAX_DBM
    ]
    weak_ul = [
        r["speed_kbps"]
        for r in cleaned_rows
        if r["direction"] == "upload"
        and r["signal_dbm"] is not None
        and r["signal_dbm"] <= WEAK_SIGNAL_MAX_DBM
    ]

    stage_counts.update(
        {
            "rows_removed_by_cleaning": rows_removed,
            "cleaned_rows_total": len(cleaned_rows),
            "cleaned_rows_dl": len(clean_dl),
            "cleaned_rows_ul": len(clean_ul),
            "dropped_bin_count": len(dropped_bins),
            "files_with_drops": files_with_drops,
        }
    )

    return {
        "rule": {
            "allowed_lsas": sorted(ALLOWED_LSAS),
            "allowed_operators": sorted(ALLOWED_OPERATORS),
            "allowed_year_months": [list(ym) for ym in sorted(ALLOWED_YEAR_MONTHS)],
            "allowed_technology": ALLOWED_TECHNOLOGY,
            "clean_signal_min_dbm": CLEAN_SIGNAL_MIN_DBM,
            "clean_bin_min_n": CLEAN_BIN_MIN_N,
            "clean_bin_dl_median_min_kbps": CLEAN_BIN_DL_MEDIAN_MIN_KBPS,
            "weak_signal_max_dbm": WEAK_SIGNAL_MAX_DBM,
            "quantile_method": "linear_type_7_matches_pandas_default",
        },
        "stage_counts": stage_counts,
        "cleaned_pooled": {
            "download_kbps": summarize_speeds(clean_dl),
            "upload_kbps": summarize_speeds(clean_ul),
        },
        "raw_pooled": {
            "download_kbps": summarize_speeds(raw_dl),
            "upload_kbps": summarize_speeds(raw_ul),
        },
        "weak_signal_cleaned": {
            "download_kbps": summarize_speeds(weak_dl),
            "upload_kbps": summarize_speeds(weak_ul),
        },
        "equal_weight_by_circle_cleaned": equal_weight_by_circle(cleaned_rows),
        "dropped_bins": dropped_bins,
    }


def main() -> None:
    summary = run_pipeline()
    OUTPUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT_PATH.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    sc = summary["stage_counts"]
    print("=== Stage-by-stage row counts ===")
    print(f"  total_raw_rows_all_files:        {sc['total_raw_rows_all_files']}")
    print(f"  excluded_non_cohort_lsa_op_date: {sc['excluded_non_cohort_lsa_op_date']}")
    print(f"  excluded_non_4g:                 {sc['excluded_non_4g']}")
    print(f"  cohort_rows_before_cleaning:     {sc['cohort_rows_before_cleaning']}")
    print(f"  rows_removed_by_cleaning:        {sc['rows_removed_by_cleaning']}")
    print(f"  cleaned_rows_total:              {sc['cleaned_rows_total']}")
    print(f"  cleaned_rows_dl:                 {sc['cleaned_rows_dl']}")
    print(f"  cleaned_rows_ul:                 {sc['cleaned_rows_ul']}")
    print(f"  dropped_bin_count:               {sc['dropped_bin_count']}")
    print(f"  files_with_drops ({len(sc['files_with_drops'])}): {sc['files_with_drops']}")
    print(f"Wrote summary -> {OUTPUT_PATH}")


if __name__ == "__main__":
    main()
