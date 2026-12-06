// RPC pool: latency-ranked endpoints, keep-alive pre-warming, and fan-out
// broadcast — the signed raw tx is POSTed to EVERY endpoint (plus relays) at
// once and the first accepted hash wins. This is the single biggest latency
// win versus a one-RPC bot: no sequential retries in the fire path.
//
// SPEED UPGRADES (2026-11-26, after the slow wallet-2→wallet-1 transfer):
//  - rank() times endpoints with raw fetch + a hard 6s per-endpoint
//    timeout instead of ethers getBlockNumber() — cold ranking of 12
//    endpoints used to take ~4s+ and one dead endpoint could drag it out.
//    (6s, not less: cold TLS through the egress proxy measured 1.5–3.4s
//    per endpoint on 2026-11-26; a 2.5s timeout once ranked ALL 12 as
//    dead and wrote an empty ranking cache.)
//  - rank() persists the result to rpc-rank-cache-<chainId>.json (per-chain
//    since the 2026-11-27 dual-chain test); rankCached() lets
//    short-lived commands (transfers) reuse a fresh ranking (<10 min old)
//    and skip the network round entirely.
//  - warm() uses raw posts too (same connections the broadcast path uses).
import { JsonRpcProvider } from "ethers";
import { readFileSync, writeFileSync } from "node:fs";

// One long-lived dispatcher for ALL fetch traffic in this process (RPC
// posts + OpenSea GraphQL alike). Connections through the egress proxy
// are expensive to open (CONNECT + intercepted TLS, 1.5–3.4s cold), and
// Node's default fetch pooling idles sockets out within seconds — so at
// the Mopes open the "warm" broadcast still paid fresh connection setup
// and took 7.3s. This agent keeps sockets alive for minutes, caps the
// connect time so a dead route fails fast, and reads the proxy from the
// environment like the rest of the stack. Guarded: if undici is missing,
// default pooling applies and nothing breaks.
// TWIN DISPATCHER (2026-11-30 upgrade, Houdini-approved after the netlab
// simulations in netlab/RESULTS.md): a SECOND, independent agent with its
// own socket pools. broadcastRaw sends one identical copy of rung 0 through
// it +25ms after the main wave, to the top-3 ranked endpoints. Same signed
// tx = same hash, so the twin is free insurance against a per-connection
// stall (lost tail segment, hung socket) on the primary copy — and because
// its sockets are separate, fire traffic on it can never queue behind
// reads/receipt polls on the main pool. Twin requests MUST use undici's own
// fetch: Node's built-in fetch rejects this package's dispatchers
// ("invalid onRequestStart method"). If undici is unavailable the twin is
// simply disabled and the bot behaves exactly as before. Disable at runtime
// with --twin off (RaceJob cfg.twin / pool.twinEnabled).
let undiciFetch = null;
let twinDispatcher = null;
try {
  const u = await import("undici");
  const agentOpts = {
    keepAliveTimeout: 60_000,
    keepAliveMaxTimeout: 600_000,
    connect: { timeout: 5_000 },
    headersTimeout: 30_000,
    bodyTimeout: 30_000,
  };
  u.setGlobalDispatcher(new u.EnvHttpProxyAgent({ ...agentOpts }));
  undiciFetch = u.fetch;
  twinDispatcher = new u.EnvHttpProxyAgent({ ...agentOpts });
} catch { /* default fetch pooling; twin disabled */ }

// Per-chain rank cache files (2026-11-27 dual-chain test): a single shared
// cache meant a Robinhood ranking and an Ethereum ranking overwrote each
// other — the chainId guard forced a re-rank, never a wrong-chain read,
// but per-chain files remove the interference entirely.
const rankCachePath = (chainId) => new URL(`../rpc-rank-cache-${chainId}.json`, import.meta.url).pathname;
const RANK_TIMEOUT_MS = 6000;

// Bound any single RPC-dependent promise. Ethers provider calls carry a
// 300s internal fuse, so a single stalled endpoint can hang an arm for
// five minutes unless the caller bounds it — and an unbounded call that
// eventually throws gives the caller no chance to fail over. Every
// arm-critical read in the bot goes through this (2026-11-30 fix: arms
// died at HoodGremlin when the single fastest provider stalled /
// rate-limited and nonce + fee reads had neither a bound nor a fallback).
export function withTimeout(promise, ms, label = "rpc call") {
  let timer;
  const bound = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, bound]).finally(() => clearTimeout(timer));
}

export class RpcPool {
  static MAX_POSTS = 16; // see the egress-proxy note in the constructor

