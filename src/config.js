// Chain + RPC configuration. Speed comes from PRIVATE endpoints — add your own
// (Alchemy/Infura/QuickNode/dedicated node, or a paid fast RPC) at the FRONT of
// each pool. Public endpoints are fallbacks only; they are rate-limited and slow
// under drop load. Override at runtime with env: NBOT_RPC_ETH, NBOT_RPC_BASE
// (comma-separated URLs, prepended to the pool).

export const SEADROP_V1 = "0x00005EA00Ac477B1030CE78506496e8C2dE24bf5";
// OpenSea's common fee recipient (must be used when a drop restricts fee recipients).
export const OPENSEA_FEE_RECIPIENT = "0x0000a26b00c1F0DF003000390027140000fAa719";

const envRpc = (name) =>
  (process.env[name] || "").split(",").map((s) => s.trim()).filter(Boolean);

export const CHAINS = {
  ethereum: {
    chainId: 1,
    name: "Ethereum",
    currency: "ETH",
    seadrop: SEADROP_V1,
    rpcs: [
      ...envRpc("NBOT_RPC_ETH"),
      // Fan-out pool — every endpoint below was verified live on 2026-11-27
      // against publicnode: identical hash at fixed block 26506794.
      // Rejected after testing: llamarpc (connection aborted / 525),
      // ankr (API key required), cloudflare-eth (method errors),
      // blockpi (503), merkle (403), 1rpc (no response), gateway.fm (402),
      // zan (403), subquery (TLS failure). The pool re-ranks by latency at
      // ARM, so order here is only the starting order.
      "https://ethereum-rpc.publicnode.com",
      "https://eth.drpc.org",
      "https://mainnet.gateway.tenderly.co",
      "https://eth-pokt.nodies.app",
      // blastapi was here until the 2026-12-02 audit: dead (no answer on
      // rank probe or reads). Replaced with ZAN, verified live same day
      // (eth_blockNumber at chain head). 1rpc.io rejected in that audit:
      // answers eth_chainId but its reads are usage-limited.
      "https://api.zan.top/eth-mainnet",
      "https://rpc.mevblocker.io",
      // Batch 2 (two runs, fixed blocks 26506871 / 26506805, same day):
      // the bloXroute gateways verified fast in the final run and are kept.
      // OnFinality verified once but stalled ~41s on a latency probe during
      // the 1,000-wallet gamma simulation (2026-11-27) — pruned: a speed
      // pool has no room for a 41s endpoint.
      // Flashbots RPC verified both runs but is slow on reads (~7–27s) —
      // it stays relay-only below. Rejected both runs: nodereal demo key
      // (404 once, verified once — too unstable), omniatech, payload.de,
      // ava.do.
      // eth.rpc.blxrbdn.com was here until the 2026-12-02 audit: dead
      // (no answer). Replaced with Tenderly's public gateway, verified
      // live same day (eth_blockNumber at chain head).
      "https://gateway.tenderly.co/public/mainnet",
      "https://uk.rpc.blxrbdn.com",
    ],
    // Optional private relay for MEV-protected broadcast (Flashbots Protect).
    relays: ["https://rpc.flashbots.net"],
  },
  base: {
    chainId: 8453,
    name: "Base",
    currency: "ETH",
    seadrop: SEADROP_V1,
    rpcs: [
      ...envRpc("NBOT_RPC_BASE"),
      "https://mainnet.base.org",
      "https://base.llamarpc.com",
      "https://base-rpc.publicnode.com",
    ],
    relays: [],
  },
  ink: {
    chainId: 57073,
    name: "Ink",
    currency: "ETH",
    seadrop: SEADROP_V1,
    rpcs: [...envRpc("NBOT_RPC_INK"), "https://rpc-gel.inkonchain.com"],
    relays: [],
  },
  arbitrum: {
    chainId: 42161,
    name: "Arbitrum",
    currency: "ETH",
    seadrop: SEADROP_V1,
    rpcs: [
      ...envRpc("NBOT_RPC_ARB"),
      "https://arb1.arbitrum.io/rpc",
      "https://arbitrum.llamarpc.com",
    ],
    relays: [],
  },
  // Robinhood Chain — Arbitrum Orbit L2, ETH gas. Chain IDs and SeaDrop
  // deployment verified live on-chain 2026-11-24 (eth_chainId + eth_getCode
  // at the standard SeaDrop address on both networks). Public RPCs are
  // rate-limited; for drops prepend an Alchemy endpoint via NBOT_RPC_RH:
  // https://robinhood-mainnet.g.alchemy.com/v2/<KEY>
  robinhood: {
    chainId: 4663,
    name: "Robinhood Chain",
    currency: "ETH",
    seadrop: SEADROP_V1,
    rpcs: [
      ...envRpc("NBOT_RPC_RH"),
      "https://rpc.mainnet.chain.robinhood.com",
      // Fan-out pool — every endpoint below was verified live on 2026-11-26
      // against the official RPC: identical hash at fixed block heights
      // (123597000 / 123598000), identical W2 balance and pending nonce.
      // Rejected after testing: thirdweb (timeout), ankr (API key required),
      // onfinality (rate-limited / wrong network), routeme (capacity
      // exhausted), nodeflare (403), lb.drpc demo key (invalid).
      "https://robinhood-rpc.publicnode.com",
      "https://robinhood.drpc.org",
      "https://robinhood-mainnet.drpc.org",
      "https://rpc-robinhood.blockmachine.io",
      "https://robinhood.rpc.blxrbdn.com",
      "https://robinhood.api.pocket.network",
      "https://rpc-robinhood.globalstake.io",
      "https://robinhood-mainnet.gateway.tatum.io",
      "https://robinhood.rpc.sentio.xyz",
      "https://rpc.degenprotocol.io/robinhood",
      "https://robinhood.daybreak-rpc.network",
    ],
    relays: [],
    // Direct sequencer submission (2026-11-30, after the HoodGremlin
    // loss): this endpoint takes eth_sendRawTransaction ONLY (reads are
    // rejected, "method does not exist") and puts the tx straight into
    // the chain's FCFS sequencer queue — no RPC intermediary hop.
    // Verified live 2026-11-30: garbage tx answered with a sequencer RLP
    // decode error; a real signed tx was accepted in 303ms and included
    // with status 1. broadcastRaw posts here FIRST, outside the fan-out
    // semaphore, and the arm probes it to set the submission lead.
    sequencer: "https://sequencer.mainnet.chain.robinhood.com",
  },
  robinhoodTestnet: {
    chainId: 46630,
    name: "Robinhood Chain Testnet",
    currency: "ETH",
    seadrop: SEADROP_V1,
    rpcs: [
      ...envRpc("NBOT_RPC_RH_TESTNET"),
      "https://rpc.testnet.chain.robinhood.com",
    ],
    relays: [],
  },
};

export function getChain(key) {
  const c = CHAINS[key];
  if (!c) throw new Error(`Unknown chain "${key}". Known: ${Object.keys(CHAINS).join(", ")}`);
  return c;
}
