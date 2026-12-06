// src/routes/demo.js
// -----------------------------------------------------------------------
// POST /api/demo/start  - starts an endless demo stream
// POST /api/demo/stop   - stops it
// GET  /api/demo/status - current state
//
// Phase 1: replays the small curated scenario (data/demo-transactions.json)
// Phase 2: keeps going forever with generated traffic: ordinary
//          transactions plus an injected mule-fraud pattern every ~8-12
//          transactions (see services/demoGenerator.js).
//
// Every transaction goes through the SAME real path as a normal
// /api/predict call (mlService.getPrediction + io.emit), so the model
// genuinely scores each one - only the inputs are generated.
//
// The loop stops by itself when: the user clicks Stop, 10 minutes pass,
// or no dashboard is connected any more (saves the free-tier servers).

const express = require("express");
const fs = require("fs");
const path = require("path");
const router = express.Router();
const { getPrediction } = require("../services/mlService");
const { makeNormal, buildMulePattern, randInt } = require("../services/demoGenerator");
const settingsRoutes = require("./settings");

const DEMO_DATA_PATH = path.join(__dirname, "..", "..", "data", "demo-transactions.json");
const curated = JSON.parse(fs.readFileSync(DEMO_DATA_PATH, "utf-8")).sort((a, b) => a.step - b.step);

const SECONDS_PER_STEP = 1.0;      // pacing of the curated scenario
const MAX_CURATED_GAP_MS = 4000;   // never wait longer than this between curated rows
const LOOP_DELAY_MIN_MS = 1500;    // generated phase: one transaction every 1.5-3.5 s
const LOOP_DELAY_MAX_MS = 3500;
const PATTERN_EVERY_MIN = 8;       // ordinary transactions between injected fraud patterns
const PATTERN_EVERY_MAX = 12;
const MAX_RUN_MS = 10 * 60 * 1000; // auto-pause after 10 minutes

let demoState = { running: false, startedAt: null };
let stopRequested = false;
let runNumber = 0;     // makes account names unique per run
let patternCount = 0;
let stepCursor = 0;    // keeps "step" increasing across runs, so the dashboard's
                       // de-duplication (same step/accounts/amount) never drops a re-run

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runDemo(io) {
  runNumber += 1;
  const run = runNumber;
  const startedMs = Date.now();
  stopRequested = false;
  let stoppedBy = "finished";
  let success = 0, failed = 0, lastError = null;

  demoState = { running: true, startedAt: new Date(startedMs).toISOString(), runNumber: run };
  io.emit("demoStatus", demoState);

  // Returns true when the loop should end, and remembers why.
  function shouldStop() {
    if (stopRequested) { stoppedBy = "user"; return true; }
    if (Date.now() - startedMs > MAX_RUN_MS) { stoppedBy = "timeout"; return true; }
    if (io.engine.clientsCount === 0) { stoppedBy = "no-viewers"; return true; }
    return false;
  }

  async function score(transaction) {
    if (!settingsRoutes.getSettings().modelEnabled) return; // detection toggled off in Alerts & Rules
    try {
      const result = await getPrediction(transaction);
      io.emit("transaction", { ...transaction, ...result });
      success += 1;
    } catch (err) {
      failed += 1;
      lastError = err.message;
      console.error("Demo run: prediction failed for one transaction:", err.message);
      // Keep going - one failed call (e.g. a cold-starting ML service)
      // shouldn't kill the whole demo.
    }
  }

  try {
    // ---- Phase 1: curated scenario, shifted past earlier runs ----
    const stepBase = stepCursor;
    let lastOrigStep = null;
    for (const t of curated) {
      if (shouldStop()) break;
      if (lastOrigStep !== null) {
        const gap = Math.max(t.step - lastOrigStep, 0) * SECONDS_PER_STEP * 1000;
        await sleep(Math.min(gap, MAX_CURATED_GAP_MS));
        if (shouldStop()) break;
      }
      lastOrigStep = t.step;
      const tx = { ...t, step: t.step + stepBase };
      if (run > 1) { // keep scenario accounts unique per run
        if (tx.nameOrig.startsWith("C_")) tx.nameOrig += `_r${run}`;
        if (tx.nameDest.startsWith("C_")) tx.nameDest += `_r${run}`;
      }
      stepCursor = Math.max(stepCursor, tx.step);
      await score(tx);
    }

    // ---- Phase 2: endless generated stream ----
    const queue = []; // upcoming slots of an injected fraud pattern (null = ordinary txn)
    let untilPattern = randInt(PATTERN_EVERY_MIN, PATTERN_EVERY_MAX);
    while (!shouldStop()) {
      await sleep(randInt(LOOP_DELAY_MIN_MS, LOOP_DELAY_MAX_MS));
      if (shouldStop()) break;

      stepCursor += randInt(1, 3);
      if (queue.length === 0 && --untilPattern <= 0) {
        patternCount += 1;
        queue.push(...buildMulePattern(`R${run}_${patternCount}`));
        untilPattern = randInt(PATTERN_EVERY_MIN, PATTERN_EVERY_MAX);
      }
      const slot = queue.length > 0 ? queue.shift() : null;
      await score(slot ? slot(stepCursor) : makeNormal(stepCursor));
    }
  } finally {
    demoState = {
      running: false,
      startedAt: null,
      lastRun: { total: success + failed, success, failed, lastError, stoppedBy },
    };
    io.emit("demoStatus", demoState);
  }
}

router.post("/demo/start", (req, res) => {
  if (demoState.running) {
    return res.status(409).json({ error: "A demo run is already in progress" });
  }
  const io = req.app.get("io");
  runDemo(io).catch((err) => console.error("Demo run crashed:", err));
  res.status(202).json({ message: "Demo started - runs until you stop it (auto-stops after 10 minutes)" });
});

router.post("/demo/stop", (req, res) => {
  if (!demoState.running) {
    return res.json({ message: "No demo is running" });
  }
  stopRequested = true; // the loop notices within a few seconds
  res.json({ message: "Stopping demo" });
});

router.get("/demo/status", (req, res) => {
  res.json(demoState);
});

module.exports = router;