  constructor(chain) {
    this.chain = chain;
    this.urls = [...chain.rpcs];
    this.relays = [...(chain.relays || [])];
    this.providers = this.urls.map(
      // batchMaxCount: 1 is LOAD-BEARING (found by the 2026-11-26 GTD race
      // simulation): ethers batches concurrent calls into one JSON-RPC
      // batch request, and Tatum's free tier rejects batches with HTTP
      // 402 — when Tatum ranked fastest, arm() died on the batched nonce
      // fetch. Single calls work on every endpoint in the pool.
      (u) => new JsonRpcProvider(u, chain.chainId, { staticNetwork: true, batchMaxCount: 1 })
    );
    this.ranked = [...this.providers]; // re-sorted by rank()
    this.rankedUrls = [...this.urls];
    // Egress-proxy concurrency cap (2026-11-27, from the 1,000-wallet
    // gamma simulations): this VM's egress proxy collapses under mass
    // concurrency — at 24-48 simultaneous POSTs, per-request latency
    // ballooned to a uniform ~5s and then to 15s timeouts, while <=16
    // concurrent posts stay in the ~100-200ms class. The semaphore queues
    // excess posts locally (microseconds) instead of letting them pile
    // into the proxy (seconds). All pool traffic (rank, warm, reads,
    // broadcasts) flows through rawPost, so one cap protects everything.
    this._inFlight = 0;
    this._waiters = [];
    // Twin race master switch (2026-11-30 upgrade). RaceJob sets this from
    // cfg.twin (--twin off); other callers get the twin by default. The
    // twin path also requires the module-level twinDispatcher to exist.
    this.twinEnabled = true;
    this.twinDelayMs = 25;
    this.twinTop = 3;
    // Direct sequencer (2026-11-30, after the HoodGremlin loss): chains
    // that publish one (Robinhood) get a first-class, ungated submission
    // path in broadcastRaw — the sequencer IS the FCFS queue, and every
    // RPC copy still has to be forwarded there, paying a hop.
    this.sequencer = chain.sequencer || null;
    // Hedge-wave delays for broadcastRaw; RaceJob compresses these for
    // contested opens (--contested).
    this.hedgeDelaysMs = [350, 900];
  }

  async _acquirePost() {
    if (this._inFlight < RpcPool.MAX_POSTS) { this._inFlight++; return; }
    await new Promise((r) => this._waiters.push(r));
    this._inFlight++;
  }

  _releasePost() {
    this._inFlight--;
    const next = this._waiters.shift();
    if (next) next();
  }

  fastest() {
    return this.ranked[0];
  }

  fastestUrl() {
    return this.rankedUrls[0];
  }

  async _timeUrl(url) {
    const t0 = performance.now();
    try {
      await this.rawPost(url, "eth_blockNumber", [], RANK_TIMEOUT_MS);
      return { url, ms: performance.now() - t0 };
    } catch {
      return { url, ms: Infinity };
    }
  }

  _applyOrder(timed) {
    timed.sort((a, b) => a.ms - b.ms);
    const byUrl = new Map(this.urls.map((u, i) => [u, this.providers[i]]));
    this.rankedUrls = timed.map((t) => t.url);
    this.ranked = timed.map((t) => byUrl.get(t.url));
    return timed.map((t) => ({ url: t.url, ms: Math.round(t.ms) }));
  }

  // Run fn(provider) against the ranked providers in order, each attempt
  // bounded by timeoutMs, until one succeeds. This is THE fix for the
  // 2026-11-30 arm deaths: nonce, fee and drop reads used to depend on
  // the single fastest provider, so one stalled or rate-limited endpoint
  // (HTTP 429 -> ethers "exceeded maximum retry limit", or a silent stall
  // -> ethers TIMEOUT) killed the whole arm while eleven healthy
  // endpoints sat unused. Tries the top `tries` providers before giving
  // up with the last error.
  async callWithFailover(fn, { tries = 4, timeoutMs = 4000, label = "rpc call" } = {}) {
    let lastErr = null;
    const candidates = this.ranked.slice(0, Math.max(1, tries));
    for (const provider of candidates) {
      try {
        return await withTimeout(fn(provider), timeoutMs, label);
      } catch (e) { lastErr = e; }
    }
    throw lastErr ?? new Error(`${label} failed on all endpoints`);
  }

  // Time eth_blockNumber on every endpoint (raw, timeout-bounded);
  // fastest first afterwards. Persists the ranking for rankCached().
  // If fewer than 3 endpoints answer, the failed ones are re-probed once
  // after a short pause (2026-11-30: a burst-degraded egress path once
  // ranked ALL 12 endpoints dead — "fastest RPC Infinityms" — and the
  // arm marched on into single-provider reads against a garbage order).
  async rank() {
    let timed = await Promise.all(this.urls.map((u) => this._timeUrl(u)));
    if (timed.filter((t) => Number.isFinite(t.ms)).length < 3) {
      await new Promise((r) => setTimeout(r, 800));
      const retried = await Promise.all(timed.map(async (t) => {
        if (Number.isFinite(t.ms)) return t;
        const again = await this._timeUrl(t.url);
        return again.ms < t.ms ? again : t;
      }));
      timed = retried;
    }
    const out = this._applyOrder(timed);
    try {
      writeFileSync(rankCachePath(this.chain.chainId), JSON.stringify({
        chainId: this.chain.chainId, at: Date.now(),
        ranking: out.filter((r) => Number.isFinite(r.ms)),
      }), { mode: 0o600 });
    } catch { /* cache is an optimisation, never fatal */ }
    return out;
  }

