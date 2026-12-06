// Mint job engine — the fire path is deliberately empty of slow work:
//   PREFLIGHT (seconds/minutes before): rank RPCs, warm connections, read the
//     drop on-chain, estimate gas once, check balances, fetch nonces, build
//     calldata, and PRE-SIGN every tx (plus its RBF ladder rungs).
//   TRIGGER: precise timestamp wait (spin-lock on the final stretch).
//   FIRE: fan-out broadcast of pre-signed raw txs from all wallets at once.
//   LADDER: wallets still pending after a delay get the next pre-signed rung
//     (same nonce, higher gas) broadcast — zero signing latency to speed up.
//   TRACK: poll receipts, report per-wallet results.
import { RpcPool } from "./rpcPool.js";
import { NonceManager } from "./nonce.js";
import { currentFees, feesFor } from "./gas.js";
import { buildPublicMint, buildAllowListMint, readPublicDrop } from "./seadrop.js";
import { buildContractMint } from "./contractMint.js";
import { OPENSEA_FEE_RECIPIENT } from "./config.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class MintJob {
  // config: {
  //   chain (config object), mode: 'seadrop-public'|'seadrop-allowlist'|'contract',
  //   nftContract, quantity, wallets: [ethers Wallet], startTime (unix sec, 0 = now),
  //   gasPreset: 'safe'|'fast'|'instant', fixedGasLimit?, feeRecipient?,
  //   allowlist: { mintParams, proof } (per-wallet proofs: { [address]: proof }),
  //   contract: { fragment, args, pricePerMint },
  //   ladder: bool, rungDelayMs, useRelays: bool, log: fn
  // }
  constructor(config) {
    this.cfg = config;
    this.log = config.log || ((...a) => console.log(...a));
    this.pool = new RpcPool(config.chain);
    this.results = new Map();
  }

  async buildCalldata(provider, wallet) {
    const c = this.cfg;
    if (c.mode === "seadrop-public") {
      const drop = await readPublicDrop(provider, c.chain.seadrop, c.nftContract);
      this.drop = drop;
      if (drop.restrictFeeRecipients) {
        const allowed = await (await import("./seadrop.js")).seadropContract(provider, c.chain.seadrop)
          .getAllowedFeeRecipients(c.nftContract);
        if (!allowed.map((a) => a.toLowerCase()).includes((c.feeRecipient || OPENSEA_FEE_RECIPIENT).toLowerCase()))
          throw new Error("Configured feeRecipient is not in the drop's allowed fee recipients");
      }
      return buildPublicMint({
        seadrop: c.chain.seadrop, nftContract: c.nftContract,
        feeRecipient: c.feeRecipient || OPENSEA_FEE_RECIPIENT,
        quantity: c.quantity, mintPrice: drop.mintPrice,
      });
    }
    if (c.mode === "seadrop-allowlist") {
      const perWallet = c.allowlist.proofs?.[wallet.address] || c.allowlist.proof;
      if (!perWallet) throw new Error(`No allowlist proof for ${wallet.address}`);
      return buildAllowListMint({
        seadrop: c.chain.seadrop, nftContract: c.nftContract,
        feeRecipient: c.feeRecipient || OPENSEA_FEE_RECIPIENT,
        quantity: c.quantity, mintParams: c.allowlist.mintParams, proof: perWallet,
      });
    }
    if (c.mode === "contract") {
      return buildContractMint({
        contract: c.nftContract, fragment: c.contract.fragment,
        args: c.contract.args, pricePerMint: c.contract.pricePerMint, quantity: c.quantity,
      });
    }
    throw new Error(`Unknown mode ${c.mode}`);
  }

  async preflight() {
    const c = this.cfg;
    const t0 = performance.now();
    const ranking = await this.pool.rank();
    this.log(`RPC ranking: ${ranking.map((r) => `${r.ms}ms ${r.url}`).join(" | ")}`);
    const provider = this.pool.fastest();
    await this.pool.warm();

    const nonces = new NonceManager(this.pool.ranked);
    await nonces.init(c.wallets.map((w) => w.address));
    const fees = await currentFees(this.pool.ranked);

    this.prepared = [];
    for (const wallet of c.wallets) {
      // OpenSea eligibility gate (allowlist jobs with --slug): a wallet
      // OpenSea says is NOT eligible never gets armed.
      if (c.eligibility && c.eligibility[wallet.address] === false) {
        this.log(`SKIP ${wallet.address}: not eligible for this phase (per OpenSea)`);
        this.results.set(wallet.address, { status: "skipped-ineligible" });
        continue;
      }
      const built = await this.buildCalldata(provider, wallet);
      // Gas: fixed override, else estimate ONCE per wallet shape in preflight.
      let gasLimit = c.fixedGasLimit;
      if (!gasLimit) {
        const est = await provider.estimateGas({ ...built, from: wallet.address });
        gasLimit = (est * 120n) / 100n;
      }
      const baseTx = {
        chainId: c.chain.chainId, to: built.to, data: built.data, value: built.value,
        nonce: nonces.take(wallet.address), gasLimit, type: 2,
      };
      // Balance pre-check (NullBot parity): skip underfunded wallets, never fire them.
      const balance = await provider.getBalance(wallet.address);
      const worstCost = built.value + gasLimit * feesFor(fees, c.gasPreset, 3).maxFeePerGas;
      if (balance < worstCost) {
        this.log(`SKIP ${wallet.address}: balance ${balance} < worst-case cost ${worstCost}`);
        this.results.set(wallet.address, { status: "skipped-underfunded" });
        continue;
      }
      // Pre-sign rung 0 and (optionally) the full ladder.
      const rungs = c.ladder ? [0, 1, 2, 3] : [0];
      const signed = [];
      for (const rung of rungs) {
        signed.push(await wallet.signTransaction({ ...baseTx, ...feesFor(fees, c.gasPreset, rung) }));
      }
      this.prepared.push({ wallet, signed, hash: null, rungUsed: 0 });
    }
    this.log(`Preflight done in ${Math.round(performance.now() - t0)}ms — ${this.prepared.length} wallet(s) armed`);
    return this.prepared.length;
  }

  async waitForTrigger() {
    const target = this.cfg.startTime;
    if (!target) return;
    // Sleep coarsely until 300ms out, then spin for sub-ms precision.
    for (;;) {
      const remainingMs = target * 1000 - Date.now();
      if (remainingMs <= 300) break;
      await sleep(Math.min(remainingMs - 300, 1000));
    }
    while (Date.now() < target * 1000) { /* spin */ }
  }

  async fire() {
    const t0 = performance.now();
    await Promise.all(
      this.prepared.map(async (p) => {
        try {
          p.hash = await this.pool.broadcastRaw(p.signed[0], { includeRelays: this.cfg.useRelays });
          p.firedAtMs = performance.now() - t0;
          this.results.set(p.wallet.address, { status: "broadcast", hash: p.hash, rung: 0 });
        } catch (e) {
          this.results.set(p.wallet.address, { status: "broadcast-failed", error: String(e.message || e) });
        }
      })
    );
    this.log(`All wallets fired within ${Math.round(performance.now() - t0)}ms`);
  }

  async climbLadder() {
    if (!this.cfg.ladder) return;
    const provider = this.pool.fastest();
    for (let rung = 1; rung <= 3; rung++) {
      await sleep(this.cfg.rungDelayMs || 4000);
      const pending = this.prepared.filter((p) => {
        const r = this.results.get(p.wallet.address);
        return r && r.status === "broadcast";
      });
      if (!pending.length) return;
      // Drop wallets that already have a receipt.
      const stillPending = [];
      for (const p of pending) {
        const rc = await provider.getTransactionReceipt(p.hash).catch(() => null);
        if (rc) this.results.set(p.wallet.address, { status: rc.status ? "minted" : "reverted", hash: p.hash, rung: p.rungUsed });
        else stillPending.push(p);
      }
      await Promise.all(
        stillPending.map(async (p) => {
          try {
            p.hash = await this.pool.broadcastRaw(p.signed[rung], { includeRelays: this.cfg.useRelays });
            p.rungUsed = rung;
            this.results.set(p.wallet.address, { status: "broadcast", hash: p.hash, rung });
          } catch { /* keep previous rung state */ }
        })
      );
      if (stillPending.length) this.log(`Ladder rung ${rung} broadcast for ${stillPending.length} wallet(s)`);
    }
  }

  async track(timeoutMs = 120000) {
    const provider = this.pool.fastest();
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let open = 0;
      for (const p of this.prepared) {
        const r = this.results.get(p.wallet.address);
        if (!r || r.status !== "broadcast") continue;
        const rc = await provider.getTransactionReceipt(p.hash).catch(() => null);
        if (rc) this.results.set(p.wallet.address, { status: rc.status ? "minted" : "reverted", hash: p.hash, rung: p.rungUsed, block: rc.blockNumber });
        else open++;
      }
      if (!open || Date.now() > deadline) break;
      await sleep(1500);
    }
    return Object.fromEntries(this.results);
  }

  async run() {
    const armed = await this.preflight();
    if (!armed) { this.log("No wallets armed — nothing to fire."); return this.results; }
    await this.waitForTrigger();
    await this.fire();
    await this.climbLadder();
    const final = await this.track();
    for (const [addr, r] of Object.entries(final)) this.log(`${addr}: ${r.status}${r.hash ? " " + r.hash : ""}`);
    return final;
  }
}
