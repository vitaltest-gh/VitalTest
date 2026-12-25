"""Unit tests for TRAI MySpeed cleaning rule and quantile math (synthetic CSVs)."""

from __future__ import annotations

import csv
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import pipeline  # noqa: E402


def write_synthetic_csv(path: Path, rows: list[tuple]) -> None:
    with path.open("w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(pipeline.EXPECTED_HEADER)
        w.writerows(rows)


class TestTraiPipeline(unittest.TestCase):
    def test_n29_kept_vs_n30_dropped_at_exact_minus72_and_50000(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            rows = []
            # Bin 1: Bihar JIO -72 dBm, n=29 (ALL DL 60,000) -> MUST BE KEPT (n < 30)
            for _ in range(29):
                rows.append(("JIO", "4G", "download", 60000, -72, "Bihar", 2, 2025))
            # Bin 2: Assam JIO -72 dBm, n=30 (ALL DL 50,000 exact) -> MUST BE DROPPED
            for _ in range(30):
                rows.append(("JIO", "4G", "download", 50000, -72, "Assam", 2, 2025))
            # Bin 3: Orissa JIO -73 dBm, n=30 (ALL DL 80,000) -> MUST BE KEPT (signal < -72)
            for _ in range(30):
                rows.append(("JIO", "4G", "download", 80000, -73, "Orissa", 2, 2025))
            # Bin 4: Rajasthan JIO -70 dBm, n=30 (ALL DL 49,999.9) -> MUST BE KEPT (median < 50,000)
            for _ in range(30):
                rows.append(("JIO", "4G", "download", 49999.9, -70, "Rajasthan", 2, 2025))
            # Bin 5: Assam JIO 'na' signal, n=35 (ALL DL 90,000) -> MUST BE KEPT ('na' never dropped)
            for _ in range(35):
                rows.append(("JIO", "4G", "download", 90000, "na", "Assam", 2, 2025))
            # Excluded rows: BSNL 2022 and Assam Vi 3G
            rows.append(("BSNL", "4G", "download", 1000, -80, "Bihar", 1, 2022))
            rows.append(("Vi India", "3G", "download", 1000, -80, "Assam", 2, 2025))

            write_synthetic_csv(tmp_path / "synthetic.csv", rows)
            summary = pipeline.run_pipeline(tmp_path)
            sc = summary["stage_counts"]

            self.assertEqual(sc["excluded_non_cohort_lsa_op_date"], 1)
            self.assertEqual(sc["excluded_non_4g"], 1)
            self.assertEqual(sc["cohort_rows_before_cleaning"], 29 + 30 + 30 + 30 + 35)
            self.assertEqual(sc["rows_removed_by_cleaning"], 30)
            self.assertEqual(sc["cleaned_rows_total"], 29 + 30 + 30 + 35)
            self.assertEqual(len(summary["dropped_bins"]), 1)
            self.assertEqual(summary["dropped_bins"][0]["lsa"], "Assam")
            self.assertEqual(summary["dropped_bins"][0]["signal_dbm"], -72)

    def test_bin_includes_ul_rows_for_n_and_drops_them_too(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            rows = []
            # 15 DL (50,000) + 15 UL (1,000) at -70 dBm => n_total=30, DL median=50,000 -> drop all 30
            for _ in range(15):
                rows.append(("JIO", "4G", "download", 50000, -70, "Bihar", 3, 2025))
                rows.append(("JIO", "4G", "upload", 1000, -70, "Bihar", 3, 2025))
            write_synthetic_csv(tmp_path / "mixed.csv", rows)
            summary = pipeline.run_pipeline(tmp_path)
            self.assertEqual(summary["stage_counts"]["rows_removed_by_cleaning"], 30)
            self.assertEqual(summary["stage_counts"]["cleaned_rows_total"], 0)

    def test_percentile_linear_type7(self) -> None:
        self.assertAlmostEqual(pipeline.percentile_linear([10, 20, 30, 40], 0.25), 17.5)
        self.assertAlmostEqual(pipeline.percentile_linear([10, 20, 30, 40], 0.50), 25.0)
        self.assertAlmostEqual(pipeline.percentile_linear([10, 20, 30, 40], 0.10), 13.0)
        self.assertIsNone(pipeline.percentile_linear([], 0.50))


if __name__ == "__main__":
    unittest.main()
