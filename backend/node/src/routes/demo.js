// src/routes/demo.js
// -----------------------------------------------------------------------
// One simulated transaction stream with two modes:
//
//   "normal" - ordinary traffic only (what real data looks like: fraud is
//              ~0.13% of PaySim, so a faithful stream shows almost no alerts)
//   "fraud"  - same traffic PLUS injected fraud patterns, so a visitor can
//              see detection, SHAP explanations and rings without waiting.
//              Starts with the curated scenario (data/demo-transactions.json),
//              then a mule pattern every ~8-12 transactions.
//
// Endpoints:
//   POST /api/demo/start   start the stream in normal mode (idempotent;
//                          the dashboard calls this on page load)
//   POST /api/demo/inject  switch to fraud-injection mode (starts the stream if needed)
//   POST /api/demo/normal  switch back to normal traffic
//   POST /api/demo/stop    stop the stream completely
//   GET  /api/demo/status  { running, mode }
//
// Every transaction goes through the SAME real path as /api/predict
// (mlService.getPrediction + io.emit), so the model genuinely scores each
// one - only the inputs are generated.
//
// Saves the free-tier servers: the stream ends when no dashboard is
// connected, and fraud mode reverts to normal after 10 minutes.

const express = require("express");
const fs = require("fs");
const path = require("path");
const router = express.Router();
const { getPrediction } = require("../services/mlService");
const { makeNormal, buildMulePattern, randInt } = require("../services/demoGenerator");
const settingsRoutes = require("./settings");

const DEMO_DATA_PATH = path.join(__dirname, "..", "..", "data", "demo-transactions.json");
const curated = JSON.parse(fs.readFileSync(DEMO_DATA_PATH, "utf-8")).sort((a, b) => a.step - b.step);

const NORMAL_DELAY = [2000, 4000];     // ms between transactions in normal mode
const FRAUD_DELAY = [1500, 3500];      // ms between transactions in fraud mode
const PATTERN_EVERY = [8, 12];         // ordinary txns between injected fraud patterns
const FRAUD_MODE_MAX_MS = 10 * 60 * 1000;

// Unique per server start, so account names never collide with rows a
// browser stored from an earlier run (the dashboard de-duplicates on
// step + accounts + amount).
const BOOT = randInt(1000, 9999);

let state = { running: false, mode: "normal" };
let stopRequested = false;
let fraudSince = 0;
let injectCount = 0;
let patternCount = 0;
let stepCursor = 0;
let queue = []; // upcoming injected slots: function(step) -> txn, or null = ordinary txn
let untilPattern = randInt(...PATTERN_EVERY);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function publicState() {
  return { running: state.running, mode: state.mode };
}

function setMode(io, mode) {
  state.mode = mode;
  if (mode === "fraud") {
    injectCount += 1;
    fraudSince = Date.now();
    untilPattern = randInt(...PATTERN_EVERY);
    // Curated scenario first: three named mule rings, in order.
    const tag = `${BOOT}_${injectCount}`;
    queue = curated.map((t) => (step) => ({
      ...t,
      step,
      nameOrig: t.nameOrig.startsWith("C_") ? `${t.nameOrig}_${tag}` : t.nameOrig,
      nameDest: t.nameDest.startsWith("C_") ? `${t.nameDest}_${tag}` : t.nameDest,
    }));
  } else {
    queue = [];
  }
  io.emit("demoStatus", publicState());
}

async function streamLoop(io) {
  state.running = true;
  stopRequested = false;
  io.emit("demoStatus", publicState());
  let success = 0, failed = 0, lastError = null, stoppedBy = "finished";

  try {
    while (true) {
      if (stopRequested) { stoppedBy = "user"; break; }
      if (io.engine.clientsCount === 0) { stoppedBy = "no-viewers"; break; }
      if (state.mode === "fraud" && Date.now() - fraudSince > FRAUD_MODE_MAX_MS) {
        setMode(io, "normal"); // auto-revert, keep the stream alive
      }

      const [lo, hi] = state.mode === "fraud" ? FRAUD_DELAY : NORMAL_DELAY;
      await sleep(randInt(lo, hi));
      if (stopRequested) { stoppedBy = "user"; break; }

      stepCursor += randInt(1, 3);
      let transaction;
      if (state.mode === "fraud") {
        if (queue.length === 0 && --untilPattern <= 0) {
          patternCount += 1;
          queue.push(...buildMulePattern(`R${BOOT}_${patternCount}`));
          untilPattern = randInt(...PATTERN_EVERY);
        }
        const slot = queue.length > 0 ? queue.shift() : null;
        transaction = slot ? slot(stepCursor) : makeNormal(stepCursor);
      } else {
        transaction = makeNormal(stepCursor);
      }

      if (!settingsRoutes.getSettings().modelEnabled) continue; // detection toggled off in Alerts & Rules
      try {
        const result = await getPrediction(transaction);
        io.emit("transaction", { ...transaction, ...result });
        success += 1;
      } catch (err) {
        failed += 1;
        lastError = err.message;
        console.error("Demo stream: prediction failed for one transaction:", err.message);
        // Keep going - e.g. a cold-starting ML service shouldn't end the stream.
      }
    }
  } finally {
    state = { running: false, mode: "normal", lastRun: { total: success + failed, success, failed, lastError, stoppedBy } };
    queue = [];
    io.emit("demoStatus", { ...publicState(), lastRun: state.lastRun });
  }
}

function ensureRunning(io) {
  if (state.running) {
    stopRequested = false; // cancels a stop that hasn't been noticed yet
    return;
  }
  streamLoop(io).catch((err) => console.error("Demo stream crashed:", err));
}

router.post("/demo/start", (req, res) => {
  const io = req.app.get("io");
  ensureRunning(io);
  res.status(state.running ? 200 : 202).json(publicState());
});

router.post("/demo/inject", (req, res) => {
  const io = req.app.get("io");
  ensureRunning(io);
  if (state.mode !== "fraud") setMode(io, "fraud");
  res.json(publicState());
});

router.post("/demo/normal", (req, res) => {
  const io = req.app.get("io");
  if (state.running && state.mode !== "normal") setMode(io, "normal");
  res.json(publicState());
});

router.post("/demo/stop", (req, res) => {
  if (!state.running) return res.json({ message: "No demo is running" });
  stopRequested = true; // the loop notices within a few seconds
  res.json({ message: "Stopping" });
});

router.get("/demo/status", (req, res) => {
  res.json(publicState());
});

module.exports = router;
