// FAST TRANSFER CORE — built 2026-11-26 after a wallet-2→wallet-1 top-up
// took two attempts and ~25s. The old ad-hoc path was slow because it:
//   1. ranked all 12 RPCs serially through ethers before doing anything
//      (cold ranking ≈ 4s, one dead endpoint could drag it further),
//   2. read fees from whichever endpoint ranked fastest that minute — one
//      returned a nonsense 1.84 gwei maxFee against a 0.02 gwei base fee,
//   3. guessed a 21,000 gas limit — Robinhood Chain transfers actually
//      need ~24,345 intrinsic gas, so every endpoint rejected the tx.
// This module fixes all three and parallelises the rest:
//   - ranking comes from the on-disk cache when fresh (rankCached),
//   - ALL preflight reads (nonce, estimateGas, latest block, balance) go
//     out in ONE parallel batch to the fastest known endpoint,
//   - gas = max(chain floor, estimate × 1.25), never a blind guess,
//   - fees are sanity-clamped: priority can never exceed the base fee,
//   - broadcast is the usual 12-endpoint fan-out, and the receipt is
//     raced across the top-4 endpoints at 250ms polls (blocks are ~100–
//     250ms here, so confirmation is typically the first or second poll).
import { formatEther } from "ethers";

// Learned intrinsic-gas floors for a plain value transfer, by chainId.
// Robinhood (4663): estimateGas measured 24,345 on 2026-11-26 → floor 26k.
export const TRANSFER_GAS_FLOOR = { 4663: 26000n };
const DEFAULT_FLOOR = 21000n;

export function transferGasLimit(chainId, estimate) {
  const floor = TRANSFER_GAS_FLOOR[chainId] ?? DEFAULT_FLOOR;
  const buffered = (BigInt(estimate) * 125n) / 100n;
  return buffered > floor ? buffered : floor;
}

// Priority fees above the base fee are a bad read on every chain this bot
// runs (Robinhood base ≈ 0.02 gwei; a 1.84 gwei reading was one endpoint's
// garbage). Clamp priority to at most the base fee; maxFee keeps 2× headroom.
export function saneFees(base, priorityRaw) {
  const priority = priorityRaw > base ? base : priorityRaw;
  return { maxFeePerGas: base * 2n + priority, maxPriorityFeePerGas: priority };
}

export async function fastTransfer({ chain, pool, wallet, to, amountWei, dryRun = false, log = () => {} }) {
  const t = {};
  const t0 = performance.now();
  await pool.rankCached();
  t.rankMs = Math.round(performance.now() - t0);
  const from = wallet.address;
  const valueHex = "0x" + amountWei.toString(16);

  // ONE parallel preflight batch — nonce, gas estimate, base fee, balance,
  // priority fee — against the fastest endpoint, FAILING OVER to the next
  // ranked endpoints on any error (a single endpoint rate-limiting the
  // burst must not kill the transfer: observed 2026-11-26, official RPC
  // answered 429 to a second burst seconds after the first).
  const tp = performance.now();
  let batch = null, lastErr = null;
  for (const url of pool.rankedUrls.slice(0, 3)) {
    try {
      batch = await Promise.all([
        pool.rawPost(url, "eth_getTransactionCount", [from, "pending"]),
        pool.rawPost(url, "eth_estimateGas", [{ from, to, value: valueHex }]),
        pool.rawPost(url, "eth_getBlockByNumber", ["latest", false]),
        pool.rawPost(url, "eth_getBalance", [from, "latest"]),
        pool.rawPost(url, "eth_maxPriorityFeePerGas", []).catch(() => "0x0"),
      ]);
      t.preflightUrl = url;
      break;
    } catch (e) { lastErr = e; }
  }
  if (!batch) throw new Error(`Preflight failed on top-3 endpoints — ${lastErr?.message || lastErr}`);
  const [nonceHex, estHex, block, balHex, priorityHex] = batch;
  t.preflightMs = Math.round(performance.now() - tp);
  const nonce = parseInt(nonceHex, 16);
  const gasLimit = transferGasLimit(chain.chainId, BigInt(estHex));
  const base = BigInt(block.baseFeePerGas ?? "0x0");
  const fees = saneFees(base, BigInt(priorityHex || "0x0"));
  const balance = BigInt(balHex);
  const upfront = amountWei + gasLimit * fees.maxFeePerGas;
  if (balance < upfront) {
    throw new Error(`Insufficient funds: balance ${formatEther(balance)} ETH < amount + max gas ${formatEther(upfront)} ETH`);
  }

  const tx = {
    chainId: chain.chainId, to, value: amountWei, nonce, gasLimit, type: 2, ...fees,
  };
  const ts = performance.now();
  const signed = await wallet.signTransaction(tx);
  t.signMs = Math.round(performance.now() - ts);
  log(`transfer ${formatEther(amountWei)} ETH ${from} -> ${to} | nonce ${nonce} gas ${gasLimit} (est ${parseInt(estHex, 16)}) maxFee ${(Number(fees.maxFeePerGas) / 1e9).toFixed(4)} gwei`);
  if (dryRun) return { dryRun: true, tx, timings: t, totalMs: Math.round(performance.now() - t0) };

  const tb = performance.now();
  const hash = await pool.broadcastRaw(signed);
  t.broadcastMs = Math.round(performance.now() - tb);
  const rc = await pool.raceReceipt(hash);
  t.confirmMs = Math.round(performance.now() - tb);
  t.totalMs = Math.round(performance.now() - t0);
  if (!rc) return { hash, receipt: null, timings: t };
  return {
    hash,
    receipt: {
      status: parseInt(rc.status, 16),
      block: parseInt(rc.blockNumber, 16),
      gasUsed: BigInt(rc.gasUsed).toString(),
      feeEth: formatEther(BigInt(rc.gasUsed) * BigInt(rc.effectiveGasPrice ?? "0x0")),
    },
    timings: t,
  };
}
