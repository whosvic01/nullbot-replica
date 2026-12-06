# NullBot Replica — high-speed EVM mint engine

An original implementation of the NullBot foundation structure, built from
public specs (NullBot's published feature set + the open-source
ProjectOpenSea/seadrop contracts). NullBot itself is a hosted, closed-source
service — this is a functionally equivalent, self-hosted engine, not copied code.

## What NullBot is (researched 2026-11-24)

Hosted subscription toolkit by Null Labs Limited (nullbot.io): Telegram bot +
web dashboard, jobs run server-side. Modes: **Schedule Mint** (all wallets fire
the moment a phase opens; OpenSea allowlist eligibility pre-checked),
**Copy Mint**, **Mint Contract**. Chains: Ethereum, Base, Robinhood, Ink, Arc.
Wallets imported by private key, AES-256 encrypted at rest, decrypted in
memory only to sign. Gas presets Safe/Fast/Instant. Private node
infrastructure instead of public RPC traffic. Pricing Free → Prime
60 USDC/mo by wallet count.

## Architecture (this replica)

| Module | Role |
|---|---|
| `src/vault.js` | AES-256-GCM + scrypt encrypted wallet store; keys in memory only to sign |
| `src/rpcPool.js` | Latency-ranked RPC pool, keep-alive warm-up, **fan-out broadcast** (same signed tx to every endpoint + optional Flashbots relay; first accepted hash wins) |
| `src/nonce.js` | Nonces fetched once in preflight, incremented locally — none in the fire path |
| `src/gas.js` | Safe/Fast/Instant presets + **pre-signed RBF ladder** (same nonce at 1.0/1.25/1.55/1.95× gas) |
| `src/seadrop.js` | SeaDrop v1 `0x00005EA00Ac477B1030CE78506496e8C2dE24bf5`: `mintPublic` (FCFS), `mintAllowList` (GTD merkle), `mintSigned`, `getPublicDrop` on-chain price/timing reads |
| `src/contractMint.js` | Generic direct contract mints from an ABI fragment + args |
| `src/engine.js` | Job lifecycle: preflight → precise timestamp trigger → fan-out fire → ladder climb → receipt tracking |
| `src/cli.js` | Wallet + job commands |

## Why it's fast

Everything slow happens **before** the drop opens: RPC ranking, connection
warming, on-chain price reads, gas estimation, balance checks, nonce fetch,
calldata build, and signing of every tx (including ladder rungs). At the
trigger the only work left is broadcasting pre-signed raw transactions to all
endpoints simultaneously — the fire path is a single fan-out. Wallets still
pending after a few seconds get the next pre-signed ladder rung broadcast
instead of a re-sign.

Honest limits: no code can guarantee "5× faster" than another bot — real-world
speed is dominated by your RPC quality and network distance to sequencers/
validators. This engine removes every *local* source of latency; pair it with
private RPC endpoints near the chain's infrastructure (set `NBOT_RPC_ETH` /
`NBOT_RPC_BASE`) to realise the gains. Note also that modern OpenSea GTD
phases are often *signed* drops whose calldata is issued by OpenSea's backend
after a SIWE login — those cannot be constructed purely on-chain; merkle-proof
allowlist drops and all public/FCFS phases can.

## Usage

```bash
npm install
npm test                      # offline self-test (selectors, vault, pre-sign)

export NBOT_VAULT_PW='a strong password'
node src/cli.js wallet create            # or: wallet generate --n 10
NBOT_IMPORT_KEY=0x... node src/cli.js wallet import
node src/cli.js wallet list

node src/cli.js drop-info --chain ethereum --contract 0xNFT   # on-chain price/times

# FCFS public SeaDrop phase, fire at unix timestamp, 5 wallets, top gas preset
node src/cli.js mint seadrop-public --chain base --contract 0xNFT --qty 1 \
  --at 1795600000 --gas instant --wallets 5

# GTD allowlist (merkle): params.json = MintParams, proofs.json = { "0xWallet": ["0xproof", ...] }
node src/cli.js mint seadrop-allowlist --chain ethereum --contract 0xNFT --qty 1 \
  --params params.json --proofs proofs.json --at 1795600000

# Direct contract mint
node src/cli.js mint contract --chain ethereum --contract 0xNFT \
  --fragment "mint(uint256)" --args "[1]" --price 0.05 --qty 1
```

## Sign-in + phase eligibility

The engine signs in to OpenSea itself (SIWE, per OpenSea's official auth
docs) and detects which phases each wallet is eligible for, from three
sources merged in `src/eligibility.js`:

1. **On-chain** (no login): SeaDrop `getPublicDrop` (public phase price/
   window/cap) + `getAllowListMerkleRoot` (a merkle allowlist phase exists).
2. **OpenSea API** (`OPENSEA_API_KEY`): `GET /api/v2/drops/{slug}` —
   authoritative stage labels (GTD / FCFS / WL / Public), timing, price.
