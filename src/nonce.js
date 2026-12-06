// Per-wallet nonce manager. Nonces are fetched ONCE during preflight (pending
// count) and then incremented locally — no nonce RPC call sits in the fire
// path, and multi-mint sequences from one wallet never collide.
//
// FAILOVER (2026-11-30): the constructor takes the pool's RANKED provider
// list (a single provider still works). init/resync try each provider in
// order with a 4s bound per attempt — previously the nonce fetch depended
// on the one fastest provider with no bound and no fallback, so a single
// stalled or rate-limited endpoint killed the arm.
import { withTimeout } from "./rpcPool.js";

const NONCE_TIMEOUT_MS = 4000;

export class NonceManager {
  constructor(providerOrProviders) {
    this.providers = Array.isArray(providerOrProviders) ? providerOrProviders : [providerOrProviders];
    this.next = new Map(); // address -> next nonce
  }

  async _fetchNonce(address) {
    let lastErr = null;
    for (const provider of this.providers.slice(0, 4)) {
      try {
        return await withTimeout(provider.getTransactionCount(address, "pending"), NONCE_TIMEOUT_MS, "nonce fetch");
      } catch (e) { lastErr = e; }
    }
    throw lastErr ?? new Error(`nonce fetch failed on all endpoints for ${address}`);
  }

  async init(addresses) {
    await Promise.all(
      addresses.map(async (a) => {
        this.next.set(a, await this._fetchNonce(a));
      })
    );
  }

  take(address) {
    const n = this.next.get(address);
    if (n === undefined) throw new Error(`Nonce not initialised for ${address}`);
    this.next.set(address, n + 1);
    return n;
  }

  async resync(address) {
    this.next.set(address, await this._fetchNonce(address));
  }
}
