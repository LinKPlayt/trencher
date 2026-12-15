import { generateMnemonic, mnemonicToSeed, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha512 } from '@noble/hashes/sha2.js';
import bs58 from 'bs58';
import { Signer } from '../execution/signer.js';

/**
 * Wallet key material: new recovery phrases, and importing an existing wallet from its recovery phrase or private key.
 * Nothing here logs, stores or returns a secret except to the caller that asked for it.
 */

/** Where a recovery phrase's accounts live. Wallet apps differ, so an import looks at all of these. */
export interface DerivationPath { id: string; path: string; label: string; indices: number[] | null }

const H = 0x80000000;
const acct = (i: number): DerivationPath => ({
  id: `bip44-${i}`, path: `m/44'/501'/${i}'/0'`, indices: [44, 501, i, 0],
  label: i === 0 ? 'Phantom, Solflare, Backpack (account 1)' : `Phantom, Solflare, Backpack (account ${i + 1})`,
});
export const DERIVATION_PATHS: DerivationPath[] = [
  acct(0), acct(1), acct(2), acct(3), acct(4),
  { id: 'bip44-short-0', path: "m/44'/501'/0'", indices: [44, 501, 0], label: 'Older Solflare, Trust Wallet, Ledger Live' },
  { id: 'bip44-short-1', path: "m/44'/501'/1'", indices: [44, 501, 1], label: 'Older Solflare (account 2)' },
  { id: 'cli', path: 'm (no derivation)', indices: null, label: 'Solana command line (solana-keygen)' },
];

/** The phrase in its canonical form: lower case, single spaces (word lists are lower-case ASCII). */
export const normalizePhrase = (s: string) => s.normalize('NFKD').trim().toLowerCase().split(/\s+/).join(' ');

/** True for 12 to 24 lower-case words: a recovery phrase, valid or not. */
export const isPhraseShaped = (s: string) => /^([a-z]+ ){11,23}[a-z]+$/.test(normalizePhrase(s));

/** A new 12-word recovery phrase (128 bits from the platform's secure random source). */
export const newPhrase = () => generateMnemonic(wordlist, 128);

/** SLIP-0010 Ed25519 derivation (hardened only), as Phantom, Solflare and Ledger use. Returns the 32-byte seed. */
export function deriveEd25519(seed: Uint8Array, indices: number[]): Uint8Array {
  let I = hmac(sha512, new TextEncoder().encode('ed25519 seed'), seed);
  for (const i of indices) {
    const data = new Uint8Array(37);
    data.set(I.subarray(0, 32), 1);
    new DataView(data.buffer).setUint32(33, (i | H) >>> 0);
    I = hmac(sha512, I.subarray(32), data);
  }
  return I.slice(0, 32);
}

export interface KeyCandidate {
  address: string;
  /** 64-byte Solana secret key (seed || public key), the format wallets import. */
  secretKey: Uint8Array;
  path?: DerivationPath;
}

/** The 64-byte key wallets import (seed || public key). */
export async function keypair(seed32: Uint8Array): Promise<KeyCandidate> {
  const s = await Signer.fromSecret(seed32);
  const secretKey = new Uint8Array(64);
  secretKey.set(seed32, 0);
  secretKey.set(s.publicKey, 32);
  return { address: s.address, secretKey };
}

/** Every account a recovery phrase can hold under the usual paths. Throws on a phrase that fails its checksum. */
export async function accountsFromPhrase(phrase: string, passphrase = ''): Promise<KeyCandidate[]> {
  const p = normalizePhrase(phrase);
  if (!validateMnemonic(p, wordlist)) throw new Error(badPhrase(p));
  const seed = await mnemonicToSeed(p, passphrase);
  const out: KeyCandidate[] = [];
  for (const path of DERIVATION_PATHS) {
    const k = await keypair(path.indices ? deriveEd25519(seed, path.indices) : seed.slice(0, 32));
    out.push({ ...k, path });
  }
  seed.fill(0);
  return out;
}

/** Why a phrase was refused, without repeating any of it. */
function badPhrase(p: string): string {
  const words = p.split(' ');
  if (![12, 15, 18, 21, 24].includes(words.length)) return `a recovery phrase has 12 or 24 words; this has ${words.length}`;
  const unknown = words.map((w, i) => (wordlist.includes(w) ? 0 : i + 1)).filter(Boolean);
  if (unknown.length) return `word${unknown.length > 1 ? 's' : ''} ${unknown.slice(0, 4).join(', ')} ${unknown.length > 1 ? 'are' : 'is'} not in the recovery word list: check the spelling`;
  return 'the words are right but not in this order (the checksum fails): check the order';
}

/**
 * A private key as wallets export it: base58 (Phantom, Solflare) or a JSON byte array (solana-keygen files), 64 bytes.
 * 32 bytes are refused: in base58 that is a wallet *address*, and a "key" made from public text is anyone's.
 * Throws a message that never repeats the input.
 */
export async function accountFromKey(text: string): Promise<KeyCandidate> {
  const t = text.trim();
  let bytes: Uint8Array;
  try {
    if (t.startsWith('[')) {
      const arr = JSON.parse(t) as unknown;
      if (!Array.isArray(arr) || !arr.every((x) => Number.isInteger(x) && x >= 0 && x <= 255)) throw new Error('bad');
      bytes = Uint8Array.from(arr as number[]);
    } else bytes = bs58.decode(t);
  } catch { throw new Error('not a private key: paste the key exactly as your wallet exported it (base58 text, or a [1,2,…] byte list)'); }
  if (bytes.length === 32) {
    bytes.fill(0);
    throw new Error('that is a wallet address, not a private key. An address only lets the app watch the wallet (use Watch); to trade with it, paste its private key or recovery phrase');
  }
  if (bytes.length !== 64) { bytes.fill(0); throw new Error(`not a private key (${bytes.length} bytes; a Solana private key has 64)`); }
  try {
    const k = await keypair(bytes.slice(0, 32));
    if (!bytes.subarray(32).every((b, i) => b === k.secretKey[32 + i])) throw new Error('mismatch');
    return k;
  } catch { throw new Error('this private key is damaged: its two halves do not belong together. Export it from your wallet again'); } finally { bytes.fill(0); }
}

/** Phrase or key: whichever was pasted. */
export async function accountsFromSecret(text: string, passphrase = ''): Promise<{ kind: 'phrase' | 'key'; accounts: KeyCandidate[] }> {
  if (typeof text !== 'string' || !text.trim()) throw new Error('paste a recovery phrase or a private key');
  if (isPhraseShaped(text)) return { kind: 'phrase', accounts: await accountsFromPhrase(text, passphrase) };
  if (/\s/.test(text.trim())) throw new Error('that is neither a recovery phrase (12 or 24 words) nor a private key');
  return { kind: 'key', accounts: [await accountFromKey(text)] };
}

export const encodeKey = (secretKey: Uint8Array) => bs58.encode(secretKey);
