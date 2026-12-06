// LANTERNHOLD — dedicated race runner for Thu 2026-11-26.
// One process, both phases:
//   1. Legacy GTD (signed)  opens 15:05:00 UTC / 16:05 WAT — qty 1, gas 200k
//   2. Public (pre-signed)  opens 16:00:00 UTC / 17:00 WAT — qty 5, gas 300k
//      attempted regardless of the GTD outcome (separate per-stage cap);
//      if GTD sold the drop out, the public tx simply reverts/fails fast.
// Arming happens 180s before each open inside this process; the RaceJob
// pre-fire refresh (T-12s) resyncs nonces/fees and re-warms sessions.
// Results are written to lanternhold-result.json next to this package.
import { writeFileSync } from "node:fs";
import { getChain } from "./config.js";
import { unlockVault, vaultPassword } from "./vault.js";
import { RaceJob } from "./race.js";

const GTD_START = 1795705500;    // 2026-11-26T15:05:00Z
const PUBLIC_START = 1795708800; // 2026-11-26T16:00:00Z
const CONTRACT = "0xfc1768453c6731862488e95b2ece1722a415b568";
const SLUG = "lanternhold";
const ARM_EARLY_MS = 180_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);

async function waitUntil(epochMs, label) {
  for (;;) {
    const rem = epochMs - Date.now();
    if (rem <= 0) return;
    if (rem > 60_000) log(`${label}: arming in ${Math.round(rem / 1000)}s`);
    await sleep(Math.min(rem, 30_000));
  }
}

async function main() {
  const chain = getChain("robinhood");
  const pw = vaultPassword();
  const wallets = unlockVault(pw);
  if (!wallets.length) throw new Error("Vault is empty");
  log(`Lanternhold runner up — ${wallets.length} wallet(s): ${wallets.map((w) => w.address).join(", ")}`);
  const out = { gtd: null, public: null };

  // ---- Phase 1: Legacy GTD (signed) ----
  await waitUntil(GTD_START * 1000 - ARM_EARLY_MS, "GTD");
  try {
    const job = new RaceJob({
      chain, chainKey: "robinhood", mode: "signed", wallets,
      nftContract: CONTRACT, slug: SLUG, vaultPassword: pw,
      quantity: 1, startTime: GTD_START, gasPreset: "instant",
      fixedGasLimit: 200000n, leadMs: null, // auto from probe
      log: (...a) => log("[GTD]", ...a),
    });
    const res = await job.run();
    out.gtd = Object.fromEntries(res instanceof Map ? res : Object.entries(res || {}));
  } catch (e) { out.gtd = { error: String(e.message || e) }; log("[GTD] runner error:", out.gtd.error); }
  writeFileSync(new URL("../lanternhold-result.json", import.meta.url).pathname,
    JSON.stringify(out, null, 2), { mode: 0o600 });

  // ---- Phase 2: Public fallback / top-up ----
  await waitUntil(PUBLIC_START * 1000 - ARM_EARLY_MS, "PUBLIC");
  try {
    const wallets2 = unlockVault(pw); // fresh objects, nonce state is on-chain
    const job = new RaceJob({
      chain, chainKey: "robinhood", mode: "public", wallets: wallets2,
      nftContract: CONTRACT, slug: SLUG, vaultPassword: pw,
      quantity: 5, startTime: PUBLIC_START, gasPreset: "instant",
      fixedGasLimit: 300000n, leadMs: 250, // sequencer is FCFS — arrive a hair early
      log: (...a) => log("[PUBLIC]", ...a),
    });
    const res = await job.run();
    out.public = Object.fromEntries(res instanceof Map ? res : Object.entries(res || {}));
  } catch (e) { out.public = { error: String(e.message || e) }; log("[PUBLIC] runner error:", out.public.error); }
  writeFileSync(new URL("../lanternhold-result.json", import.meta.url).pathname,
    JSON.stringify(out, null, 2), { mode: 0o600 });
  log("DONE", JSON.stringify(out));
}

main().catch((e) => { console.error("FATAL:", e.message); process.exit(1); });
