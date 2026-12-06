"""
FraudLens - model evaluation on the held-out test set.

Run from anywhere:
    python ml/evaluate.py                      # uses data/processed/test.csv
    python ml/evaluate.py path/to/test.csv     # or a custom file

Prints a short summary (paste it into the README / Model Performance page)
and writes ml/metrics.json. Reads the CSV in chunks, so a large test file
is fine.
"""

import json
import sys
import warnings
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
from sklearn.metrics import (
    average_precision_score,
    confusion_matrix,
    f1_score,
    precision_score,
    recall_score,
    roc_auc_score,
)

from preprocessing import preprocess_dataframe

warnings.filterwarnings("ignore")

ML_DIR = Path(__file__).resolve().parent
ROOT = ML_DIR.parent
CHUNK = 200_000

csv_path = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "data" / "processed" / "test.csv"
if not csv_path.exists():
    sys.exit(f"Test file not found: {csv_path}")

model = joblib.load(ML_DIR / "model" / "fraud_model.pkl")
feature_columns = joblib.load(ML_DIR / "model" / "feature_columns.pkl")
threshold = float(joblib.load(ML_DIR / "model" / "threshold.pkl"))

y_true, y_prob = [], []
for chunk in pd.read_csv(csv_path, chunksize=CHUNK):
    X = preprocess_dataframe(chunk.drop(columns=["isFraud"]))
    X = X.reindex(columns=feature_columns, fill_value=0)
    y_prob.append(model.predict_proba(X)[:, 1])
    y_true.append(chunk["isFraud"].to_numpy())
    print(f"  scored {sum(len(a) for a in y_true):,} rows...", file=sys.stderr)

y_true = np.concatenate(y_true)
y_prob = np.concatenate(y_prob)
y_pred = (y_prob >= threshold).astype(int)

tn, fp, fn, tp = confusion_matrix(y_true, y_pred, labels=[0, 1]).ravel()

by_threshold = {}
for t in (0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8):
    p = (y_prob >= t).astype(int)
    by_threshold[str(t)] = {
        "precision": round(float(precision_score(y_true, p, zero_division=0)), 4),
        "recall": round(float(recall_score(y_true, p, zero_division=0)), 4),
        "flagged": int(p.sum()),
    }

importances = sorted(
    zip(feature_columns, model.feature_importances_), key=lambda kv: -kv[1]
)[:8]

metrics = {
    "test_rows": int(len(y_true)),
    "fraud_rows": int(y_true.sum()),
    "fraud_rate_pct": round(float(y_true.mean() * 100), 4),
    "threshold": threshold,
    "confusion_matrix": {"tn": int(tn), "fp": int(fp), "fn": int(fn), "tp": int(tp)},
    "precision": round(float(precision_score(y_true, y_pred, zero_division=0)), 4),
    "recall": round(float(recall_score(y_true, y_pred, zero_division=0)), 4),
    "f1": round(float(f1_score(y_true, y_pred, zero_division=0)), 4),
    "pr_auc": round(float(average_precision_score(y_true, y_prob)), 4),
    "roc_auc": round(float(roc_auc_score(y_true, y_prob)), 4),
    "by_threshold": by_threshold,
    "top_features": [{"feature": f, "importance": round(float(v), 4)} for f, v in importances],
}

(ML_DIR / "metrics.json").write_text(json.dumps(metrics, indent=2))
print(json.dumps(metrics, indent=2))
