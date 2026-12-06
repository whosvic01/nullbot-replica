// OpenSea sign-in (SIWE) + wallet identity, per OpenSea's official auth docs
// (docs.opensea.io/reference/auth, updated 2026-11-02):
//   1. POST /api/v2/auth/siwe/nonce            -> { nonce }        (no API key)
//   2. Build the EIP-4361 message EXACTLY as the server rebuilds it and sign.
//   3. POST /api/v2/auth/siwe/verify           -> sets access_token /
//      refresh_token cookies (session, 3.5d / 30d).
//   4. POST /api/v2/auth/tokens (session)      -> scoped PAT (shown once).
//   5. POST /api/v2/auth/tokens/exchange       -> wallet JWT (~12h), sent as
//      Authorization: Bearer alongside X-API-KEY for wallet-scoped calls
//      such as GET /api/v2/drops/{slug}/eligibility.
// Sessions (cookies + PAT) are stored AES-256-GCM encrypted with the vault
// password — never in plaintext, never logged.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { getAddress } from "ethers";

const API = "https://api.opensea.io";
export const SIWE_STATEMENT =
  "Click to sign in and accept the Platform Terms of Service (https://opensea.io/tos) and Privacy Policy (https://opensea.io/privacy).";
const SESSION_PATH = process.env.NBOT_SESSION || new URL("../sessions.json", import.meta.url).pathname;

