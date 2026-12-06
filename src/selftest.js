// Offline self-test — no network, no real keys. Verifies the pieces that must
// be exactly right: SeaDrop selectors, calldata/value construction, the
// encrypted vault roundtrip, offline pre-signing, and ladder fee ordering.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.NBOT_VAULT = join(mkdtempSync(join(tmpdir(), "nbot-test-")), "vault.json");

const assert = (cond, msg) => { if (!cond) { console.error("FAIL:", msg); process.exit(1); } console.log("ok:", msg); };

const { SELECTORS, buildPublicMint } = await import("./seadrop.js");
const { createVault, unlockVault, addWallet, listAddresses } = await import("./vault.js");
const { feesFor } = await import("./gas.js");
const { Wallet, Transaction, parseUnits } = await import("ethers");

// 1. Selectors against the canonical signatures (mintPublic cross-checked on
//    the 4byte directory: 0x161ac21f, registered 2023-02-01).
assert(SELECTORS.mintPublic === "0x161ac21f", `mintPublic selector ${SELECTORS.mintPublic}`);
assert(SELECTORS.mintSigned === "0x4b61cd6f", `mintSigned selector ${SELECTORS.mintSigned}`);

// 2. Public mint construction: tx to SeaDrop, value = price x qty.
const built = buildPublicMint({
  seadrop: "0x00005EA00Ac477B1030CE78506496e8C2dE24bf5",
  nftContract: "0x1111111111111111111111111111111111111111",
  feeRecipient: "0x0000a26b00c1F0DF003000390027140000fAa719",
  quantity: 3, mintPrice: parseUnits("0.02", "ether"),
});
assert(built.to === "0x00005EA00Ac477B1030CE78506496e8C2dE24bf5", "tx targets SeaDrop");
assert(built.value === parseUnits("0.06", "ether"), "value = price x quantity");
assert(built.data.startsWith("0x161ac21f"), "calldata starts with mintPublic selector");

// 3. Vault roundtrip with a throwaway key.
const throwaway = Wallet.createRandom();
createVault("test-password", [throwaway.privateKey]);
assert(listAddresses()[0] === throwaway.address, "vault lists address without password");
const unlocked = unlockVault("test-password");
assert(unlocked[0].address === throwaway.address, "vault decrypts to the same wallet");
const second = Wallet.createRandom();
addWallet("test-password", second.privateKey);
assert(unlockVault("test-password").length === 2, "vault holds 2 wallets after add");
let badPwFailed = false;
try { unlockVault("wrong-password"); } catch { badPwFailed = true; }
assert(badPwFailed, "wrong password rejected (GCM auth)");

// 4. Offline pre-sign + sender recovery (the fire path depends on this).
const signed = await throwaway.signTransaction({
  chainId: 1, to: built.to, data: built.data, value: built.value,
  nonce: 0, gasLimit: 150000n, type: 2,
  maxFeePerGas: parseUnits("40", "gwei"), maxPriorityFeePerGas: parseUnits("3", "gwei"),
});
assert(Transaction.from(signed).from === throwaway.address, "pre-signed tx recovers the sender");

// 5. Ladder fees strictly increase by rung.
const fees = { base: parseUnits("20", "gwei"), priority: parseUnits("2", "gwei") };
const r0 = feesFor(fees, "instant", 0), r3 = feesFor(fees, "instant", 3);
assert(r3.maxPriorityFeePerGas > r0.maxPriorityFeePerGas && r3.maxFeePerGas > r0.maxFeePerGas, "ladder rung 3 > rung 0");

// 6. OpenSea SIWE message: exact layout + signature recovery (offline half of
//    the sign-in flow; the live half is exercised separately).
const { buildSiweMessage, SIWE_STATEMENT } = await import("./opensea.js");
const { extractStages, extractEligibility } = await import("./eligibility.js");
const { verifyMessage } = await import("ethers");
const siweMsg = buildSiweMessage({ address: throwaway.address, nonce: "abc123", issuedAt: "2026-11-24T16:00:00.000Z" });
assert(siweMsg.split("\n")[0] === "opensea.io wants you to sign in with your Ethereum account:", "SIWE first line");
assert(siweMsg.split("\n")[1] === throwaway.address, "SIWE checksummed address");
assert(siweMsg.includes(SIWE_STATEMENT) && siweMsg.includes("Nonce: abc123"), "SIWE statement + nonce");
const siweSig = await throwaway.signMessage(siweMsg);
assert(verifyMessage(siweMsg, siweSig) === throwaway.address, "SIWE signature recovers signer");
const stages = extractStages({ stages: [{ label: "GTD", start_time: "2026-11-25T00:00:00Z", max_per_wallet: 1 }, { label: "Public" }] });
assert(stages.length === 2 && stages[0].label === "GTD", "extractStages normalises v2 payload");
const elig = extractEligibility({ stages: [{ stage_index: 0, is_eligible: true }, { stage_index: 1, is_eligible: false }] });
assert(elig[0].eligible === true && elig[1].eligible === false, "extractEligibility normalises");

