// RACE ENGINE — built for one thing: be first when a phase opens.
//
// Doctrine: EVERYTHING happens at ARM time (minutes before the open):
// RPC ranking + connection warming, OpenSea web sessions signed in and kept
// warm, nonces fetched, fee snapshots refreshing on a loop, and — for
// SeaDrop public/merkle phases — every transaction fully PRE-SIGNED,
// including its gas-ladder rungs.
//
// The FIRE path contains ZERO checks: no balance checks, no eligibility
// checks, no gas estimation, no price reads. At T-lead the only work is:
//   public mode : broadcast pre-signed raw txs to every RPC at once, then
//                 escalate the ladder on a fixed millisecond schedule
//                 (same nonce — only the highest-gas copy can land).
//   signed mode : the calldata doesn't exist until OpenSea's server builds
//                 it, so per wallet, independently: ONE timeline query ->
//                 sign with the pre-fetched nonce + latest fee snapshot +
//                 fixed gas limit -> fan-out broadcast. No wallet waits for
//                 another; nothing is awaited serially.
//
// UPGRADES (2026-11-25, for Lanternhold):
//  1. Signed mode RETRIES the timeline query. OpenSea's server clock / stage
//     propagation lags the nominal open by a few hundred ms; a single shot
//     at T0 that returns DropNotMintingError used to lose the race. Now:
//     retry every ~200ms for up to ~15s on retryable errors
//     (DropNotMinting / stage-not-active / no-action), stop instantly on
//     NotEligible / InsufficientFunds (retrying can't fix those).
//  2. Signed mode fires PARALLEL timeline queries (2 per wallet) and takes
//     the first success — hedges OpenSea latency variance (0.8–1.4s seen).
//  3. AUTO-LEAD for signed mode: the arm-time probe measures the real
//     timeline-query latency from this host; the trigger fires that many ms
//     BEFORE the open (clamped 400–1500ms) so the signed tx lands at T0,
//     not T0+1s. An explicit --lead always wins over the auto value.
//  4. PRE-FIRE REFRESH at T-12s: nonces resynced, fees refreshed, RPC + GQL
//     connections re-warmed, and public-mode txs RE-SIGNED if the on-chain
//     nonce moved since arm (stale-nonce pre-signs are a silent killer when
//     a job is armed hours ahead). Fee loop accelerates 2s -> 250ms in the
//     final minute.
//  5. TIMESTAMP CHECK (2026-11-27, Houdini's order): while a job waits, the
//     authoritative open time is re-read every 20 min and the fire time
//     AUTO-RESYNCS if it moved. Feral Frog advertised 18:00 WAT on OpenSea
//     AND SeaDrop while the token contract enforced 03:00 — a periodic
//     check catches that slip hours ahead instead of at the fire.
// Post-fire receipt tracking happens after the race is already run.
import { RpcPool, withTimeout } from "./rpcPool.js";
import { NonceManager } from "./nonce.js";
import { currentFees, feesFor } from "./gas.js";
import { buildPublicMint, readPublicDrop } from "./seadrop.js";
import { buildMintTxWeb, getWebCookies, getStagesWeb } from "./openseaWeb.js";
import { OPENSEA_FEE_RECIPIENT } from "./config.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

