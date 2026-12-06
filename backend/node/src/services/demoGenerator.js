// src/services/demoGenerator.js
// -----------------------------------------------------------------------
// Generates an endless, believable stream of transactions for the live
// demo. Real fraud is ~0.13% of PaySim, so a faithful stream would show
// zero alerts for minutes. Instead the demo mixes:
//   - mostly ordinary traffic (PAYMENT, CASH_IN, small CASH_OUT/TRANSFER)
//   - an injected "mule" fraud pattern every ~8-12 transactions:
//       victim(s) --TRANSFER--> mule account --CASH_OUT--> exit account
// Every transaction is still scored by the real model; only the INPUTS
// are generated.

function randInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}
function rand(min, max) {
  return Math.random() * (max - min) + min;
}
function round2(n) {
  return Math.round(n * 100) / 100;
}
function digits(n) {
  let s = "";
  for (let i = 0; i < n; i++) s += randInt(0, 9);
  return s;
}
const customer = () => `C${digits(8)}`;
const merchant = () => `M${digits(7)}`;

// One ordinary transaction. Amounts are a small slice of the sender's
// balance and balances stay consistent, like genuine PaySim rows.
function makeNormal(step) {
  const r = Math.random();
  const oldOrig = randInt(2000, 60000);
  const amount = round2(oldOrig * rand(0.02, 0.25));

  if (r < 0.55) {
    return {
      step, type: "PAYMENT", amount,
      nameOrig: customer(), oldbalanceOrg: oldOrig, newbalanceOrig: round2(oldOrig - amount),
      nameDest: merchant(), oldbalanceDest: 0, newbalanceDest: 0,
    };
  }
  if (r < 0.75) {
    const oldDest = randInt(0, 50000);
    return {
      step, type: "CASH_IN", amount,
      nameOrig: customer(), oldbalanceOrg: oldOrig, newbalanceOrig: round2(oldOrig + amount),
      nameDest: customer(), oldbalanceDest: oldDest, newbalanceDest: round2(Math.max(oldDest - amount, 0)),
    };
  }
  const oldDest = randInt(0, 50000);
  const type = r < 0.85 ? "CASH_OUT" : r < 0.95 ? "TRANSFER" : "DEBIT";
  return {
    step, type, amount,
    nameOrig: customer(), oldbalanceOrg: oldOrig, newbalanceOrig: round2(oldOrig - amount),
    nameDest: customer(), oldbalanceDest: oldDest, newbalanceDest: round2(oldDest + amount),
  };
}

// A mule-account fraud pattern, returned as a list of "slots":
//   a function(step) -> transaction   (a scripted fraud leg), or
//   null                              (put an ordinary transaction here)
// so the caller can interleave normal traffic between the legs.
// `tag` keeps account names unique across patterns and demo runs, so the
// dashboard's de-duplication never swallows them.
function buildMulePattern(tag) {
  const mule = `C_MULE_${tag}`;
  const exit = `C_OUT_${tag}`;
  const twoVictims = Math.random() < 0.5; // two senders -> a bigger ring in Network View
  const a1 = randInt(80000, 250000);
  const a2 = twoVictims ? randInt(60000, 150000) : 0;

  const leg1 = (step) => ({
    step, type: "TRANSFER", amount: a1,
    nameOrig: `C_V1_${tag}`, oldbalanceOrg: a1, newbalanceOrig: 0,
    nameDest: mule, oldbalanceDest: 300, newbalanceDest: 300 + a1,
  });
  const leg2 = (step) => ({
    step, type: "TRANSFER", amount: a2,
    nameOrig: `C_V2_${tag}`, oldbalanceOrg: a2, newbalanceOrig: 0,
    nameDest: mule, oldbalanceDest: 300 + a1, newbalanceDest: 300 + a1 + a2,
  });
  const total = 300 + a1 + a2;
  const cashOut = (step) => ({
    step, type: "CASH_OUT", amount: total,
    nameOrig: mule, oldbalanceOrg: total, newbalanceOrig: 0,
    nameDest: exit, oldbalanceDest: 600, newbalanceDest: 600 + total,
  });

  return twoVictims ? [leg1, null, leg2, null, cashOut] : [leg1, null, null, cashOut];
}

module.exports = { makeNormal, buildMulePattern, randInt };
