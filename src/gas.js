// Gas policy: per-chain presets in the spirit of NullBot's Safe/Fast/Instant,
// plus a pre-signed RBF ladder — the same tx (same nonce) signed at rising gas
// levels BEFORE the drop opens, so "speeding up" at fire time costs zero
// signing latency: you just broadcast the next rung.
import { parseUnits } from "ethers";
import { withTimeout } from "./rpcPool.js";

export const GAS_PRESETS = {
  safe: { priorityMult: 1.0, label: "Safe" },
  fast: { priorityMult: 1.3, label: "Fast" },
  instant: { priorityMult: 1.8, label: "Instant" },
};

// Ladder rungs as multipliers on the preset's fees (rung 0 = the initial send).
export const LADDER_MULTS = [1.0, 1.25, 1.55, 1.95];

// Accepts a single provider or the pool's ranked provider list. With a
// list, each provider gets one bounded (4s) attempt in ranked order —
// the 2026-11-30 fix: a fee read against the single fastest provider
// used to kill arms when that endpoint stalled or rate-limited.
export async function currentFees(providerOrProviders) {
  const providers = Array.isArray(providerOrProviders) ? providerOrProviders : [providerOrProviders];
  let lastErr = null;
  for (const provider of providers.slice(0, 4)) {
    try {
      return await withTimeout((async () => {
        const block = await provider.getBlock("latest");
        const base = block.baseFeePerGas ?? parseUnits("20", "gwei");
        const fd = await provider.getFeeData();
        const priority = fd.maxPriorityFeePerGas ?? parseUnits("1.5", "gwei");
        return { base, priority };
      })(), 4000, "fee fetch");
    } catch (e) { lastErr = e; }
  }
  throw lastErr ?? new Error("fee fetch failed on all endpoints");
}

export function feesFor({ base, priority }, presetKey, rung = 0) {
  const preset = GAS_PRESETS[presetKey] || GAS_PRESETS.fast;
  const mult = preset.priorityMult * (LADDER_MULTS[rung] ?? 1);
  const maxPriorityFeePerGas = (priority * BigInt(Math.round(mult * 100))) / 100n;
  // Headroom so the tx stays valid as base fee rises over the next blocks.
  const maxFeePerGas = base * 2n + maxPriorityFeePerGas;
  return { maxFeePerGas, maxPriorityFeePerGas };
}
