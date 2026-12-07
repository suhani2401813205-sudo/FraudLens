# FraudLens

**Real-time, explainable fraud detection for a fictional bank (NovaBank).**
A RandomForest model scores every transaction, SHAP explains each flag, linked high-risk accounts are grouped into fraud rings, and an analyst dashboard updates live.

**Live demo:** https://fraudlens-frontend-e1s4.onrender.com
*(Hosted on Render's free tier. The first visit can take 30-60 seconds while the servers wake up.)*

![Live Monitor in demo mode](docs/screenshots/monitor-demo.png)

---

## Contents

- [What it does](#what-it-does)
- [Try the demo](#try-the-demo)
- [Screenshots](#screenshots)
- [Model results](#model-results)
- [Architecture](#architecture)
- [Tech stack](#tech-stack)
- [Project structure](#project-structure)
- [Run it locally](#run-it-locally)
- [API reference](#api-reference)
- [Deployment](#deployment)
- [Design decisions and limitations](#design-decisions-and-limitations)
- [Roadmap](#roadmap)

---

## What it does

| Capability | How it works |
|---|---|
| **Fraud detection** | A RandomForest classifier scores every transaction from balance, amount and type features, including four engineered balance-consistency features. |
| **Explainability** | Each flag comes with real SHAP values (`shap.TreeExplainer`) showing which features pushed the score toward fraud or normal. This is not a heuristic. |
| **Fraud rings** | Flagged transactions that share an account are grouped with a connected-components algorithm, so a mule account receiving money from several victims shows up as one ring. |
| **Live dashboard** | Predictions stream to every open page over Socket.io: KPIs, charts and a risk-scored feed update as transactions arrive. |
| **Analyst workflow** | Hold, Send for review, or Mark as false positive on any transaction. Actions are stored in SQLite and broadcast to all open pages. |
| **Editable rules** | Medium and High risk thresholds and a detection on/off switch take effect across every page immediately. |
| **Model transparency** | A Model Performance page shows precision, recall, PR-AUC, the confusion matrix, a threshold sweep and an ablation study. |

## Try the demo

Real fraud is extremely rare (about 0.13% of transactions in this dataset), so a faithful live feed would show almost no alerts. The demo handles this in two modes:

1. **Normal traffic (default).** The page opens with a simulated stream of ordinary transactions, almost all Low risk.
2. **Inject fraud demo.** Click the button on the Live Monitor to add realistic mule-account fraud patterns (victims, then a mule account, then a cash-out). Watch High and Medium alerts appear, open one for its SHAP explanation, then check **Network View** for the rings.

Every transaction in both modes is scored by the real model. Only the *inputs* are simulated. Demo mode switches itself off after 10 minutes.

## Screenshots

| Live Monitor | Transaction detail (SHAP) |
|---|---|
| ![Live Monitor](docs/screenshots/monitor-demo.png) | ![Transaction detail](docs/screenshots/transaction-detail.png) |

| Network View (fraud rings) | Model Performance |
|---|---|
| ![Network View](docs/screenshots/network-view.png) | ![Model Performance](docs/screenshots/model-performance.png) |

## Model results

Trained and evaluated on [PaySim](https://www.kaggle.com/datasets/ealaxi/paysim1) (6,362,620 transactions, 8,213 fraudulent, 0.129%). Stratified 80/20 split with `random_state=42`. All numbers below are on the **held-out 20%** (1,272,524 transactions, 1,643 fraud), at a 0.5 threshold.

| Metric | Value |
|---|---|
| Precision | 100.00% (0 false positives) |
| Recall | 99.76% (1,639 of 1,643 fraud caught) |
| F1 | 0.9988 |
| PR-AUC | 0.9976 |

**Confusion matrix**

| | Predicted normal | Predicted fraud |
|---|---|---|
| **Actually normal** | 1,270,881 | 0 |
| **Actually fraud** | 4 | 1,639 |

**Ablation: what the engineered features add** (same model, same split, same threshold)

| Model | Precision | Recall | F1 | Fraud missed | False alarms |
|---|---|---|---|---|---|
| All features (deployed) | 100.00% | 99.76% | 0.9988 | 4 | 0 |
| Without the 4 engineered features | 98.16% | 77.78% | 0.8679 | 365 | 24 |

### How to read these numbers

- **The scores are near-perfect partly because of the dataset.** PaySim is synthetic and its fraud transactions drain the sender's account, so balance-based features are extremely informative. The top features are `orig_balance_error` (35.5%) and `balance_change_orig` (22.7%). Expect much lower scores on real bank data.
- **Accuracy is meaningless here.** A model that flags nothing is already 99.87% accurate. Use precision, recall and PR-AUC.
- **The threshold sweep is flat from 0.2 to 0.7**, which means the model is very confident on almost every case. That also reflects how separable PaySim is.
- **The split is random, not time-based.** A time-based split is a harder and more realistic test (see the roadmap).

Reproduce everything:

```bash
python ml/evaluate.py             # metrics on the held-out set, writes ml/metrics.json
python ml/train.py --ablation     # retrain and rerun the ablation (saves nothing by default)
```

## Architecture

```
 PaySim CSV ──► ml/preprocessing.py ──► ml/train.py ──► ml/model/*.pkl
                  (feature engineering)                  (model, features, threshold)
                                                              │
                                                              ▼
                              backend/ml_service  (Flask)  POST /predict
                              RandomForest + SHAP TreeExplainer
                                                              ▲
                                                              │ HTTP
                              backend/node  (Express + Socket.io + SQLite)
                              /api/predict  /api/actions  /api/settings  /api/demo/*
                                                              │
                                                              │ Socket.io
                                                              ▼
                              frontend  (static HTML/CSS/JS, Chart.js)
                              Live Monitor · Transaction Detail · Network View
                              Alerts & Rules · Model Performance
```

The Node backend also owns the simulated transaction stream. It generates transactions, sends each one through the same `/predict` path as a real request, and broadcasts the scored result.

## Tech stack

| Layer | Technology |
|---|---|
| Data and features | pandas, NumPy |
| Model | scikit-learn `RandomForestClassifier` (100 trees, balanced class weights) |
| Explainability | SHAP `TreeExplainer` |
| ML service | Flask, flask-cors, gunicorn |
| Backend | Node.js, Express, Socket.io, better-sqlite3 |
| Frontend | Vanilla HTML/CSS/JS, Chart.js, no framework and no build step |
| Hosting | Render (three services) |

## Project structure

```
FraudLens/
├── ml/
│   ├── preprocessing.py      shared feature engineering (train and serve use the same code)
│   ├── train.py              training script (mirrors the notebook), optional ablation
│   ├── evaluate.py           held-out metrics -> ml/metrics.json
│   ├── predict.py            inference + SHAP explanation
│   ├── replay.py             optional: replay the test set into the backend from a terminal
│   ├── notebooks/            EDA, feature engineering, training
│   └── model/                trained artifacts (committed so Render can deploy them)
├── backend/
│   ├── ml_service/           Flask API around predict.py
│   └── node/                 Express API, Socket.io, SQLite, demo stream
│       └── src/{index.js, db.js, routes/, services/}
├── frontend/
│   └── public/               the five pages, shared CSS and the Socket.io data layer
├── docs/screenshots/
└── package.json              run the whole stack with one command
```

## Run it locally

**Prerequisites:** Python 3.11+, Node.js 18+.

```bash
# 1. Install
npm install
pip install -r backend/ml_service/requirements.txt
(cd backend/node && npm install)
(cd frontend && npm install)

# 2. Start Flask + Node + the frontend together
npm start
```

Open **http://localhost:3000**. The simulated stream starts by itself, and the "Inject fraud demo" button adds fraud patterns.

The trained model is committed, so you only need the dataset to retrain or re-evaluate. Download `paysim.csv` from [Kaggle](https://www.kaggle.com/datasets/ealaxi/paysim1) and place it at `data/raw/paysim.csv`.

**Optional: replay the held-out test set from a terminal** (needs `data/processed/test.csv`, produced by the notebook):

```bash
cd ml
python replay.py --demo --force-rings --speed 0.3
```

## API reference

**ML service (Flask)**

| Method | Path | Description |
|---|---|---|
| GET | `/health` | Service and model loaded check |
| POST | `/predict` | Score one transaction. Returns `prediction`, `fraud_probability`, `risk_score` and a `shap_explanation` list |

**Backend (Node)**

| Method | Path | Description |
|---|---|---|
| POST | `/api/predict` | Score a transaction and broadcast it to every dashboard |
| GET / POST | `/api/actions` | List or record analyst actions (SQLite) |
| GET / POST | `/api/settings` | Read or change the detection on/off switch |
| POST | `/api/demo/start` | Start the simulated stream in normal mode (idempotent) |
| POST | `/api/demo/inject` | Switch to fraud-injection mode |
| POST | `/api/demo/normal` | Switch back to normal traffic |
| POST | `/api/demo/stop` | Stop the stream |
| GET | `/api/demo/status` | `{ running, mode }` |

Transaction fields: `step, type, amount, nameOrig, oldbalanceOrg, newbalanceOrig, nameDest, oldbalanceDest, newbalanceDest`.

## Deployment

Three Render services, all on the free tier. Push the repository to GitHub first.

| Service | Type | Root directory | Build | Start | Environment |
|---|---|---|---|---|---|
| ML service | Web Service | `backend/ml_service` | `pip install -r requirements.txt` | `gunicorn app:app` | none |
| Backend | Web Service | `backend/node` | `npm install` | `npm start` | `ML_SERVICE_URL` = the ML service URL |
| Frontend | Static Site | `frontend/public` | none | none | none |

Before deploying the frontend, set `window.FRAUDLENS_NODE_URL` in `frontend/public/js/config.js` to the backend URL. To update the deployed model, retrain with `python ml/train.py --save`, commit the new `.pkl` files and push.

Free services sleep when idle. A free uptime monitor pinging the two `/health` endpoints every 5 minutes avoids most cold starts.

## Design decisions and limitations

- **Simulated stream, real scoring.** No bank feed is publicly available, so transactions are generated. Every one is scored by the trained model. Demo mode deliberately injects fraud, so its flagged percentage is **not** the real fraud rate.
- **Fraud rings are a heuristic.** Accounts that share a flagged transaction are grouped by connected components, and a ring needs at least two flagged transactions. This is not a graph neural network.
- **PaySim is synthetic.** Results on it do not predict performance on real transactions (see [Model results](#model-results)).
- **No authentication.** Actions are attributed to a fixed analyst name. A real system would use the signed-in analyst.
- **SQLite and in-memory settings.** Fine for a demo. On Render's free tier the disk is ephemeral, so stored actions reset on every redeploy. A production deployment would use PostgreSQL and persist settings.
- **Open API.** CORS is open and there is no rate limiting. Tighten both before exposing this beyond a demo.

## Roadmap

- Time-based train/test split and a logistic-regression baseline
- Graph-based ring detection (PyTorch Geometric)
- Authentication so actions are attributed to the real analyst
- Autoencoder anomaly detection as a second model alongside the classifier
- PostgreSQL for actions and settings
- Automated tests for preprocessing and the API

---

*Built as an ML and software engineering portfolio project using the [PaySim](https://www.kaggle.com/datasets/ealaxi/paysim1) synthetic mobile-money dataset.*