const RETRYABLE = ["DropNotMinting", "DropStageNotActive", "NotMinting", "no mint action", "StageNotActive"];
const FATAL = ["NotEligible", "InsufficientFund", "InsufficientMintsRemaining"];
const FATAL_ALWAYS = ["InsufficientFund"];
const FATAL_AT_OPEN = ["NotEligible", "InsufficientMintsRemaining"];
const isRetryable = (e) => { const m = String(e?.message || e); return !FATAL.some((s) => m.includes(s)) && RETRYABLE.some((s) => m.includes(s)); };
// Per-stage answers (NotEligible / InsufficientMintsRemaining) describe the
// ACTIVE stage. An attempt launched during the lead window — before the
// target stage opens — is answered against the PREVIOUS stage, so those
// errors are expected there and must NOT stop the launcher. They are fatal
// only for attempts launched at/after the target stage's open. (Lanternhold
// GTD, 2026-11-26: wallet 2's launcher was stopped by a Toastly-stage
// NotEligible answer before the GTD stage had even opened, and it never
// fired into the GTD.) InsufficientFund is fatal at any time — funds do
// not change at a stage boundary.
const isFatal = (e, cfg, launchedWallMs) => {
  const m = String(e?.message || e);
  if (FATAL_ALWAYS.some((s) => m.includes(s))) return true;
  if (FATAL_AT_OPEN.some((s) => m.includes(s))) {
    if (!cfg?.startTime) return true;
    return (launchedWallMs ?? Date.now()) >= cfg.startTime * 1000;
  }
  return false;
};

// The token contract's own mint-window revert — seen live on Feral Frog
// (2026-11-26): selector 0x13da22f2, args (now, start, end), all unix
// seconds. Some drops enforce a window inside the token contract that can
// differ from SeaDrop's getPublicDrop and from OpenSea's advertised stage
// times. The contract's window is the only one that can actually block the
// mint, so when it speaks, it outranks every other clock.
export const WINDOW_ERROR_SELECTOR = "0x13da22f2";
export function decodeWindowError(data) {
  if (typeof data !== "string" || !data.startsWith(WINDOW_ERROR_SELECTOR)) return null;
  if (data.length < 10 + 64 * 3) return null;
  const word = (i) => Number(BigInt("0x" + data.slice(10 + i * 64, 10 + (i + 1) * 64)));
  return { now: word(0), startTime: word(1), endTime: word(2) };
}

export class RaceJob {
  // cfg: {
  //   chain, mode: 'public'|'signed', wallets, quantity, startTime (unix sec),
  //   nftContract, slug (signed), vaultPassword (signed), feeRecipient,
  //   gasPreset, fixedGasLimit (default 300000 — SeaDrop mints fit well under),
  //   leadMs (fire this early; sequencers order by arrival; null = auto for signed),
  //   ladderOffsetsMs, signedRetries (default 40), signedRetryMs (default 200),
  //   parallelQueries (default 2), dryRun, log,
  //   timeCheckMs (default 20 min; 0 disables the periodic timestamp check)
  // }
  constructor(cfg) {
    this.cfg = {
      fixedGasLimit: 300000n, leadMs: null, ladderOffsetsMs: [0, 400, 900, 1600],
      signedRetries: 60, signedRetryMs: 200, staggerMs: 150, signedWindowMs: 15000,
      maxInFlight: 3, timeCheckMs: 20 * 60 * 1000, twin: true, heartbeat: true, ...cfg,
    };
    // Public-mode leadMs stays null here: arm() resolves it from the
    // sequencer acceptance probe (or 0 when no probe applies).
    // Contested-open profile (2026-11-30, after HoodGremlin): compressed
    // ladder and an earlier pre-fire refresh, for opens where the
    // remaining supply can die in the first blocks. Explicit caller
    // ladder offsets always win.
    if (this.cfg.contested && !cfg.ladderOffsetsMs) this.cfg.ladderOffsetsMs = [0, 150, 400, 900];
    this.preFireMs = cfg.preFireMs ?? (this.cfg.contested ? 20000 : 12000);
    this.log = cfg.log || ((...a) => console.log(...a));
    this.pool = new RpcPool(cfg.chain);
    this.pool.twinEnabled = this.cfg.twin !== false;
    if (this.cfg.contested) this.pool.hedgeDelaysMs = [200, 600];
    this.results = new Map();
    this.timings = new Map();
    this.probeMs = null;
  }

