// OpenSea WEB session route — the workaround for the PAT entitlement gate.
// The developer-API flow (opensea.js) needs a PAT, and OpenSea only grants
// PAT entitlement to established accounts. The opensea.io web app flow needs
// NOTHING but the wallet key: SIWE at opensea.io/__api/auth sets an
// access_token JWT cookie, and the public GraphQL (gql.opensea.io) answers
// stage + eligibility queries for that session — no API key, no PAT.
//   - MintModuleQuery        -> stage labels, prices, windows (no login)
//   - DropEligibilityQuery   -> per-stage isEligible for the signed-in wallet
//   - MintActionTimelineQuery-> OpenSea builds the ready-to-send mint tx
//     (this is also how signed/GTD mints get calldata: the server issues it)
// Persisted-query hashes rotate when OpenSea redeploys; every query here is
// sent via APQ with the sha256 of our own query text, so rotation cannot
// break us — the server registers our hash on first use.
import { createHash } from "node:crypto";
import { getAddress } from "ethers";
import { loadSessions, saveSessions } from "./opensea.js";

const AUTH = "https://opensea.io/__api/auth";
const GQL = "https://gql.opensea.io/graphql";
const WEB_STATEMENT =
  "Click to sign in and accept the OpenSea Terms of Service (https://opensea.io/tos) and Privacy Policy (https://opensea.io/privacy).";
const BROWSER_HEADERS = {
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36",
  origin: "https://opensea.io",
  referer: "https://opensea.io/",
};
const GQL_HEADERS = {
  "content-type": "application/json",
  "x-app-id": "os2-web",
  origin: "https://opensea.io",
  referer: "https://opensea.io/",
  "user-agent": "Mozilla/5.0",
};
const NATIVE = "0x0000000000000000000000000000000000000000";
const OS_CHAIN = { ethereum: "ethereum", base: "base", arbitrum: "arbitrum", robinhood: "robinhood", ink: "ink" };
export const osChain = (key) => OS_CHAIN[key] || key;

// SeaDrop selectors -> stage type (mintSigned is how GTD calldata arrives).
export const SELECTOR_STAGE = {
  "0x161ac21f": "PUBLIC_SALE",
  "0x4b61cd6f": "SIGNED_PRESALE",
  "0x4300a4e6": "MERKLE_PRESALE",
};