// ---------- SIWE message (canonical EIP-4361 layout) ----------
export function buildSiweMessage({ address, nonce, issuedAt, chainId = 1 }) {
  const addr = getAddress(address); // EIP-55 checksummed — required
  return [
    `opensea.io wants you to sign in with your Ethereum account:`,
    addr,
    "",
    SIWE_STATEMENT,
    "",
    "URI: https://opensea.io",
    "Version: 1",
    `Chain ID: ${chainId}`,
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt}`,
  ].join("\n");
}

// ---------- encrypted session store ----------
function deriveKey(password, salt) {
  return scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
}
export function loadSessions(password) {
  if (!existsSync(SESSION_PATH)) return {};
  const blob = JSON.parse(readFileSync(SESSION_PATH, "utf8"));
  const key = deriveKey(password, Buffer.from(blob.salt, "hex"));
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(blob.iv, "hex"));
  d.setAuthTag(Buffer.from(blob.tag, "hex"));
  const plain = Buffer.concat([d.update(Buffer.from(blob.data, "hex")), d.final()]).toString("utf8");
  return JSON.parse(plain);
}
export function saveSessions(password, sessions) {
  const salt = existsSync(SESSION_PATH)
    ? Buffer.from(JSON.parse(readFileSync(SESSION_PATH, "utf8")).salt, "hex")
    : randomBytes(16);
  const key = deriveKey(password, salt);
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([c.update(JSON.stringify(sessions), "utf8"), c.final()]);
  writeFileSync(SESSION_PATH, JSON.stringify({
    v: 1, salt: salt.toString("hex"), iv: iv.toString("hex"),
    tag: c.getAuthTag().toString("hex"), data: enc.toString("hex"),
  }, null, 2), { mode: 0o600 });
}
export function getSession(password, address) {
  return loadSessions(password)[getAddress(address)] || null;
}

// ---------- HTTP helpers ----------
async function api(path, { method = "GET", body, cookie, apiKey, jwt } = {}) {
  const headers = { "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  if (apiKey) headers["X-API-KEY"] = apiKey;
  if (jwt) headers.authorization = `Bearer ${jwt}`;
  const res = await fetch(API + path, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, setCookies: res.headers.getSetCookie?.() || [] };
}
const cookieHeader = (setCookies) =>
  setCookies.map((c) => c.split(";")[0]).filter(Boolean).join("; ");

// ---------- the sign-in flow ----------
// wallet: ethers Wallet from the vault. Returns { address, jwtExp } and stores
// the session (cookies + PAT) encrypted. The PAT is requested with only the
// scopes minting needs; read:eligibility is the critical one.
export async function signIn(wallet, password, { scopes = ["read:eligibility"], patLabel = "nullbot-replica", expiresInDays = 30 } = {}) {
  const address = getAddress(wallet.address);
  // 1. nonce
  const n = await api("/api/v2/auth/siwe/nonce", { method: "POST" });
  const nonce = n.json?.nonce;
  if (!nonce) throw new Error(`SIWE nonce failed (HTTP ${n.status}): ${JSON.stringify(n.json)?.slice(0, 200)}`);
  // 2. build + sign
  const issuedAt = new Date().toISOString();
  const message = buildSiweMessage({ address, nonce, issuedAt });
  const signature = await wallet.signMessage(message);
  // 3. verify -> session cookies
  const v = await api("/api/v2/auth/siwe/verify", {
    method: "POST",
    body: {
      message: {
        domain: "opensea.io", address, statement: SIWE_STATEMENT,
        uri: "https://opensea.io", version: "1", chainId: "1",
        nonce, issuedAt, accountType: "Ethereum",
      },
      signature, chainArch: "EVM",
    },
  });
  const cookie = cookieHeader(v.setCookies);
  if (!cookie.includes("access_token")) {
    throw new Error(`SIWE verify failed (HTTP ${v.status}): ${JSON.stringify(v.json)?.slice(0, 300)}`);
  }
  // Store the session NOW — it is valid even if PAT creation is refused
  // (OpenSea grants PAT entitlement per account; brand-new accounts have
  // none, and that refusal must not discard a good sign-in).
  const sessions = loadSessions(password);
  sessions[address] = { cookie, pat: null, createdAt: Date.now() };
  saveSessions(password, sessions);
  // 4. create PAT (session-only endpoint)
  const t = await api("/api/v2/auth/tokens", {
    method: "POST", cookie, body: { label: patLabel, scopes, expiresInDays },
  });
  const pat = t.json?.token || t.json?.accessToken || t.json?.pat || t.json?.data?.token || t.json?.data?.accessToken;
  if (!pat) {
    const entitlement = JSON.stringify(t.json)?.includes("entitlement");
    throw new Error(entitlement
      ? `Signed in OK (session stored), but OpenSea refused a PAT for this account: "Requested scopes exceed account entitlement". PAT entitlement is granted by OpenSea per account — use an established account / the account that owns your OPENSEA_API_KEY. (HTTP ${t.status})`
      : `PAT creation failed (HTTP ${t.status}): ${JSON.stringify(t.json)?.slice(0, 300)}`);
  }
  // 5. save PAT, then exchange for a wallet JWT to prove the chain works
  sessions[address].pat = pat;
  saveSessions(password, sessions);
  const jwt = await exchangeJwt(pat);
  return { address, jwtExp: jwt.exp, scopes };
}

// Exchange the stored PAT for a fresh wallet JWT (~12h lifetime).
export async function exchangeJwt(pat) {
  const x = await api("/api/v2/auth/tokens/exchange", {
    method: "POST", body: { subjectToken: pat, subjectTokenType: "ACCESS_TOKEN" },
  });
  const token = x.json?.accessToken || x.json?.token || x.json?.jwt || x.json?.data?.accessToken;
  if (!token) throw new Error(`JWT exchange failed (HTTP ${x.status}): ${JSON.stringify(x.json)?.slice(0, 300)}`);
  let exp = null;
  try { exp = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).exp * 1000; } catch { /* opaque token */ }
  return { token, exp };
}

export async function walletJwt(password, address) {
  const s = getSession(password, address);
  if (!s) throw new Error(`No OpenSea session for ${address} — run signin first`);
  if (!s.pat) throw new Error(`Session for ${address} has no PAT (OpenSea entitlement) — eligibility calls need an entitled account`);
  return exchangeJwt(s.pat);
}

// ---------- drops API ----------
export function apiKey() {
  const k = process.env.OPENSEA_API_KEY;
  if (!k) throw new Error("Set OPENSEA_API_KEY (free at opensea.io/settings/developer) — wallet-scoped OpenSea calls need it alongside the JWT");
  return k;
}

// Stage list with authoritative labels (GTD / FCFS / WL / Public), timing and
// price. API key only, no wallet identity.
export async function getDropStages(slug) {
  const r = await api(`/api/v2/drops/${encodeURIComponent(slug)}`, { apiKey: apiKey() });
  if (r.status !== 200) throw new Error(`Drop fetch failed (HTTP ${r.status}): ${JSON.stringify(r.json)?.slice(0, 300)}`);
  return r.json;
}

// Per-wallet eligibility for every stage of a drop — the signed-in answer.
export async function getDropEligibility(slug, jwt) {
  const r = await api(`/api/v2/drops/${encodeURIComponent(slug)}/eligibility`, { apiKey: apiKey(), jwt });
  if (r.status !== 200) throw new Error(`Eligibility fetch failed (HTTP ${r.status}): ${JSON.stringify(r.json)?.slice(0, 300)}`);
  return r.json;
}