  async _signPublicRungs(wallet) {
    const c = this.cfg;
    const built = buildPublicMint({
      seadrop: c.chain.seadrop, nftContract: c.nftContract,
      feeRecipient: c.feeRecipient || OPENSEA_FEE_RECIPIENT,
      quantity: c.quantity, mintPrice: this.drop.mintPrice,
    });
    const baseTx = {
      chainId: c.chain.chainId, to: built.to, data: built.data, value: built.value,
      nonce: this.nonces.take(wallet.address), gasLimit: c.fixedGasLimit, type: 2,
    };
    const signed = [];
    for (let rung = 0; rung < c.ladderOffsetsMs.length; rung++) {
      signed.push(await wallet.signTransaction({ ...baseTx, ...feesFor(this.fees, c.gasPreset, rung) }));
    }
    return signed;
  }

  // Sacrificial sequencer probes: 3 signed 0-value self-transfers from
  // the first wallet, timed to acceptance. Returns the median acceptance
  // ms, or null when every probe failed. Runs BEFORE the arm's nonce
  // fetch, so the pre-signed rungs use post-probe nonces.
  async _probeSequencer() {
    const w = this.cfg.wallets[0];
    const fees = await currentFees(this.pool.ranked);
    const samples = [];
    for (let i = 0; i < 3; i++) {
      const nonce = await this.pool.callWithFailover((p) => p.getTransactionCount(w.address), { label: "probe nonce" });
      const raw = await w.signTransaction({
        to: w.address, value: 0n, nonce, gasLimit: 21000n,
        chainId: this.cfg.chain.chainId, type: 2, ...feesFor(fees, this.cfg.gasPreset, 0),
      });
      try { samples.push((await this.pool.sendToSequencer(raw)).ms); } catch { /* lost sample */ }
    }
    if (!samples.length) return null;
    samples.sort((a, b) => a - b);
    return samples[Math.floor(samples.length / 2)];
  }

