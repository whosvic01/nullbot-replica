// Encrypted wallet vault — mirrors NullBot's model: private keys AES-256
// encrypted at rest, decrypted in memory only to sign, never logged or printed.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { Wallet } from "ethers";

const VAULT_PATH = process.env.NBOT_VAULT || new URL("../vault.json", import.meta.url).pathname;

function deriveKey(password, salt) {
  return scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
}

export function vaultExists() {
  return existsSync(VAULT_PATH);
}

export function createVault(password, privateKeys = []) {
  const salt = randomBytes(16);
  const data = { wallets: privateKeys.map((pk) => new Wallet(pk).address) };
  saveVault(password, salt, privateKeys, data.wallets);
  return data.wallets;
}

function saveVault(password, salt, privateKeys, _addresses) {
  const key = deriveKey(password, salt);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = JSON.stringify({ privateKeys });
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const blob = {
    v: 1,
    salt: salt.toString("hex"),
    iv: iv.toString("hex"),
    tag: cipher.getAuthTag().toString("hex"),
    data: enc.toString("hex"),
    addresses: privateKeys.map((pk) => new Wallet(pk).address),
  };
  writeFileSync(VAULT_PATH, JSON.stringify(blob, null, 2), { mode: 0o600 });
}

export function listAddresses() {
  if (!vaultExists()) return [];
  return JSON.parse(readFileSync(VAULT_PATH, "utf8")).addresses || [];
}

// Returns ethers Wallet objects (in memory only).
export function unlockVault(password) {
  const blob = JSON.parse(readFileSync(VAULT_PATH, "utf8"));
  const key = deriveKey(password, Buffer.from(blob.salt, "hex"));
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(blob.iv, "hex"));
  decipher.setAuthTag(Buffer.from(blob.tag, "hex"));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(blob.data, "hex")),
    decipher.final(),
  ]).toString("utf8");
  return JSON.parse(plain).privateKeys.map((pk) => new Wallet(pk));
}

export function addWallet(password, privateKey) {
  const wallets = unlockVault(password);
  const keys = wallets.map((w) => w.privateKey);
  if (keys.includes(privateKey)) throw new Error("Wallet already in vault");
  keys.push(privateKey);
  const blob = JSON.parse(readFileSync(VAULT_PATH, "utf8"));
  saveVault(password, Buffer.from(blob.salt, "hex"), keys);
  return new Wallet(privateKey).address;
}

export function vaultPassword() {
  const pw = process.env.NBOT_VAULT_PW;
  if (!pw) throw new Error("Set NBOT_VAULT_PW env var to unlock the vault");
  return pw;
}
