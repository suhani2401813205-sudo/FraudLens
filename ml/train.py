"""
FraudLens - model training (script version of ml/notebooks/preprocessing.ipynb).

Same steps as the notebook:
  1. load PaySim, apply preprocessing.preprocess_dataframe (feature engineering)
  2. stratified 80/20 split (random_state=42)
  3. RandomForestClassifier(n_estimators=100, class_weight="balanced", random_state=42)
  4. report precision / recall / F1 / PR-AUC at the 0.5 threshold

Usage (from anywhere):
    python ml/train.py                       # train + report only, saves NOTHING
    python ml/train.py --save                # also overwrite ml/model/*.pkl
    python ml/train.py --ablation            # also retrain WITHOUT the 4 engineered
                                             #   features and write ml/ablation.json
    python ml/train.py --sample 1000000      # random subset (stratified) for a quick run
    python ml/train.py --data path/to/paysim.csv

Training on the full dataset (6.3M rows) takes several minutes; --ablation
trains a second model, so it takes about twice as long.
"""

import argparse
import json
import warnings
from pathlib import Path

import joblib
import pandas as pd
from sklearn.ensemble import RandomForestClassifier
from sklearn.metrics import (
    average_precision_score,
    confusion_matrix,
    f1_score,
    precision_score,
    recall_score,
)
from sklearn.model_selection import train_test_split

from preprocessing import ENGINEERED_FEATURES, preprocess_dataframe

warnings.filterwarnings("ignore")

ML_DIR = Path(__file__).resolve().parent
ROOT = ML_DIR.parent
MODEL_DIR = ML_DIR / "model"
THRESHOLD = 0.50
RANDOM_STATE = 42


def new_model():
    return RandomForestClassifier(
        n_estimators=100,
        class_weight="balanced",
        random_state=RANDOM_STATE,
        n_jobs=-1,
    )


def evaluate(model, X_test, y_test):
    prob = model.predict_proba(X_test)[:, 1]
    pred = (prob >= THRESHOLD).astype(int)
    tn, fp, fn, tp = confusion_matrix(y_test, pred, labels=[0, 1]).ravel()
    return {
        "precision": round(float(precision_score(y_test, pred, zero_division=0)), 4),
        "recall": round(float(recall_score(y_test, pred, zero_division=0)), 4),
        "f1": round(float(f1_score(y_test, pred, zero_division=0)), 4),
        "pr_auc": round(float(average_precision_score(y_test, prob)), 4),
        "confusion_matrix": {"tn": int(tn), "fp": int(fp), "fn": int(fn), "tp": int(tp)},
    }


def show(title, m):
    cm = m["confusion_matrix"]
    print(
        f"{title:<38} precision {m['precision']:.4f} | recall {m['recall']:.4f} | "
        f"F1 {m['f1']:.4f} | PR-AUC {m['pr_auc']:.4f} | TP {cm['tp']} FN {cm['fn']} FP {cm['fp']}"
    )


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data", default=str(ROOT / "data" / "raw" / "paysim.csv"))
    ap.add_argument("--save", action="store_true", help="overwrite ml/model/*.pkl with the new model")
    ap.add_argument("--ablation", action="store_true", help="also train without the engineered features")
    ap.add_argument("--sample", type=int, default=None, help="use a stratified random subset of N rows")
    args = ap.parse_args()

    data_path = Path(args.data)
    if not data_path.exists():
        raise SystemExit(f"Dataset not found: {data_path}\nDownload paysim.csv from Kaggle (see README).")

    print(f"Loading {data_path} ...")
    df = pd.read_csv(data_path)
    if args.sample and args.sample < len(df):
        df = df.groupby("isFraud", group_keys=False).sample(
            frac=args.sample / len(df), random_state=RANDOM_STATE
        )
    print(f"Rows: {len(df):,} | fraud: {int(df['isFraud'].sum()):,} ({df['isFraud'].mean() * 100:.4f}%)")

    processed = preprocess_dataframe(df)
    X = processed.drop(columns=["isFraud"])
    y = processed["isFraud"]

    X_train, X_test, y_train, y_test = train_test_split(
        X, y, test_size=0.2, random_state=RANDOM_STATE, stratify=y
    )
    print(f"Train: {len(X_train):,} | test: {len(X_test):,}\n")

    print("Training full model ...")
    model = new_model().fit(X_train, y_train)
    full = evaluate(model, X_test, y_test)
    show("Full model (all features)", full)

    results = {"threshold": THRESHOLD, "rows": int(len(df)), "full": full}

    if args.ablation:
        print("\nTraining model without engineered features ...")
        drop = [c for c in ENGINEERED_FEATURES if c in X_train.columns]
        model_raw = new_model().fit(X_train.drop(columns=drop), y_train)
        raw = evaluate(model_raw, X_test.drop(columns=drop), y_test)
        show("Without engineered features", raw)
        results["without_engineered_features"] = raw
        results["dropped_features"] = drop
        (ML_DIR / "ablation.json").write_text(json.dumps(results, indent=2))
        print(f"\nSaved {ML_DIR / 'ablation.json'}")

    if args.save:
        MODEL_DIR.mkdir(parents=True, exist_ok=True)
        joblib.dump(model, MODEL_DIR / "fraud_model.pkl")
        joblib.dump(list(X_train.columns), MODEL_DIR / "feature_columns.pkl")
        joblib.dump(THRESHOLD, MODEL_DIR / "threshold.pkl")
        print(f"Saved model files to {MODEL_DIR}")
    else:
        print("\nNothing saved (use --save to overwrite ml/model/*.pkl).")


if __name__ == "__main__":
    main()