  async arm() {
    const c = this.cfg;
    const t0 = now();
    const ranking = await this.pool.rank();
    this.log(`ARM: fastest RPC ${ranking[0].ms}ms ${ranking[0].url} (${this.pool.urls.length} endpoints in fan-out)`);
    // SUBMISSION LEAD (2026-11-30, public mode on sequencer chains): the
    // HoodGremlin fire's first acceptance took 1,113ms through public
    // RPCs at a contested open while 351 tokens died in the first
    // blocks. The sequencer accepts directly — measure its real
    // acceptance latency now and fire that early, targeting arrival
    // ~75ms AFTER the open (first or second block of the window, never
    // the last block before it: an early arrival reverts and burns the
    // nonce). Only for true armed races (>120s out); fire-immediately
    // jobs and explicit --lead values are untouched.
    if (c.mode === "public" && c.leadMs === null && c.submitLead !== false && !c.dryRun
        && this.pool.sequencer && c.wallets.length && c.startTime * 1000 - Date.now() > 120000) {
      const med = await this._probeSequencer().catch(() => null);
      if (med !== null) {
        this.seqAcceptMs = med;
        c.leadMs = Math.min(450, Math.max(0, Math.round(med - 75)));
        this.log(`ARM: sequencer accept median ${med}ms — submission lead set to ${c.leadMs}ms (target arrival ~T+75ms)`);
      }
    }
    if (c.mode === "public" && c.leadMs === null) c.leadMs = 0;
    // Nonce + fee reads run against the WHOLE ranked pool with failover
    // (2026-11-30 fix): they used to depend on the single fastest
    // provider, unbounded, and one stalled / rate-limited endpoint
    // killed the arm. The connection warm is deferred to the END of
    // arm() so these critical reads get a quiet pipe — the warm burst
    // (12+ posts) used to collide with them on the egress proxy.
    this.nonces = new NonceManager(this.pool.ranked);
    await this.nonces.init(c.wallets.map((w) => w.address));
    this.fees = await currentFees(this.pool.ranked);
    this._feeTimer = setInterval(async () => {
      try { this.fees = await currentFees(this.pool.ranked); } catch { /* keep last */ }
    }, 2000);
    // ARM HEARTBEAT (2026-11-30 upgrade): the periodic warm runs every 7s
    // and keeps BOTH dispatchers' sockets hot for the whole arm, so no
    // socket idles out (client keep-alive, proxy tunnel) and no server-side
    // congestion window resets before T+0. Netlab Sim 2 measured the first
    // post after 75s idle at 488ms without a heartbeat vs 184ms with one.
    // --heartbeat off restores the legacy warm (main pool only, 15s).
    const warmMs = c.heartbeat ? 7000 : 15000;
    this._warmTimer = setInterval(() => { this.pool.warm({ twin: !!c.heartbeat }).catch(() => {}); }, warmMs);

    if (c.mode === "public") {
      // Failover drop read (2026-11-26): a single endpoint can return an
      // empty body for the getPublicDrop call — Tatum did exactly that and
      // the arm died with CALL_EXCEPTION "missing revert data" while the
      // same read succeeded via another endpoint minutes earlier. Walk the
      // ranked pool until one endpoint answers twice consistently.
      let drop = null, lastErr = null;
      for (const p of this.pool.ranked.slice(0, 4)) {
        try {
          // Each attempt bounded (2026-11-30): an unbounded ethers call
          // against a stalled endpoint would hang the arm for minutes
          // instead of failing over to the next endpoint.
          drop = await withTimeout(readPublicDrop(p, c.chain.seadrop, c.nftContract), 6000, "public drop read");
          const again = await withTimeout(readPublicDrop(p, c.chain.seadrop, c.nftContract), 6000, "public drop read");
          if (again.mintPrice === drop.mintPrice && again.startTime === drop.startTime) drop = again;
          lastErr = null;
          break;
        } catch (e) { lastErr = e; drop = null; }
      }
      if (!drop) throw lastErr ?? new Error("public drop read failed on all endpoints");
      this.drop = drop;
      this.prepared = [];
      for (const wallet of c.wallets) {
        this.prepared.push({ wallet, signed: await this._signPublicRungs(wallet) });
      }
      this.log(`ARM: ${this.prepared.length} wallet(s) pre-signed x${c.ladderOffsetsMs.length} ladder rungs, price ${drop.mintPrice} wei`);
    } else if (c.mode === "signed") {
      await Promise.all(c.wallets.map((w) => getWebCookies(w, c.vaultPassword)));
      if (c.slug) {
        const stages = await getStagesWeb(c.slug).catch(() => null);
        // Remember WHICH stage this job targets, so the periodic timestamp
        // check can re-read that same stage's start and resync to it.
        const mine = stages?.find((s) => s.startTime === c.startTime);
        if (mine) this._stageIndex = mine.index;
      }
      this._gqlTimer = setInterval(() => { if (c.slug) getStagesWeb(c.slug).catch(() => {}); }, 30000);
      // Probe: one timeline query now (expected to fail — stage not open)
      // measures the true query latency from this host for the auto-lead.
      if (c.wallets.length) {
        const tp = now();
        await buildMintTxWeb({
          slug: c.slug, wallet: c.wallets[0], password: c.vaultPassword,
          contract: c.nftContract, chainKey: c.chainKey, quantity: c.quantity,
        }).catch(() => null);
        this.probeMs = Math.round(now() - tp);
        if (this.cfg.leadMs === null) {
          // Staggered fire needs queries in flight across the open: lead at
          // least 700ms so ~5 attempts are airborne before T0.
          this.cfg.leadMs = Math.min(1200, Math.max(700, this.probeMs));
        }
        this.log(`ARM: probe timeline query ${this.probeMs}ms — auto-lead set to ${this.cfg.leadMs}ms`);
      }
      this.log(`ARM: ${c.wallets.length} OpenSea session(s) warm, nonces + fees live`);
    } else throw new Error(`Unknown race mode ${c.mode}`);
    // Deferred connection warm (2026-11-30): only after every critical
    // read is done, so the burst never competes with the arm's own
    // nonce/fee/drop reads. The 7s heartbeat keeps sockets hot from here.
    this.pool.warm().catch(() => {});
    this.log(`ARM complete in ${Math.round(now() - t0)}ms — waiting for T-${this.cfg.leadMs}ms`);
  }