  // Reuse a fresh persisted ranking when available (default <10 min old);
  // falls back to a live rank(). Returns the ranking either way.
  async rankCached(maxAgeMs = 600_000) {
    try {
      const c = JSON.parse(readFileSync(rankCachePath(this.chain.chainId), "utf8"));
      if (c.chainId === this.chain.chainId && Date.now() - c.at < maxAgeMs
          && Array.isArray(c.ranking) && c.ranking.length) {
        const known = c.ranking.filter((r) => this.urls.includes(r.url));
        const rest = this.urls.filter((u) => !known.some((r) => r.url === u))
          .map((url) => ({ url, ms: 9_999 }));
        if (known.length) return this._applyOrder([...known, ...rest]);
      }
    } catch { /* no usable cache — rank live */ }
    return this.rank();
  }

  // Warm keep-alive connections so the fire moment pays no TLS/TCP setup.
  // Also warms the TWIN dispatcher's sockets (2026-11-30): a twin copy that
  // has to open its own connection at T+25ms would arrive later than the
  // primary it is meant to insure. Pass { twin: false } for the legacy
  // main-only warm (used when the arm heartbeat is switched off).
  async warm({ twin = true } = {}) {
    // Phased (2026-11-30): main-pool warm first, twin warm after, and the
    // twin only warms the top-6 ranked URLs — it only ever sends to the
    // top-3 at fire time. The old shape fired 24 posts in one instant
    // burst (12 main + 12 twin), exactly the concurrency pattern the
    // egress proxy degrades under; phasing halves the peak.
    await Promise.allSettled(this.urls.map((u) => this.rawPost(u, "eth_blockNumber", [], RANK_TIMEOUT_MS)));
    // Sequencer connection warm (2026-11-30): a garbage raw tx still
    // completes the full CONNECT+TLS+POST round trip — the sequencer
    // answers with an RLP decode error, which allSettled swallows — so
    // the fire's sequencer post pays zero connection setup.
    if (this.sequencer) {
      await Promise.allSettled([this._seqPost("eth_sendRawTransaction", ["0x00"], RANK_TIMEOUT_MS)]);
    }
    if (twin && this.twinEnabled && twinDispatcher) {
      const twinUrls = (this.rankedUrls.length ? this.rankedUrls : this.urls).slice(0, 6);
      await Promise.allSettled(twinUrls.map((u) => this._twinPost(u, "eth_blockNumber", [], RANK_TIMEOUT_MS)));
    }
  }

  // One JSON-RPC post through the TWIN dispatcher. Deliberately NOT gated
  // by the MAX_POSTS semaphore: the twin's whole purpose is to never queue
  // behind main-pool traffic. Its volume is bounded by design (top-3
  // endpoints, rung 0 only, plus warm/heartbeat touches).
  async _twinPost(url, method, params, timeoutMs = 10000) {
    const res = await undiciFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      dispatcher: twinDispatcher,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = await res.json();
    if (json.error) throw new Error(json.error.message || "rpc error");
    return json.result;
  }

