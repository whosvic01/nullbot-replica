// MOPES — dedicated race runner for Thu 2026-11-26.
// WALLET 2 ONLY (per Houdini, 2026-11-26 12:50 WAT):
//   0xf313d55ffb43A7eEE8c7c1d6c48903ed3bb5Ec66
// Wallet 2 is eligible for:
//   1. Mope FCFS (signed)  opens 13:30:00 UTC / 14:30 WAT — qty 1, gas 200k
//   2. Public (pre-signed) opens 14:00:00 UTC / 15:00 WAT — qty 1, gas 300k
//      attempted ONLY if the FCFS mint did not land (SeaDrop counts total
//      wallet mints against the public phase's max 1/wallet).
//
// PERSISTENT FIRE (per Houdini: "if a firing session doesn't seem to go
// through, don't stop — pick up and retry again until you hit"):
//   - Inside each signed round, timeline queries stagger every 100ms for a
//     45s window (up to 400 attempts) instead of the default 150ms / 15s.
//   - If a round ends without a mint, the runner checks the on-chain
//     balanceOf and immediately starts another round — no stopping — until
//     the wallet holds the NFT or the phase window closes (FCFS rounds stop
//     at 14:57 WAT so the public arm is never blocked; public rounds stop
//     2 minutes before the public phase ends at 16:00 WAT).
// Arming happens 180s before the first round of each phase; retry rounds
// arm immediately. Results are written to mopes-result.json.
import { writeFileSync } from "node:fs";
import { JsonRpcProvider } from "ethers";
import { getChain } from "./config.js";
import { unlockVault, vaultPassword } from "./vault.js";
import { RaceJob } from "./race.js";

const FCFS_START = 1795699800;   // 2026-11-26T13:30:00Z
const PUBLIC_START = 1795701600; // 2026-11-26T14:00:00Z
const PUBLIC_END = 1795705200;   // 2026-11-26T15:00:00Z
const CONTRACT = "0xe898c87550c84a72a59f60e93377241b62c69178";
const SLUG = "mopesnfts";
const ARM_EARLY_MS = 180_000;
const WALLET2 = "0xf313d55ffb43A7eEE8c7c1d6c48903ed3bb5Ec66";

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

function loadWallet2(pw) {
  const wallets = unlockVault(pw).filter(
    (w) => w.address.toLowerCase() === WALLET2.toLowerCase()
  );
  if (wallets.length !== 1) throw new Error("Wallet 2 not found in vault");
  return wallets;
}

// On-chain truth: does wallet 2 already hold a Mopes? Checked between
// retry rounds so a landed-but-untracked mint stops the loop.
async function holdsMope(chain) {
  try {
    const provider = new JsonRpcProvider(chain.rpcs[0], chain.chainId, { staticNetwork: true });
    const data = "0x70a08231000000000000000000000000" + WALLET2.slice(2).toLowerCase();
    const res = await provider.call({ to: CONTRACT, data });
    return parseInt(res, 16) >= 1;
  } catch { return false; }
}

const minted = (res) =>
  res && Object.values(res).some((r) => r && r.status === "minted");

async function main() {
  const chain = getChain("robinhood");
  const pw = vaultPassword();
  const wallets = loadWallet2(pw);
  log(`Mopes runner up — WALLET 2 ONLY: ${wallets[0].address}`);
  const out = { wallet: WALLET2, fcfs: null, public: null };

  // ---- Phase 1: Mope FCFS (signed), persistent retry rounds ----
  await waitUntil(FCFS_START * 1000 - ARM_EARLY_MS, "FCFS");
  const fcfsDeadline = PUBLIC_START * 1000 - ARM_EARLY_MS; // 14:57 WAT
  let round = 0, fcfsRes = null;
  while (Date.now() < fcfsDeadline) {
    round++;
    const startTime = round === 1
      ? FCFS_START
      : Math.ceil(Date.now() / 1000) + 6;
    try {
      const job = new RaceJob({
        chain, chainKey: "robinhood", mode: "signed", wallets: loadWallet2(pw),
        nftContract: CONTRACT, slug: SLUG, vaultPassword: pw,
        quantity: 1, startTime, gasPreset: "instant",
        fixedGasLimit: 200000n, leadMs: round === 1 ? null : 700, // auto from probe in round 1
        staggerMs: 100, signedRetries: 400, signedWindowMs: 45000,
        log: (...a) => log(`[FCFS r${round}]`, ...a),
      });
      fcfsRes = await job.run();
    } catch (e) { log(`[FCFS r${round}] runner error:`, String(e.message || e)); }
    if (minted(fcfsRes)) { log(`[FCFS] MINTED in round ${round}`); break; }
    if (await holdsMope(chain)) { log("[FCFS] on-chain balanceOf >= 1 — mint landed"); fcfsRes = { [WALLET2]: { status: "minted", via: "balanceOf-check" } }; break; }
    if (Date.now() >= fcfsDeadline) break;
    log(`[FCFS] round ${round} did not land — retrying in 750ms (no stop)`);
    await sleep(750);
  }
  out.fcfs = fcfsRes;
  writeFileSync(new URL("../mopes-result.json", import.meta.url).pathname,
    JSON.stringify(out, null, 2), { mode: 0o600 });

  // ---- Phase 2: Public fallback, persistent retry rounds ----
  if (minted(out.fcfs) || (await holdsMope(chain))) {
    out.public = { skipped: "Wallet 2 already holds a Mopes; public cap is 1/wallet total" };
    log("[PUBLIC] skipped — wallet 2 already minted, cap reached");
  } else {
    await waitUntil(PUBLIC_START * 1000 - ARM_EARLY_MS, "PUBLIC");
    const pubDeadline = PUBLIC_END * 1000 - 120_000;
    let pRound = 0, pubRes = null;
    while (Date.now() < pubDeadline) {
      pRound++;
      const startTime = pRound === 1
        ? PUBLIC_START
        : Math.ceil(Date.now() / 1000) + 6;
      try {
        const job = new RaceJob({
          chain, chainKey: "robinhood", mode: "public", wallets: loadWallet2(pw),
          nftContract: CONTRACT, slug: SLUG, vaultPassword: pw,
          quantity: 1, startTime, gasPreset: "instant",
          fixedGasLimit: 300000n, leadMs: 250,
          log: (...a) => log(`[PUBLIC r${pRound}]`, ...a),
        });
        pubRes = await job.run();
      } catch (e) { log(`[PUBLIC r${pRound}] runner error:`, String(e.message || e)); }
      if (minted(pubRes)) { log(`[PUBLIC] MINTED in round ${pRound}`); break; }
      if (await holdsMope(chain)) { log("[PUBLIC] on-chain balanceOf >= 1 — mint landed"); pubRes = { [WALLET2]: { status: "minted", via: "balanceOf-check" } }; break; }
      if (Date.now() >= pubDeadline) break;
      log(`[PUBLIC] round ${pRound} did not land — retrying in 750ms (no stop)`);
      await sleep(750);
    }
    out.public = pubRes;
  }
  writeFileSync(new URL("../mopes-result.json", import.meta.url).pathname,
    JSON.stringify(out, null, 2), { mode: 0o600 });
  log("DONE", JSON.stringify(out));
}

main().catch((e) => { console.error("FATAL:", e.message); process.exit(1); });