  // T-12s: refresh everything that can go stale during a long arm.
  async preFireRefresh() {
    const c = this.cfg;
    try {
      const before = new Map(this.nonces.next);
      await this.nonces.init(c.wallets.map((w) => w.address));
      this.fees = await currentFees(this.pool.ranked);
      await this.pool.warm();
      if (c.mode === "signed") {
        await Promise.all(c.wallets.map((w) => getWebCookies(w, c.vaultPassword).catch(() => null)));
        if (c.slug) await getStagesWeb(c.slug).catch(() => null);
      }
      if (c.mode === "public" && this.prepared) {
        // Re-sign any wallet whose on-chain nonce moved since arm.
        for (const p of this.prepared) {
          // nonce manager was decremented by take() at arm; compare the
          // resynced next-nonce against (prepared nonce + rungs consumed=0)
          const fresh = this.nonces.next.get(p.wallet.address);
          const { Transaction } = await import("ethers");
          const preparedNonce = Transaction.from(p.signed[0]).nonce;
          if (fresh !== preparedNonce) {
            this.log(`PRE-FIRE: nonce moved for ${p.wallet.address} (${preparedNonce} -> ${fresh}); re-signing`);
            p.signed = await this._signPublicRungs(p.wallet);
          }
        }
      }
      this.log("PRE-FIRE: nonces resynced, fees refreshed, connections warm");
    } catch (e) { this.log("PRE-FIRE refresh failed (continuing with arm state):", String(e.message || e)); }
  }

  // The authoritative public open (unix seconds), or null when unreadable.
  // The token contract outranks SeaDrop: replay the exact mint tx — a
  // window revert decodes to the enforced (start, end); a successful
  // replay means the window is already open. Otherwise fall back to
  // SeaDrop's getPublicDrop start across the top-ranked endpoints.
  async _chainStartTime() {
    const c = this.cfg;
    if (c.wallets.length) {
      try {
        const built = buildPublicMint({
          seadrop: c.chain.seadrop, nftContract: c.nftContract,
          feeRecipient: c.feeRecipient || OPENSEA_FEE_RECIPIENT,
          quantity: c.quantity, mintPrice: this.drop?.mintPrice ?? 0n,
        });
        await withTimeout(this.pool.fastest().call({ to: built.to, from: c.wallets[0].address, data: built.data, value: built.value }), 5000, "window replay");
        return Math.floor(Date.now() / 1000); // mint replays clean — open NOW
      } catch (e) {
        const w = decodeWindowError(e?.data ?? e?.info?.error?.data);
        if (w) return w.startTime;
        // Any other revert / network error: fall through to the SeaDrop read.
      }
    }
    for (const p of this.pool.ranked.slice(0, 4)) {
      try { return (await withTimeout(readPublicDrop(p, c.chain.seadrop, c.nftContract), 5000, "public drop read")).startTime; } catch { /* next endpoint */ }
    }
    return null;
  }

  // TIMESTAMP CHECK: re-read the authoritative open and AUTO-RESYNC the
  // fire time if it moved. Returns true when the fire time changed.
  // Failures never kill the race — the current fire time stands.
  async timeCheck() {
    const c = this.cfg;
    try {
      let chainStart = null;
      if (c.mode === "public") {
        chainStart = await this._chainStartTime();
      } else if (c.mode === "signed" && c.slug && this._stageIndex !== undefined) {
        const stages = await getStagesWeb(c.slug).catch(() => null);
        const mine = stages?.find((s) => s.index === this._stageIndex);
        if (mine) chainStart = mine.startTime;
      }
      if (chainStart === null || chainStart === undefined) {
        this.log("TIME CHECK: authoritative open unreadable (keeping current fire time)");
        return false;
      }
      if (chainStart !== c.startTime) {
        this.log(`TIME RESYNC: fire time moved ${new Date(c.startTime * 1000).toISOString()} -> ${new Date(chainStart * 1000).toISOString()} — chain time changed, job resynced`);
        c.startTime = chainStart;
        return true;
      }
      this.log(`TIME CHECK: fire time confirmed ${new Date(chainStart * 1000).toISOString()}`);
      return false;
    } catch (e) {
      this.log("TIME CHECK failed (keeping current fire time):", String(e.message || e));
      return false;
    }
  }