3. **OpenSea eligibility** (API key + wallet JWT): `GET
   /api/v2/drops/{slug}/eligibility` — OpenSea's own per-stage answer for the
   signed-in wallet; the only source that can confirm signed/GTD phases.

```bash
export OPENSEA_API_KEY=...            # free at opensea.io/settings/developer
node src/cli.js signin                # SIWE sign-in for all vault wallets
node src/cli.js phases --chain robinhood --contract 0xNFT --slug the-drop
node src/cli.js mint seadrop-allowlist ... --slug the-drop   # ineligible wallets are skipped automatically
```

Sign-in flow: `POST /auth/siwe/nonce` → sign the exact EIP-4361 message →
`POST /auth/siwe/verify` (session cookies) → `POST /auth/tokens` (scoped PAT,
`read:eligibility`) → `POST /auth/tokens/exchange` (wallet JWT, ~12h).
Sessions are stored AES-256-GCM encrypted with the vault password.

**Entitlement caveat (verified live 2026-11-24):** the SIWE handshake itself
works for any wallet, but OpenSea only lets *entitled* accounts create PATs —
a brand-new account gets `Requested scopes exceed account entitlement` for
every scope. Use the established account that owns your API key for
eligibility checks; the session is still stored when a PAT is refused.

### The web-session route (primary — no PAT, no API key)

`src/openseaWeb.js` signs in the way the opensea.io web app itself does:
SIWE at `opensea.io/__api/auth` (note: different statement text and a
trailing-slash URI vs the developer API) sets an `access_token` JWT cookie,
and the public GraphQL at `gql.opensea.io` answers everything:

- `MintModuleQuery` — stage labels/prices/windows, **no login at all**
- `DropEligibilityQuery` — per-stage `isEligible` for the signed-in wallet
  (the `connected-account-server-hint` cookie must be set before the nonce
  request, or eligibility comes back null)
- `MintActionTimelineQuery` — OpenSea **builds the mint tx** server-side;
  this is how signed/GTD calldata is obtained at mint time, and doubling as
  the authoritative eligibility probe (a built tx = eligible;
  `InsufficientFundError` = eligible but underfunded)

Queries are sent via APQ with the sha256 of our own query text, so
persisted-hash rotation on OpenSea redeploys cannot break them.
**Verified live 2026-11-24** against the OpenCatz drop on Robinhood Chain:
all 5 stages detected without login; a fresh throwaway wallet signed in and
got a correct authenticated eligibility answer (all signed stages: not
eligible; public stage: eligible, max 2).

## Race mode (speed is the objective)

`src/race.js` — built to win FCFS/GTD races against other bots. Doctrine:
**everything happens at arm time; the fire path contains zero checks** — no
balance checks, no eligibility checks, no gas estimation, no price reads.

- **ARM** (minutes before): RPC ranking + connection warming, OpenSea web
  sessions signed in and kept warm, nonces fetched, fee snapshots refreshing
  every 2s, and for public phases every tx **pre-signed including ladder
  rungs** (1.0/1.25/1.55/1.95× gas, same nonce).
- **FIRE** at `startTime − leadMs` (spin-lock trigger): public mode just
  broadcasts pre-signed raw txs to all endpoints at once, then escalates the
  ladder on a fixed schedule (+400/900/1600ms — same nonce, only one copy
  can land). Signed mode runs one independent pipeline per wallet: one
  OpenSea timeline query → sign with pre-fetched nonce + latest fee snapshot
  + fixed gas limit → fan-out broadcast. No wallet waits for another.
- **TRACK** (after the race): receipt polling and per-wallet latency
  telemetry (query / sign / broadcast ms).

```bash
node src/cli.js mint race-public --chain robinhood --contract 0xNFT --qty 1 --at <unix> --gas instant
node src/cli.js mint race-signed --chain robinhood --contract 0xNFT --slug the-drop --qty 1 --at <unix> --gas instant --lead 50
```

Rehearsed live 2026-11-24 (dry-run, OpenCatz on Robinhood): arm read the
real on-chain price (0.005 ETH), pre-signed 4 rungs, fire path cost 0ms
locally. Signed pipeline reached OpenSea's gating resolver and got its
structured `DropNotMintingError` for the sold-out drop in ~0.8s from this
VM — on a host with direct networking that single round-trip is the entire
fire-path latency before sign + broadcast.

## Safety

- Keys live only in `vault.json` (mode 0600, AES-256-GCM). Never commit it,
  never paste keys into chat or command lines.
- Test against free mints / testnets first. Preflight skips underfunded
  wallets, but a mis-set `--at`, quantity, or price is your responsibility —
  `drop-info` first, always.
- Minting bots may conflict with a marketplace's terms of service; direct
  contract/SeaDrop interaction is on-chain and permissionless, but know the
  rules of the venue you use.
