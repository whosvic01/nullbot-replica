// SPACERZ FCFS — dedicated runner, WALLET 3 ONLY (Houdini order 2026-12-02 16:25 WAT)
// Wallet 3: 0xf87205ae02a3ef45bd87af47b99a08e1c3f17728 — FCFS only, max 1
// FCFS opens 17:00 WAT Dec 2 = 1796227200, price 0.006 ETH, Robinhood
import { writeFileSync } from "node:fs";
import { getChain } from "./config.js";
import { unlockVault, vaultPassword } from "./vault.js";
import { RaceJob } from "./race.js";

const FCFS_START = 1796227200;
const CONTRACT = "0xfa4ba3b58d937a68da3abf98a1dbaaef2da090d0";
const SLUG = "spacerz-rh";
const ARM_EARLY_MS = 180_000;
const TARGET = "0xf87205ae02a3ef45bd87af47b99a08e1c3f17728";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);

function loadTarget(pw) {
  const wallets = unlockVault(pw).filter((w) => w.address.toLowerCase() === TARGET.toLowerCase());
  if (wallets.length !== 1) throw new Error("Wallet 3 not found in vault");
  return wallets;
}
async function waitUntil(epochMs, label) {
  for (;;) {
    const rem = epochMs - Date.now();
    if (rem <= 0) return;
    if (rem > 60000) log(`${label}: arming in ${Math.round(rem/1000)}s`);
    await sleep(Math.min(rem, 30000));
  }
}
async function main() {
  const chain = getChain("robinhood");
  const pw = vaultPassword();
  const wallets = loadTarget(pw);
  log(`Spacerz FCFS runner up — WALLET 3 ONLY: ${wallets[0].address}`);
  await waitUntil(FCFS_START * 1000 - ARM_EARLY_MS, "FCFS");
  const job = new RaceJob({
    chain, chainKey: "robinhood", mode: "signed", wallets: loadTarget(pw),
    nftContract: CONTRACT, slug: SLUG, vaultPassword: pw,
    quantity: 1, startTime: FCFS_START, gasPreset: "instant",
    fixedGasLimit: 200000n,
    staggerMs: 100, signedRetries: 400, signedWindowMs: 45000,
    log: (...a) => log("[FCFS]", ...a),
  });
  const res = await job.run();
  log("RESULT", JSON.stringify(res, null, 2));
  writeFileSync(new URL("../spacerz-fcfs-result.json", import.meta.url).pathname, JSON.stringify(res, null, 2), { mode: 0o600 });
}
main().catch((e) => { log("FATAL", String(e && e.stack || e)); process.exit(1); });