  async waitTrigger() {
    let target = this.cfg.startTime * 1000 - this.cfg.leadMs;
    let refreshed = false, fastFees = false, lastWarm = 0, probed = false, silenced = false;
    let lastCheck = Date.now();
    const checkMs = this.cfg.timeCheckMs ?? 20 * 60 * 1000;
    for (;;) {
      // The timestamp check may have moved cfg.startTime — re-derive the
      // target every pass so a resync takes effect immediately.
      target = this.cfg.startTime * 1000 - this.cfg.leadMs;
      const rem = target - Date.now();
      if (rem <= 300) break;
      // Periodic timestamp check (default every 20 min), kept out of the
      // final minute where the pre-fire refresh owns the state.
      if (checkMs > 0 && rem > 60000 && Date.now() - lastCheck >= checkMs) {
        lastCheck = Date.now();
        if (await this.timeCheck()) refreshed = false; // new T0 — re-run the pre-fire refresh at the new T-12s
        continue;
      }
      if (!refreshed && rem <= this.preFireMs) { refreshed = true; await this.preFireRefresh(); continue; }
      // RADIO SILENCE (2026-11-30): from T-10s to the fire, NOTHING else
      // in this process touches the network — no fee reads, no heartbeat
      // warms, no GraphQL keepalives. At HoodGremlin the 250ms fee loop
      // and the warm bursts were still firing into the same egress pipe
      // at T-0, competing with the broadcast itself. Sockets stay warm
      // from the last beats (keep-alive is 60s+); the pipe stays clean.
      if (!silenced && rem <= 10000) {
        silenced = true;
        clearInterval(this._feeTimer); clearInterval(this._warmTimer); clearInterval(this._gqlTimer);
        this.log("RADIO SILENCE: timers suspended — clean pipe for the fire");
      }
      // Final 10s: keep BOTH connection pools (RPC + OpenSea GQL) hot every
      // 2s — a cold TLS handshake costs 500ms+, which is the whole budget.
      // Stops at T-2.5s so the last warm is fully drained before the fire.
      if (rem <= 10000 && rem > 2500 && Date.now() - lastWarm >= 2000) {
        lastWarm = Date.now();
        this.pool.warm().catch(() => {});
        if (this.cfg.mode === "signed" && this.cfg.slug) getStagesWeb(this.cfg.slug).catch(() => {});
      }
      // T-2.5s (relative to the open): one sacrificial timeline probe per
      // wallet heats the exact GraphQL operation path + session.
      if (!probed && this.cfg.mode === "signed" && rem + this.cfg.leadMs <= 2500) {
        probed = true;
        for (const w of this.cfg.wallets) {
          buildMintTxWeb({
            slug: this.cfg.slug, wallet: w, password: this.cfg.vaultPassword,
            contract: this.cfg.nftContract, chainKey: this.cfg.chainKey, quantity: this.cfg.quantity,
          }).catch(() => {});
        }
      }
      if (!fastFees && rem <= 60000) {
        fastFees = true;
        clearInterval(this._feeTimer);
        // Public mode: the txs are already signed, so the fee loop from
        // here is pure fire-window noise on the shared pipe — it stops
        // for good. Signed mode signs at fire time with the latest
        // snapshot, so it keeps the accelerated 250ms loop until the
        // radio-silence point.
        if (this.cfg.mode !== "public") {
          this._feeTimer = setInterval(async () => {
            try { this.fees = await currentFees(this.pool.ranked); } catch { /* keep last */ }
          }, 250);
        }
      }
      await sleep(Math.min(rem - 300, 1000));
    }
    while (Date.now() < target) { /* spin — sub-ms precision */ }
  }

