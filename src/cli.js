#!/usr/bin/env node
// nbot CLI — wallet vault management + mint jobs.
// Private keys are ONLY ever read from env (NBOT_IMPORT_KEY) or generated
// locally; they are never accepted as command-line arguments (shell history).
import { readFileSync } from "node:fs";
import { Wallet, parseEther } from "ethers";
import { getChain } from "./config.js";
import {
  vaultExists, createVault, unlockVault, addWallet, listAddresses, vaultPassword,
} from "./vault.js";
import { readPublicDrop } from "./seadrop.js";
import { RpcPool } from "./rpcPool.js";
import { MintJob } from "./engine.js";
import { signIn, getSession } from "./opensea.js";
import { detectPhases, onChainPhases } from "./eligibility.js";
import { resolveCollectionByContract, getStagesWeb } from "./openseaWeb.js";

function flags(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) out[argv[i].slice(2)] = argv[++i];
    else out._.push(argv[i]);
  }
  return out;
}

const [cmd, ...afterCmd] = process.argv.slice(2);
let sub, rest;
if (afterCmd[0] && !afterCmd[0].startsWith("--")) { sub = afterCmd[0]; rest = afterCmd.slice(1); }
else { sub = undefined; rest = afterCmd; }
const f = flags(rest);

async function main() {
  if (cmd === "wallet") {
    const pw = vaultPassword();
    if (sub === "create") {
      if (vaultExists()) throw new Error("Vault already exists");
      const w = Wallet.createRandom();
      createVault(pw, [w.privateKey]);
      console.log("Vault created. Wallet:", w.address);
    } else if (sub === "generate") {
      const n = Number(f.n || 1);
      for (let i = 0; i < n; i++) console.log("Added:", addWallet(pw, Wallet.createRandom().privateKey));
    } else if (sub === "import") {
      const key = process.env.NBOT_IMPORT_KEY;
      if (!key) throw new Error("Set NBOT_IMPORT_KEY env var with the key to import");
      console.log("Imported:", vaultExists() ? addWallet(pw, key) : createVault(pw, [key])[0]);
    } else if (sub === "list") {
      listAddresses().forEach((a, i) => console.log(`${i + 1}. ${a}`));
    } else throw new Error("wallet subcommands: create | generate --n N | import | list");
    return;
  }

  if (cmd === "transfer") {
    // Fast core transfer: cached ranking, parallel preflight, estimated
    // gas with chain floors, sanity-clamped fees, fan-out broadcast and a
    // raced receipt. --from selects the vault wallet by address.
    const pw = vaultPassword();
    const chain = getChain(f.chain || "ethereum");
    const wallets = unlockVault(pw);
    const from = f.from
      ? wallets.find((w) => w.address.toLowerCase() === String(f.from).toLowerCase())
      : wallets[0];
    if (!from) throw new Error(`--from ${f.from} is not in the vault`);
    if (!f.to) throw new Error("--to <address> is required");
    if (!f.amount) throw new Error("--amount <ETH> is required");
    const { fastTransfer } = await import("./transfer.js");
    const pool = new RpcPool(chain);
    const res = await fastTransfer({
      chain, pool, wallet: from, to: f.to, amountWei: parseEther(String(f.amount)),
      dryRun: f.dryrun === "on", log: (...a) => console.log(...a),
    });
    console.log(JSON.stringify(res, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
    return;
  }

  if (cmd === "signin") {
    const pw = vaultPassword();
    let wallets = unlockVault(pw);
    if (f.wallet) wallets = [wallets[Number(f.wallet) - 1]];
    const { getWebCookies } = await import("./openseaWeb.js");
    for (const w of wallets) {
      // Web session: works for every wallet, no entitlement needed.
      await getWebCookies(w, pw);
      console.log(`Web session OK: ${w.address}`);
      // Developer-API PAT: only for OpenSea-entitled accounts; report, don't fail.
      try {
        const r = await signIn(w, pw);
        console.log(`  API session OK: JWT until ${r.jwtExp ? new Date(r.jwtExp).toISOString() : "n/a"}`);
      } catch (e) {
        console.log(`  API session skipped: ${String(e.message).slice(0, 140)}`);
      }
    }
    return;
  }

  if (cmd === "phases") {
    const chain = getChain(f.chain || "ethereum");
    const pool = new RpcPool(chain);
    await pool.rank();
    let slug = f.slug;
    if (!slug && f.contract) {
      const col = await resolveCollectionByContract(f.chain || "ethereum", f.contract).catch(() => null);
      if (col) { slug = col.slug; console.log(`Resolved contract → OpenSea slug: ${slug} (${col.name || "unnamed"})`); }
    }
    let wallets = [];
    if (slug) { const pw = vaultPassword(); wallets = unlockVault(pw); var pwRef = pw; }
    const report = await detectPhases({
      pool, chain, nftContract: f.contract, slug, password: pwRef, wallets,
    });
    const oc = report.onChain;
    console.log("On-chain (SeaDrop):");
    console.log("  public phase:", oc.publicDrop
      ? `price ${oc.publicDrop.mintPrice} wei, max/wallet ${oc.publicDrop.maxPerWallet}, ${new Date(oc.publicDrop.startTime * 1000).toISOString()} → ${new Date(oc.publicDrop.endTime * 1000).toISOString()}`
      : "none found");
    console.log("  merkle allowlist phase on-chain:", oc.hasAllowList ? "YES" : "no");
    if (report.stages.length) {
      console.log("OpenSea stages:");
      report.stages.forEach((s) => console.log(`  [${s.index}] ${s.label} — starts ${s.startTime || "?"}, max/wallet ${s.maxPerWallet ?? "?"}, price ${s.priceWei ?? "?"}`));
    } else if (report.stagesError) console.log("OpenSea stages: unavailable —", report.stagesError);
    for (const [addr, list] of Object.entries(report.eligibility)) {
      console.log(`Eligibility ${addr}:`);
      list.forEach((e) => console.log(`  ${e.label}: ${e.error ? "ERROR " + e.error : e.eligible ? "ELIGIBLE" : "not eligible"}`));
    }
    return;
  }

  if (cmd === "inspect") {
    // Contract in, everything out: OpenSea collection + every stage, plus
    // the on-chain SeaDrop view and supply — no vault, no login.
    const chainKey = f.chain || "ethereum";
    const chain = getChain(chainKey);
    const pool = new RpcPool(chain);
    await pool.rank();
    const provider = pool.fastest();
    console.log(`Contract: ${f.contract} on ${chainKey}`);
    const col = await resolveCollectionByContract(chainKey, f.contract).catch((e) => { console.log("OpenSea resolve failed:", e.message); return null; });
    if (col) {
      console.log(`Collection: ${col.name || "?"} — https://opensea.io/collection/${col.slug}`);
      if (col.description) console.log(`About: ${col.description.replace(/\s+/g, " ").slice(0, 280)}`);
    } else console.log("Collection: not found on OpenSea");
    try {
      const { Contract } = await import("ethers");
      const nft = new Contract(f.contract, [
        "function totalSupply() view returns (uint256)",
        "function maxSupply() view returns (uint256)",
      ], provider);
      const [ts, ms] = await Promise.allSettled([nft.totalSupply(), nft.maxSupply()]);
      if (ts.status === "fulfilled") console.log(`Minted so far (totalSupply): ${ts.value}`);
      if (ms.status === "fulfilled") console.log(`Max supply (maxSupply): ${ms.value}`);
    } catch { /* views not exposed */ }
    const oc = await onChainPhases(provider, chain, f.contract);
    console.log("On-chain SeaDrop public phase:", oc.publicDrop
      ? `price ${oc.publicDrop.mintPrice} wei, max/wallet ${oc.publicDrop.maxPerWallet}, ${new Date(oc.publicDrop.startTime * 1000).toISOString()} → ${new Date(oc.publicDrop.endTime * 1000).toISOString()}`
      : "none found");
    console.log("On-chain merkle allowlist phase:", oc.hasAllowList ? "YES" : "no");
    if (col) {
      const stages = await getStagesWeb(col.slug).catch(() => null);
      if (stages?.length) {
        console.log("OpenSea stages (all):");
        [...stages].sort((a, b) => (a.startTime || 0) - (b.startTime || 0)).forEach((s) => console.log(
          `  [${s.index}] ${s.label} (${s.stageType || "?"}) — ${s.startTime ? new Date(s.startTime * 1000).toISOString() : "?"} → ${s.endTime ? new Date(s.endTime * 1000).toISOString() : "?"}, price ${s.priceWei} wei, max/wallet ${s.maxPerWallet ?? "?"}${s.allowlistMemberCount != null ? `, allowlist ${s.allowlistMemberCount} wallets` : ""}`));
      } else console.log("OpenSea stages: none returned");
    }
    return;
  }

  if (cmd === "drop-info") {
    const chain = getChain(f.chain || "ethereum");
    const pool = new RpcPool(chain);
    await pool.rank();
    const drop = await readPublicDrop(pool.fastest(), chain.seadrop, f.contract);
    console.log({
      mintPrice: drop.mintPrice.toString(), startTime: new Date(drop.startTime * 1000).toISOString(),
      endTime: new Date(drop.endTime * 1000).toISOString(), maxPerWallet: drop.maxPerWallet,
      feeBps: drop.feeBps, restrictFeeRecipients: drop.restrictFeeRecipients,
    });
    return;
  }

  if (cmd === "mint") {
    const chain = getChain(f.chain || "ethereum");
    const pw = vaultPassword();
    let wallets = unlockVault(pw);
    if (f.wallets) wallets = wallets.slice(0, Number(f.wallets));
    if (!wallets.length) throw new Error("No wallets in vault");
    const base = {
      chain, nftContract: f.contract, quantity: Number(f.qty || 1), wallets,
      startTime: f.at ? Number(f.at) : 0, gasPreset: f.gas || "fast",
      fixedGasLimit: f.gaslimit ? BigInt(f.gaslimit) : undefined,
      ladder: f.ladder !== "off", rungDelayMs: Number(f.rungdelay || 4000),
      // Relays default ON for chains that have them (e.g. Ethereum ->
      // Flashbots Protect): a private relay is pure upside at fire time.
      // Explicit --relays off still wins.
      useRelays: f.relays ? f.relays === "on" : (chain.relays || []).length > 0,
      feeRecipient: f.feerecipient || undefined,
    };
    let slug = f.slug;
    if (!slug && f.contract) {
      const col = await resolveCollectionByContract(f.chain || "ethereum", f.contract).catch(() => null);
      if (col) { slug = col.slug; console.log(`Resolved contract → OpenSea slug: ${slug} (${col.name || "unnamed"})`); }
    }
    if (sub === "race-public" || sub === "race-signed") {
      const { RaceJob } = await import("./race.js");
      await new RaceJob({
        ...base, mode: sub === "race-public" ? "public" : "signed",
        chainKey: f.chain || "ethereum", slug, vaultPassword: pw,
        // No --lead given -> null: signed mode auto-leads from the arm-time
        // probe latency; public mode defaults to 0 inside RaceJob.
        leadMs: f.lead !== undefined ? Number(f.lead) : null, dryRun: f.dryrun === "on",
        // Netlab upgrade (2026-11-30): twin race + arm heartbeat default ON;
        // --twin off / --heartbeat off restore the pre-upgrade behavior.
        twin: f.twin ? f.twin === "on" : true,
        heartbeat: f.heartbeat ? f.heartbeat === "on" : true,
        // Contested-open build (2026-11-30, after HoodGremlin):
        // --contested on compresses the ladder/hedges and moves the
        // pre-fire refresh earlier; --submit-lead off disables the
        // sequencer-probe submission lead (default on for armed races).
        contested: f.contested === "on",
        submitLead: f["submit-lead"] ? f["submit-lead"] === "on" : true,
        ...(f.timecheck ? { timeCheckMs: Number(f.timecheck) * 1000 } : {}),
        // Signed qty-1 SeaDrop mints fit well under 200k gas; the lower limit
        // also lowers the upfront gas*maxFee balance the node demands, which
        // matters for lightly-funded mint wallets. Public keeps 300k.
        fixedGasLimit: f.gaslimit ? BigInt(f.gaslimit)
          : sub === "race-signed" ? 200000n : 300000n,
      }).run();
    } else if (sub === "seadrop-public") {
      await new MintJob({ ...base, mode: "seadrop-public" }).run();
    } else if (sub === "seadrop-allowlist") {
      const params = JSON.parse(readFileSync(f.params, "utf8"));
      const proofs = JSON.parse(readFileSync(f.proofs, "utf8"));
      const mintParams = {
        mintPrice: BigInt(params.mintPrice), maxTotalMintableByWallet: BigInt(params.maxTotalMintableByWallet),
        startTime: BigInt(params.startTime), endTime: BigInt(params.endTime),
        dropStageIndex: BigInt(params.dropStageIndex), maxTokenSupplyForStage: BigInt(params.maxTokenSupplyForStage),
        feeBps: BigInt(params.feeBps), restrictFeeRecipients: Boolean(params.restrictFeeRecipients),
      };
      // Optional OpenSea gate: with --slug, sign in and ask OpenSea which
      // wallets are eligible; wallets with a definitive "no" are skipped.
      let eligibility;
      if (slug) {
        const pool = new RpcPool(chain);
        await pool.rank();
        const report = await detectPhases({ pool, chain, nftContract: f.contract, slug, password: pw, wallets });
        eligibility = {};
        for (const [addr, list] of Object.entries(report.eligibility)) {
          if (list.length && !list[0].error) eligibility[addr] = list.some((e) => e.eligible);
        }
        console.log("OpenSea eligibility gate:", eligibility);
      }
      await new MintJob({ ...base, mode: "seadrop-allowlist", allowlist: { mintParams, proofs }, eligibility }).run();
    } else if (sub === "contract") {
      const args = JSON.parse(f.args || "[]");
      await new MintJob({
        ...base, mode: "contract",
        contract: { fragment: f.fragment, args, pricePerMint: parseEther(f.price || "0") },
      }).run();
    } else throw new Error("mint subcommands: seadrop-public | seadrop-allowlist | contract");
    return;
  }

  console.log(`Usage:
  NBOT_VAULT_PW=... node src/cli.js wallet create|generate --n N|import|list   (import reads NBOT_IMPORT_KEY)
  node src/cli.js drop-info --chain ethereum --contract 0xNFT
  node src/cli.js inspect --chain robinhood --contract 0xNFT   (contract in, everything out: OpenSea collection, all stages, supply, on-chain phases; --slug optional everywhere — auto-resolved from --contract)
  NBOT_VAULT_PW=... node src/cli.js mint seadrop-public  --chain base --contract 0xNFT --qty 1 --at 1795600000 --gas instant --wallets 5
  NBOT_VAULT_PW=... node src/cli.js mint race-public  --chain robinhood --contract 0xNFT --qty 1 --at 1795600000 --gas instant --lead 0 --dryrun on [--twin off] [--heartbeat off]
  NBOT_VAULT_PW=... node src/cli.js mint race-signed  --chain robinhood --contract 0xNFT --slug the-drop --qty 1 --at 1795600000 --gas instant
  NBOT_VAULT_PW=... node src/cli.js mint seadrop-allowlist --chain ethereum --contract 0xNFT --qty 1 --params params.json --proofs proofs.json --at <startTime>
  NBOT_VAULT_PW=... node src/cli.js mint contract --chain ethereum --contract 0xNFT --fragment "mint(uint256)" --args "[1]" --price 0.05 --qty 1`);
}

main().catch((e) => { console.error("ERROR:", e.message); process.exit(1); });
