# TRAI MySpeed Reproducible Pipeline (Offline)

Offline audit pipeline reproducing cohort filtering, signal-bin cleaning, and pooled/circle-weighted percentiles from the raw TRAI MySpeed CSVs placed in `data/raw/trai/` (gitignored).

This directory is **not** imported by any package in the VitalTest product runtime.

## Environment

The scripts use only the Python 3 standard library (`csv`, `hashlib`, `json`, `statistics`, `unittest`) so they run directly without modifying system packages (`ensurepip` / `python3.14-venv` is not installed on this VM). Quantiles use linear interpolation (type 7), matching `pandas.Series.quantile` default behavior.

Exact pinned versions for optional virtualenv / cross-check use are in [`requirements.txt`](./requirements.txt) (`pandas==3.1.2`, `pytest==9.2.0`).

## Expected input schema

CSV files in `data/raw/trai/*.csv` with header:
`operator,technology,download,speed_kbps,signal_strength,lsa,month,year`

## How to run

From the repository root:

```bash
# 1. Generate SHA-256 / size / row-count manifest for all input CSVs
python3 pipelines/trai/manifest.py

# 2. Run cohort filter + cleaning rule + percentile summary
python3 pipelines/trai/pipeline.py

# 3. Compare output/summary.json against expected audit figures
python3 pipelines/trai/check.py

# 4. Run synthetic unit tests for the cleaning rule
python3 -m unittest discover -s pipelines/trai -p 'test_*.py' -v
```

Outputs are written to `pipelines/trai/output/`:
- `input-manifest.json`
- `summary.json`