  async firePublic() {
    const c = this.cfg;
    const t0 = now();
    await Promise.all(this.prepared.map(async (p) => {
      if (c.dryRun) { this.timings.set(p.wallet.address, { broadcastMs: 0, dry: true }); return; }
      try {
        const hash = await this.pool.broadcastRaw(p.signed[0], { includeRelays: c.useRelays });
        this.results.set(p.wallet.address, { status: "broadcast", hash, rung: 0 });
      } catch (e) { this.results.set(p.wallet.address, { status: "broadcast-failed", error: String(e.message || e) }); }
    }));
    this.log(`FIRE: rung 0 out in ${Math.round(now() - t0)}ms`);
    for (let rung = 1; rung < c.ladderOffsetsMs.length; rung++) {
      const at = c.ladderOffsetsMs[rung];
      const wait = at - (now() - t0);
      if (wait > 0) await sleep(wait);
      if (c.dryRun) continue;
      await Promise.all(this.prepared.map(async (p) => {
        try {
          const hash = await this.pool.broadcastRaw(p.signed[rung], { includeRelays: c.useRelays });
          const prev = this.results.get(p.wallet.address);
          if (prev?.status === "broadcast") this.results.set(p.wallet.address, { status: "broadcast", hash, rung });
        } catch { /* earlier rung may already be in — that's the design */ }
      }));
      this.log(`FIRE: rung ${rung} out at +${Math.round(now() - t0)}ms`);
    }
  }