// 7. Web-session SIWE message (the entitlement-free route): web statement and
//    trailing-slash URI differ from the developer-API message — both matter.
const { buildWebSiweMessage, SELECTOR_STAGE } = await import("./openseaWeb.js");
const webMsg = buildWebSiweMessage({ address: throwaway.address, nonce: "xyz", issuedAt: "2026-11-24T16:00:00.000Z" });
assert(webMsg.includes("accept the OpenSea Terms of Service"), "web SIWE statement");
assert(webMsg.includes("URI: https://opensea.io/"), "web SIWE URI with trailing slash");
assert(SELECTOR_STAGE["0x161ac21f"] === "PUBLIC_SALE" && SELECTOR_STAGE["0x4b61cd6f"] === "SIGNED_PRESALE", "selector -> stage map");

// 8. Race engine defaults: signed mode keeps leadMs null (auto-lead from the
//    arm-time probe); public mode resolves it to 0; retry defaults are sane.
const { RaceJob } = await import("./race.js");
const { getChain } = await import("./config.js");
const rh = getChain("robinhood");
const rSigned = new RaceJob({ chain: rh, mode: "signed", wallets: [], startTime: 0 });
assert(rSigned.cfg.leadMs === null, "signed race: leadMs null = auto-lead");
assert(rSigned.cfg.signedRetries >= 10 && rSigned.cfg.staggerMs <= 200 && rSigned.cfg.signedWindowMs >= 10000, "signed race: staggered speculative defaults");
const rPublic = new RaceJob({ chain: rh, mode: "public", wallets: [], startTime: 0 });
assert(rPublic.cfg.leadMs === null, "public race: leadMs null at construction (arm resolves via sequencer probe)");
assert(rPublic.pool.sequencer === "https://sequencer.mainnet.chain.robinhood.com", "robinhood pool carries the direct sequencer endpoint");
assert(rPublic.pool.hedgeDelaysMs.join() === "350,900", "default hedge delays 350/900");
const rContested = new RaceJob({ chain: rh, mode: "public", wallets: [], startTime: 0, contested: true });
assert(rContested.cfg.ladderOffsetsMs.join() === "0,150,400,900", "contested: compressed ladder 0/150/400/900");
assert(rContested.pool.hedgeDelaysMs.join() === "200,600", "contested: compressed hedges 200/600");
assert(rContested.preFireMs === 20000 && rPublic.preFireMs === 12000, "pre-fire refresh: contested T-20s, default T-12s");

// 9. Fast transfer core: gas floor beats a 21k guess on Robinhood (measured
//    intrinsic 24,345), estimate×1.25 wins when larger, fee sanity clamp
//    kills garbage priority readings (the 1.84 gwei incident).
const { transferGasLimit, saneFees, TRANSFER_GAS_FLOOR } = await import("./transfer.js");
assert(TRANSFER_GAS_FLOOR[4663] === 26000n, "transfer: Robinhood gas floor 26000");
assert(transferGasLimit(4663, 24345n) === 30431n, "transfer: estimate x1.25 above floor wins");
assert(transferGasLimit(4663, 10000n) === 26000n, "transfer: floor wins over small estimate");
assert(transferGasLimit(1, 21000n) === 26250n, "transfer: default chain uses estimate x1.25");
const sf = saneFees(20_000_000n, 1_800_000_000n);
assert(sf.maxPriorityFeePerGas === 20_000_000n && sf.maxFeePerGas === 60_000_000n, "transfer: priority clamped to base");
const sf2 = saneFees(20_000_000n, 0n);
assert(sf2.maxFeePerGas === 40_000_000n, "transfer: zero priority -> maxFee = 2x base");

// 10. Timestamp check (2026-11-27): the token-contract window revert
//     decoder (Feral Frog's real revert shape) + the 20-min default.
const { decodeWindowError } = await import("./race.js");
const word = (n) => BigInt(n).toString(16).padStart(64, "0");
const wdec = decodeWindowError("0x13da22f2" + word(1795742030) + word(1795744800) + word(1798336800));
assert(wdec && wdec.startTime === 1795744800 && wdec.endTime === 1798336800, "window decoder: Feral Frog revert decodes");
assert(decodeWindowError("0x12345678" + word(1) + word(2) + word(3)) === null, "window decoder: other selectors ignored");
assert(decodeWindowError(undefined) === null && decodeWindowError("0x13da22f2") === null, "window decoder: missing/short data ignored");
assert(rPublic.cfg.timeCheckMs === 20 * 60 * 1000, "race: timestamp check defaults to 20 min");

console.log("\nALL SELF-TESTS PASSED");