  // One post to the chain's sequencer endpoint. Deliberately NOT gated
  // by the MAX_POSTS semaphore — the fire's first copy must never queue
  // behind fan-out posts. Rides the twin dispatcher (independent
  // sockets) when undici is available, else the main fetch.
  async _seqPost(method, params, timeoutMs = 10000) {
    if (!this.sequencer) throw new Error("no sequencer configured for this chain");
    if (undiciFetch && twinDispatcher) {
      const res = await undiciFetch(this.sequencer, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        dispatcher: twinDispatcher,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const json = await res.json();
      if (json.error) throw new Error(json.error.message || "sequencer error");
      return json.result;
    }
    const res = await fetch(this.sequencer, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = await res.json();
    if (json.error) throw new Error(json.error.message || "sequencer error");
    return json.result;
  }

  // Send a signed tx straight to the sequencer; resolves { hash, ms }
  // where ms is the acceptance round-trip — the number the submission
  // lead is calibrated from.
  async sendToSequencer(signedTx) {
    const t0 = performance.now();
    const hash = await this._seqPost("eth_sendRawTransaction", [signedTx]);
    if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error("sequencer returned no hash");
    return { hash, ms: Math.round(performance.now() - t0) };
  }

  async rawPost(url, method, params, timeoutMs = 10000) {
    await this._acquirePost();
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const json = await res.json();
      if (json.error) throw new Error(json.error.message || "rpc error");
      return json.result;
    } finally {
      this._releasePost();
    }
  }

  // Fan-out broadcast of a pre-signed tx, with HEDGED WAVES (2026-11-26):
  // wave 0 posts to every endpoint at once; if nothing has accepted
  // within 350ms, wave 1 re-posts to the top-4 ranked endpoints, and
  // wave 2 repeats at +900ms. At the Mopes open a single wave took 7.3s
  // to get one acceptance through the congestion — hedged re-posts on
  // already-warm connections give stalled requests fresh chances without
  // waiting for the slowest socket. Same signed tx everywhere = same
  // hash, so duplicates are harmless. Resolves on the first acceptance;
  // rejects only after the final wave has fully drained.
  // TWIN WAVE (2026-11-30 upgrade): at +twinDelayMs (25ms), one identical
  // copy goes to the top-twinTop ranked endpoints through the twin
  // dispatcher. It is NOT counted as a hedge wave for rejection purposes —
  // maybeReject still waits for the three main waves to drain — but its
  // attempts share the inFlight counter, so a late twin acceptance can
  // still win after the main waves have fired. Disable per-call with
  // { twin: false } or globally via pool.twinEnabled (--twin off).
  async broadcastRaw(signedTx, { includeRelays = false, twin = this.twinEnabled } = {}) {
    const targets = includeRelays ? [...this.urls, ...this.relays] : [...this.urls];
    const hedgeUrls = this.rankedUrls.slice(0, 4);
    return await new Promise((resolve, reject) => {
      let settled = false, inFlight = 0, wavesFired = 0;
      const errors = [];
      const timers = [];
      const done = (hash) => {
        if (settled) return;
        settled = true;
        timers.forEach(clearTimeout);
        resolve(hash);
      };
      const maybeReject = () => {
        if (!settled && wavesFired === 3 && inFlight === 0) {
          settled = true;
          reject(new Error("All endpoints rejected tx — " + errors.join(" | ")));
        }
      };
      const attempt = (url, postFn = null) => {
        inFlight++;
        const post = postFn || ((u, m, p) => this.rawPost(u, m, p));
        post(url, "eth_sendRawTransaction", [signedTx]).then(
          (hash) => {
            inFlight--;
            // Only a real 32-byte hash is an acceptance (2026-11-27
            // dual-chain test): some endpoints answer a tx they won't
            // take with a null result in ~90ms — counting that as the
            // winning acceptance would hand receipt tracking a null
            // hash mid-fire. Treat it as a soft rejection and let the
            // hedged waves continue.
            if (typeof hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(hash)) done(hash);
            else { errors.push(`${url}: null/invalid result`); maybeReject(); }
          },
          (err) => { inFlight--; errors.push(`${url}: ${err.message || err}`); maybeReject(); }
        );
      };
      const wave = (urls) => { wavesFired++; urls.forEach((u) => attempt(u)); };
      // SEQUENCER FIRST (2026-11-30): on an Orbit chain the sequencer is
      // the FCFS queue itself — post the direct copy BEFORE the fan-out
      // wave, ungated, and re-post it with each hedge wave.
      const seqAttempt = () => { if (this.sequencer) attempt(this.sequencer, (u, m, p) => this._seqPost(m, p)); };
      seqAttempt();
      wave(targets);
      if (twin && twinDispatcher) {
        const twinUrls = this.rankedUrls.slice(0, this.twinTop);
        const twinPost = (u, m, p) => this._twinPost(u, m, p);
        timers.push(setTimeout(() => { if (!settled) twinUrls.forEach((u) => attempt(u, twinPost)); }, this.twinDelayMs));
      }
      const [h1, h2] = this.hedgeDelaysMs;
      timers.push(setTimeout(() => { if (!settled) { seqAttempt(); wave(hedgeUrls); } else wavesFired = 3; }, h1));
      timers.push(setTimeout(() => { if (!settled) { seqAttempt(); wave(hedgeUrls); } else wavesFired = 3; }, h2));
    });
  }

  // Race a receipt lookup across the fastest few endpoints, polling fast
  // (default 250ms — this chain produces blocks in ~100–250ms). Resolves
  // with the first receipt any endpoint returns, or null on timeout.
  async raceReceipt(hash, { timeoutMs = 30_000, pollMs = 250, endpoints = 4 } = {}) {
    const urls = this.rankedUrls.slice(0, endpoints);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = await Promise.all(urls.map(async (u) => {
        try { return await this.rawPost(u, "eth_getTransactionReceipt", [hash], 4000); }
        catch { return null; }
      }));
      const rc = found.find(Boolean);
      if (rc) return rc;
      if (Date.now() >= deadline) return null;
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
}