// ---------------- cookie jar ----------------
function absorbCookies(jar, res) {
  const raw = typeof res.headers.getSetCookie === "function"
    ? res.headers.getSetCookie()
    : (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")] : []);
  for (const line of raw) {
    const [pair] = line.split(";");
    const eq = pair.indexOf("=");
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}
const jarHeader = (jar) => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
const jwtExp = (token) => {
  try { return Number(JSON.parse(Buffer.from(token.split(".")[1], "base64").toString()).exp) || 0; }
  catch { return 0; }
};

// ---------------- web SIWE sign-in ----------------
export function buildWebSiweMessage({ address, nonce, issuedAt }) {
  return [
    "opensea.io wants you to sign in with your Ethereum account:",
    getAddress(address),
    "",
    WEB_STATEMENT,
    "",
    "URI: https://opensea.io/",
    "Version: 1",
    "Chain ID: 1",
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt}`,
  ].join("\n");
}

async function webLogin(wallet) {
  const jar = new Map();
  const address = getAddress(wallet.address);
  // The eligibility resolver keys off this hint cookie — set it BEFORE the
  // nonce request or isEligible comes back null for a valid session.
  jar.set("connected-account-server-hint", address.toLowerCase());
  const nr = await fetch(`${AUTH}/siwe/nonce`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: jarHeader(jar), ...BROWSER_HEADERS },
  });
  absorbCookies(jar, nr);
  if (!nr.ok) throw new Error(`web siwe nonce HTTP ${nr.status}`);
  const { nonce } = await nr.json();
  if (!nonce) throw new Error("web siwe nonce: missing nonce");
  const issuedAt = new Date().toISOString();
  const signature = await wallet.signMessage(buildWebSiweMessage({ address, nonce, issuedAt }));
  const vr = await fetch(`${AUTH}/siwe/verify`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: jarHeader(jar), ...BROWSER_HEADERS },
    body: JSON.stringify({
      message: {
        domain: "opensea.io", address, statement: WEB_STATEMENT, uri: "https://opensea.io/",
        version: "1", chainId: "1", nonce, issuedAt, accountType: "Ethereum",
      },
      signature, chainArch: "EVM", connectorId: "io.rabby",
    }),
  });
  absorbCookies(jar, vr);
  if (!vr.ok) throw new Error(`web siwe verify HTTP ${vr.status}: ${(await vr.text().catch(() => "")).slice(0, 200)}`);
  const token = jar.get("access_token");
  if (!token) throw new Error("web siwe verify: no access_token cookie returned");
  return { jar, token, exp: jwtExp(token) };
}

async function webRefresh(jar) {
  if (!jar.get("refresh_token")) return null;
  const j = new Map(jar);
  const r = await fetch(`${AUTH}/session/refresh`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: jarHeader(j), ...BROWSER_HEADERS },
  });
  if (!r.ok) return null;
  absorbCookies(j, r);
  const token = j.get("access_token");
  return token ? { jar: j, token, exp: jwtExp(token) } : null;
}

// In-memory cookie cache — CRITICAL for the race fire path (added
// 2026-11-26 after the Mopes broadcast post-mortem): loadSessions() runs a
// scryptSync KDF + AES decrypt + disk read, ~50–150ms of BLOCKING CPU.
// The signed-fire launcher used to pay that on EVERY attempt (100ms
// stagger × up to 400 attempts), saturating the event loop and delaying
// the winning attempt's sign + broadcast behind sync crypto. Now the
// first call (arm time) populates memory; fire-path calls are free.
const cookieMemCache = new Map(); // address -> { cookieHeader, exp }

// Cookie header for a wallet's web session: cached when fresh, refreshed
// without a signature when near expiry, full SIWE login only as last resort.
// Sessions persist in the same encrypted store as the API sessions.
export async function getWebCookies(wallet, password) {
  const address = getAddress(wallet.address);
  const mem = cookieMemCache.get(address);
  if (mem && mem.exp > Math.floor(Date.now() / 1000) + 60) return mem.cookieHeader;
  const sessions = loadSessions(password);
  const saved = sessions[address]?.web;
  const now = Math.floor(Date.now() / 1000);
  if (saved && saved.exp > now + 60) {
    cookieMemCache.set(address, { cookieHeader: saved.cookieHeader, exp: saved.exp });
    return saved.cookieHeader;
  }
  let sess = null;
  if (saved?.cookies) sess = await webRefresh(new Map(Object.entries(saved.cookies))).catch(() => null);
  if (!sess) sess = await webLogin(wallet);
  const cookies = Object.fromEntries(sess.jar);
  const cookieHeader = jarHeader(sess.jar);
  sessions[address] = { ...(sessions[address] || {}), web: { cookies, cookieHeader, exp: sess.exp } };
  saveSessions(password, sessions);
  cookieMemCache.set(address, { cookieHeader, exp: sess.exp });
  return cookieHeader;
}

// ---------------- GraphQL (APQ, self-registering) ----------------
const QUERY_TEXTS = {
  CollectionByContractQuery: `query CollectionByContractQuery($address: Address!, $chain: ChainIdentifier!) { collectionByContract(contract: { address: $address, chain: $chain }) { slug name description imageUrl } }`,
  MintModuleQuery: `query MintModuleQuery($collectionSlug: String!) { dropBySlug(slug: $collectionSlug) { __typename stages { __typename stageType stageIndex startTime endTime maxTotalMintableByWallet allowlistMemberCount price { token { unit symbol contractAddress chain { identifier } } } label } } }`,
  DropEligibilityQuery: `query DropEligibilityQuery($collectionSlug: String!, $address: Address!) { dropBySlug(slug: $collectionSlug) { __typename ... on Erc721SeaDropV1 { minterQuantityMinted(minter: $address) } accountStageEligibility { walletCount allowlistedWalletCount wallets { address quantityMinted stages { dropStageUuid isEligible maxTotalMintableByWallet } } } stages { uuid stageType stageIndex isEligible eligibleMinterAddress maxTotalMintableByWallet allowlistMemberCount eligibleMaxTotalMintableByWallet eligiblePrice { token { unit symbol } } } } }`,
  MintActionTimelineQuery: `query MintActionTimelineQuery($address: Address! $fromAssets: [AssetQuantityInput!]! $toAssets: [AssetQuantityInput!]! $recipient: Address) { swap(address: $address fromAssets: $fromAssets toAssets: $toAssets recipient: $recipient action: MINT) { actions { __typename ... on TransactionAction { transactionSubmissionData { to data value chain { networkId identifier } } } ... on MintAction { transactionSubmissionData { to data value chain { networkId identifier } } relayerFulfillment { crossChain requestId } } } errors { __typename } } }`,
};

const apqHashCache = new Map();
async function apqQuery(operationName, variables, cookie) {
  const text = QUERY_TEXTS[operationName];
  let sha256Hash = apqHashCache.get(operationName);
  if (!sha256Hash) {
    sha256Hash = createHash("sha256").update(text).digest("hex");
    apqHashCache.set(operationName, sha256Hash);
  }
  const headers = cookie ? { ...GQL_HEADERS, cookie } : GQL_HEADERS;
  const r = await fetch(GQL, {
    method: "POST", headers,
    body: JSON.stringify({
      operationName, query: text, variables,
      extensions: { persistedQuery: { version: 1, sha256Hash } },
    }),
  });
  if (!r.ok) throw new Error(`opensea gql ${operationName} HTTP ${r.status}`);
  return r.json();
}

// Resolve a token contract to its OpenSea collection — no login needed.
// This is the entry point for "contract in, everything out": the slug it
// returns unlocks stages, eligibility and server-built mint txs.
export async function resolveCollectionByContract(chainKey, address) {
  const j = await apqQuery("CollectionByContractQuery",
    { address: getAddress(address), chain: osChain(chainKey) });
  const c = j?.data?.collectionByContract;
  if (!c?.slug) return null;
  return { slug: c.slug, name: c.name || null, description: c.description || null, imageUrl: c.imageUrl || null };
}

// Stage list for a drop — no login needed.
export async function getStagesWeb(slug) {
  const j = await apqQuery("MintModuleQuery", { collectionSlug: slug });
  const drop = j?.data?.dropBySlug;
  if (!drop) return null;
  return (drop.stages || []).map((s) => ({
    index: s.stageIndex,
    label: s.label || s.stageType || `stage-${s.stageIndex}`,
    stageType: s.stageType || null,
    startTime: s.startTime ? Math.floor(new Date(s.startTime).getTime() / 1000) : null,
    endTime: s.endTime ? Math.floor(new Date(s.endTime).getTime() / 1000) : null,
    priceWei: s.price?.token?.unit ? BigInt(Math.round(s.price.token.unit * 1e18)).toString() : "0",
    maxPerWallet: s.maxTotalMintableByWallet ?? null,
    allowlistMemberCount: s.allowlistMemberCount ?? null,
  }));
}

// Per-stage eligibility for one wallet — needs the web session.
// TRAP (Spacerz, 2026-12-02): the stage-level `isEligible` /
// `eligibleMinterAddress` fields describe the ACCOUNT's eligible minter,
// NOT the wallet in the query — for Spacerz both vault wallets read
// "GTD eligible" while the GTD spot actually sat on a third account
// wallet. The per-wallet truth is accountStageEligibility.wallets[]:
// rows keyed by address, stages keyed by dropStageUuid. Always read the
// queried wallet's own row; fall back to stage-level fields only when no
// account rows come back (and mark that answer unverified).
export async function getEligibilityWeb(slug, wallet, password) {
  const cookie = await getWebCookies(wallet, password);
  const j = await apqQuery("DropEligibilityQuery",
    { collectionSlug: slug, address: getAddress(wallet.address) }, cookie);
  const drop = j?.data?.dropBySlug;
  if (!drop) return null;
  const addr = getAddress(wallet.address).toLowerCase();
  const uuidToIndex = new Map((drop.stages || []).map((s) => [s.uuid, s.stageIndex]));
  const row = (drop.accountStageEligibility?.wallets || [])
    .find((w) => (w.address || "").toLowerCase() === addr);
  const rowByIndex = new Map();
  if (row) {
    for (const rs of row.stages || []) {
      const idx = uuidToIndex.get(rs.dropStageUuid);
      if (idx !== undefined) rowByIndex.set(idx, rs);
    }
  }
  const stages = (drop.stages || []).map((s) => {
    const rs = rowByIndex.get(s.stageIndex);
    if (row && rs) {
      return {
        index: s.stageIndex,
        label: s.stageType || `stage-${s.stageIndex}`,
        stageType: s.stageType || null,
        eligible: Boolean(rs.isEligible),
        maxPerWallet: rs.maxTotalMintableByWallet ?? null,
        source: "account-row",
      };
    }
    if (row && s.stageType !== "PUBLIC_SALE") {
      // Account rows exist but this stage is absent from the wallet's row:
      // not eligible (public stages are open to everyone by default).
      return {
        index: s.stageIndex,
        label: s.stageType || `stage-${s.stageIndex}`,
        stageType: s.stageType || null,
        eligible: false,
        maxPerWallet: null,
        source: "account-row-absent",
      };
    }
    return {
      index: s.stageIndex,
      label: s.stageType || `stage-${s.stageIndex}`,
      stageType: s.stageType || null,
      eligible: s.isEligible === null ? null : Boolean(s.isEligible),
      maxPerWallet: s.eligibleMaxTotalMintableByWallet ?? s.maxTotalMintableByWallet ?? null,
      source: row ? "account-row" : "stage-level-unverified",
    };
  });
  return { stages, authed: stages.some((s) => s.eligible !== null), minted: drop.minterQuantityMinted ?? null };
}

// Ask OpenSea to BUILD the mint tx for this wallet/stage (signed drops get
// their calldata only this way). Returns { to, data, value, stageType,
// stageIndex } or throws with OpenSea's error typename (NotEligibleError,
// DropStageNotActiveError, InsufficientFundError, ...).
export async function buildMintTxWeb({ slug, wallet, password, contract, chainKey, quantity = 1 }) {
  const cookie = await getWebCookies(wallet, password);
  const osc = osChain(chainKey);
  const variables = {
    address: getAddress(wallet.address),
    capabilities: { eip7702: false },
    fromAssets: [{ asset: { chain: osc, contractAddress: NATIVE } }],
    toAssets: [{ asset: { chain: osc, contractAddress: contract, tokenId: "0" }, quantity: String(quantity) }],
  };
  const j = await apqQuery("MintActionTimelineQuery", variables, cookie);
  const swap = j?.data?.swap;
  const action = (swap?.actions || []).find((a) => a.transactionSubmissionData);
  if (!action) {
    const errs = (swap?.errors || []).map((e) => e.__typename).filter(Boolean);
    const gql = (j?.errors || []).map((e) => e.message).filter(Boolean);
    throw new Error(`opensea drop: ${errs[0] || gql[0] || "no mint action returned"}`);
  }
  const t = action.transactionSubmissionData;
  const data = t.data || "0x";
  const selector = data.slice(0, 10).toLowerCase();
  return {
    to: t.to, data, value: BigInt(t.value || 0),
    stageType: SELECTOR_STAGE[selector] || null, selector,
    networkId: t.chain?.networkId ?? null,
  };
}

// The authoritative "can this wallet mint right now" probe: a built tx means
// eligible; InsufficientFundError means eligible but underfunded.
export async function probeMintWeb(args) {
  try {
    return { mintable: true, tx: await buildMintTxWeb(args) };
  } catch (e) {
    const msg = String(e.message || e);
    const code = ["NotEligibleError", "DropNotMintingError", "DropStageNotActiveError",
      "InsufficientFundError", "InsufficientMintsRemainingError"].find((c) => msg.includes(c)) || null;
    return { mintable: false, code, reason: msg, funds: code === "InsufficientFundError" };
  }
}
