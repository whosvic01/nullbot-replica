// Phase detection + per-wallet eligibility, from three independent sources:
//   1. ON-CHAIN (no login, no API key): SeaDrop getPublicDrop gives the public
//      phase's price/window/cap; getAllowListMerkleRoot != 0 proves a merkle
//      allowlist phase exists.
//   2. OPENSEA API (API key): GET /drops/{slug} — authoritative stage labels
//      (GTD / FCFS / WL / Public), timing, price, max per wallet.
//   3. OPENSEA ELIGIBILITY (API key + wallet JWT from SIWE sign-in):
//      GET /drops/{slug}/eligibility — OpenSea's own per-stage answer for the
//      signed-in wallet. This is the ONLY source that can confirm signed/GTD
//      phases, whose proofs live on OpenSea's servers, not on-chain.
import { ZeroHash } from "ethers";
import { readPublicDrop, seadropContract } from "./seadrop.js";
import { getDropStages, getDropEligibility, walletJwt, getSession, signIn } from "./opensea.js";
import { getStagesWeb, getEligibilityWeb } from "./openseaWeb.js";

export async function onChainPhases(provider, chain, nftContract) {
  const out = { publicDrop: null, allowListRoot: null, hasAllowList: false };
  try { out.publicDrop = await readPublicDrop(provider, chain.seadrop, nftContract); } catch { /* not a SeaDrop public drop */ }
  try {
    out.allowListRoot = await seadropContract(provider, chain.seadrop).getAllowListMerkleRoot(nftContract);
    out.hasAllowList = out.allowListRoot && out.allowListRoot !== ZeroHash;
  } catch { /* contract may not expose it */ }
  return out;
}

// Defensively pull a stage array out of the v2 drops payload.
export function extractStages(dropJson) {
  if (!dropJson) return [];
  const candidates = [
    dropJson.stages, dropJson.drop_stages, dropJson.phases,
    dropJson.drop?.stages, dropJson.data?.stages,
  ];
  const arr = candidates.find((c) => Array.isArray(c)) || [];
  return arr.map((s, i) => ({
    index: i,
    label: s.label || s.stage_type || s.type || s.name || `stage-${i}`,
    startTime: s.start_time || s.startTime || null,
    endTime: s.end_time || s.endTime || null,
    priceWei: s.price?.amount?.native ?? s.price ?? s.mint_price ?? null,
    maxPerWallet: s.max_per_wallet ?? s.maxPerWallet ?? null,
    raw: s,
  }));
}

// Defensively normalise the eligibility payload to [{index|label, eligible}].
export function extractEligibility(elJson) {
  if (!elJson) return [];
  const arr = elJson.stages || elJson.eligibility || elJson.data?.stages || [];
  if (Array.isArray(arr)) {
    return arr.map((s, i) => ({
      index: s.stage_index ?? s.index ?? i,
      label: s.label || s.stage_type || s.type || `stage-${i}`,
      eligible: Boolean(s.is_eligible ?? s.isEligible ?? s.eligible),
      raw: s,
    }));
  }
  return [];
}

// Make sure a wallet has a stored OpenSea session; signs in on first use
// (we hold the key — the handshake is fully headless) and returns a fresh JWT.
export async function ensureJwt(wallet, password) {
  if (!getSession(password, wallet.address)) await signIn(wallet, password);
  return walletJwt(password, wallet.address);
}

// Full detection for one drop across many wallets. Primary route is the
// OpenSea WEB session (no API key, no PAT entitlement needed); the developer
// REST route is used only as a fallback when OPENSEA_API_KEY is set.
export async function detectPhases({ pool, chain, nftContract, slug, password, wallets }) {
  const provider = pool.fastest();
  const report = { onChain: await onChainPhases(provider, chain, nftContract), stages: [], eligibility: {} };
  if (slug) {
    // Stages: web GraphQL first (no credentials), REST as fallback.
    try {
      const web = await getStagesWeb(slug);
      if (web) report.stages = web;
    } catch (e) { report.stagesError = String(e.message || e); }
    if (!report.stages.length && process.env.OPENSEA_API_KEY) {
      try { report.stages = extractStages(await getDropStages(slug)); }
      catch (e) { report.stagesError = String(e.message || e); }
    }
    // Eligibility per wallet: web session first, REST/JWT as fallback.
    for (const w of wallets) {
      try {
        const web = await getEligibilityWeb(slug, w, password);
        if (web && web.authed) {
          report.eligibility[w.address] = web.stages.map((s) => ({
            index: s.index, label: s.label, eligible: s.eligible === null ? false : s.eligible,
          }));
          continue;
        }
        throw new Error("web session returned no eligibility (not authed)");
      } catch (e) {
        if (process.env.OPENSEA_API_KEY) {
          try {
            const { token } = await ensureJwt(w, password);
            report.eligibility[w.address] = extractEligibility(await getDropEligibility(slug, token));
            continue;
          } catch { /* fall through to the web error */ }
        }
        report.eligibility[w.address] = [{ label: "error", eligible: false, error: String(e.message || e) }];
      }
    }
  }
  return report;
}