  // STAGGERED SPECULATIVE FIRE (signed mode) — the sub-second design.
  // Measured warm latencies from this host (2026-11-25): timeline query
  // ~250-470ms, broadcast round-trip ~210-250ms, sign ~7ms. A single query
  // launched AT T0 therefore submits at ~T0+550ms at best, and a query that
  // reaches OpenSea's server a hair before the open is rejected outright.
  // So: from T-lead, launch one timeline query every staggerMs (default
  // 150ms), overlapping, each independent. Whichever query the server
  // processes first after the open returns the calldata; that attempt
  // immediately signs (pre-fetched nonce + fee snapshot, ~7ms) and
  // broadcasts (~230ms warm). First success wins; a once-guard ensures only
  // one tx is ever signed/broadcast per wallet. Fatal errors stop the
  // launcher at once — with one correction (2026-11-26): per-stage errors
  // (NotEligible / InsufficientMintsRemaining) are fatal only for attempts
  // launched at/after the open, because lead-window attempts are answered
  // against the previous stage. The window closes at startTime +
  // signedWindowMs (default 15s).
  async fireSigned() {
    const c = this.cfg;
    const t0 = now();
    const staggerMs = c.staggerMs ?? 150;
    const deadline = c.startTime * 1000 + (c.signedWindowMs ?? 15000);
    await Promise.all(c.wallets.map(async (wallet) => {
      const t = { q: 0, sign: 0, send: 0, attempts: 0, winAttemptMs: null };
      let won = false, stopped = false, lastErr = null, inFlight = 0;
      const launch = () => {
        if (won || stopped) return;
        const attemptNo = ++t.attempts;
        const launchedAt = now();
        const launchedWall = Date.now();
        inFlight++;
        buildMintTxWeb({
          slug: c.slug, wallet, password: c.vaultPassword,
          contract: c.nftContract, chainKey: c.chainKey, quantity: c.quantity,
        }).then(async (built) => {
          inFlight--;
          if (won) return;
          won = true;
          t.q = now() - launchedAt;
          t.winAttemptMs = Math.round(launchedAt - t0);
          try {
            const tx = {
              chainId: c.chain.chainId, to: built.to, data: built.data, value: built.value,
              nonce: this.nonces.take(wallet.address), gasLimit: c.fixedGasLimit, type: 2,
              ...feesFor(this.fees, c.gasPreset, 0),
            };
            const ts = now();
            const signed = await wallet.signTransaction(tx);
            t.sign = now() - ts;
            if (c.dryRun) { this.results.set(wallet.address, { status: "dryrun-ok", stageType: built.stageType }); return; }
            const tb = now();
            const hash = await this.pool.broadcastRaw(signed, { includeRelays: c.useRelays });
            t.send = now() - tb;
            t.submitMs = Math.round(now() - t0 + (c.leadMs || 0)); // ms after phase open
            this.results.set(wallet.address, { status: "broadcast", hash, stageType: built.stageType });
          } catch (e) {
            this.results.set(wallet.address, { status: "failed", error: String(e.message || e), attempts: attemptNo });
          }
        }, (e) => {
          inFlight--;
          lastErr = e;
          if (isFatal(e, c, launchedWall)) { stopped = true; }
        });
      };
      // Launcher loop: dense, overlapping attempts across the open — but
      // CAPPED in-flight (added 2026-11-26, GTD simulation finding):
      // uncapped concurrency collapses timeline latency (10 truly
      // concurrent queries answered in ~3.4s each; a 40-attempt pile-up
      // hit 9–12s), while a ≤250ms-staggered, low-concurrency cadence
      // holds every query at 100–200ms. The cap keeps us in the fast
      // regime automatically: launch only when a slot is free.
      const maxAttempts = c.dryRun ? 3 : (c.signedRetries ?? 60);
      const maxInFlight = c.maxInFlight ?? 3;
      while (!won && !stopped && t.attempts < maxAttempts && Date.now() < deadline) {
        while (!won && !stopped && inFlight >= maxInFlight && Date.now() < deadline) await sleep(10);
        if (won || stopped || Date.now() >= deadline) break;
        launch();
        await sleep(staggerMs);
      }
      // Drain: wait for a winner to finish sign+broadcast (or all to fail).
      const drainBy = Date.now() + 20000;
      while (!this.results.has(wallet.address) && inFlight > 0 && Date.now() < drainBy) await sleep(25);
      while (!this.results.has(wallet.address) && inFlight > 0 && Date.now() < drainBy) await sleep(25);
      this.timings.set(wallet.address, t);
      if (!this.results.has(wallet.address)) {
        this.results.set(wallet.address, { status: "failed", error: String(lastErr?.message || lastErr || "no attempt succeeded"), attempts: t.attempts });
      }
    }));
    this.log(`FIRE: signed pipelines done in ${Math.round(now() - t0)}ms`);
    for (const [addr, t] of this.timings) {
      this.log(`  ${addr}: attempts ${t.attempts}, winning query launched at ${t.winAttemptMs ?? "-"}ms (rel. to fire start), query ${Math.round(t.q)}ms, sign ${Math.round(t.sign || 0)}ms, broadcast ${Math.round(t.send || 0)}ms, submitted at T+${t.submitMs ?? "-"}ms`);
    }
  }

  async track(timeoutMs = 120000) {
    const provider = this.pool.fastest();
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let open = 0;
      for (const [addr, r] of this.results) {
        if (r.status !== "broadcast") continue;
        const rc = await provider.getTransactionReceipt(r.hash).catch(() => null);
        if (rc) this.results.set(addr, { ...r, status: rc.status ? "minted" : "reverted", block: rc.blockNumber });
        else open++;
      }
      if (!open || Date.now() > deadline) break;
      await sleep(1200);
    }
    return Object.fromEntries(this.results);
  }

  async run() {
    await this.arm();
    await this.waitTrigger();
    clearInterval(this._feeTimer); clearInterval(this._warmTimer); clearInterval(this._gqlTimer);
    if (this.cfg.mode === "public") await this.firePublic(); else await this.fireSigned();
    if (this.cfg.dryRun) { this.log("DRY RUN — nothing broadcast."); return this.results; }
    const final = await this.track();
    for (const [addr, r] of Object.entries(final)) this.log(`${addr}: ${r.status}${r.hash ? " " + r.hash : ""}${r.error ? " — " + r.error : ""}`);
    return final;
  }
}
