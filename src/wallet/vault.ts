import bs58 from 'bs58';
import { KeyValue, type Sql } from '../store/sql.js';

/**
 * The bot wallet made or imported in the app, encrypted at rest.
 *
 * The key never sits in the database in the clear: it is sealed with AES-256-GCM under a key derived (HKDF-SHA256) from
 * a server secret the database doesn't hold: WALLET_VAULT_KEY if set, otherwise DASHBOARD_TOKEN. Someone who can read
 * the database (a backup, Cloudflare's data browser) sees only ciphertext. The address is authenticated with the
 * ciphertext, so the two can't be swapped. Changing that secret locks the vault; setting WALLET_VAULT_KEY to the old
 * value unlocks it again.
 */

export type WalletOrigin = 'created' | 'phrase' | 'key';

/** What the app may show about the stored wallet: never key material. */
export interface VaultMeta {
  address: string;
  origin: WalletOrigin;
  /** Derivation path, for a wallet from a recovery phrase. */
  path?: string;
  createdAt: number;
  /** When the owner confirmed they saved the recovery phrase or key (a created wallet starts unconfirmed). */
  backedUpAt?: number;
  /** The recovery phrase is kept (only for wallets made here: an imported phrase may hold other accounts). */
  hasPhrase: boolean;
}

interface Sealed { v: 1; salt: string; iv: string; ct: string }
interface Stored extends VaultMeta { sealed: Sealed }
export interface VaultSecret { secretKey: Uint8Array; phrase?: string }

const KEY = 'wallet.vault';
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const enc = new TextEncoder();

async function aesKey(secret: string, salt: Uint8Array): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(salt), info: enc.encode('trencher wallet vault v1') },
    ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** Encrypts `plain` under `secret`, bound to `context` (authenticated, not secret). */
export async function seal(secret: string, plain: string, context: string): Promise<Sealed> {
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(context) }, await aesKey(secret, salt), enc.encode(plain));
  return { v: 1, salt: b64(salt), iv: b64(iv), ct: b64(new Uint8Array(ct)) };
}

export async function open(secret: string, s: Sealed, context: string): Promise<string> {
  try {
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(s.iv), additionalData: enc.encode(context) }, await aesKey(secret, unb64(s.salt)), unb64(s.ct));
    return new TextDecoder().decode(pt);
  } catch {
    throw new VaultLocked();
  }
}

export class VaultLocked extends Error {
  constructor() {
    super('the saved wallet can\'t be unlocked: the server secret it was sealed with changed (DASHBOARD_TOKEN or WALLET_VAULT_KEY). '
      + 'Set WALLET_VAULT_KEY to the old value, or remove the wallet here and import it again from its backup');
  }
}

export class WalletVault {
  private kv: KeyValue;
  constructor(sql: Sql, private secret: string | undefined) { this.kv = new KeyValue(sql); }

  /** A server secret exists to seal keys with. */
  get available(): boolean { return !!this.secret && this.secret.length >= 16; }

  meta(): VaultMeta | undefined {
    const s = this.kv.get<Stored>(KEY);
    if (!s) return undefined;
    const { sealed: _sealed, ...meta } = s;
    return meta;
  }

  async save(secretKey: Uint8Array, meta: Omit<VaultMeta, 'hasPhrase'>, phrase?: string): Promise<VaultMeta> {
    if (!this.available) throw new Error('no server secret to protect a wallet with: set DASHBOARD_TOKEN (16+ characters) or WALLET_VAULT_KEY');
    const sealed = await seal(this.secret!, JSON.stringify({ k: bs58.encode(secretKey), p: phrase }), meta.address);
    // Checked after the await, with no await before the write: of two saves sent at once (a double tap on Create),
    // the second is refused rather than replacing a wallet whose phrase was already shown.
    if (this.kv.get<Stored>(KEY)) throw new Error('a wallet is already saved in the app: remove it first');
    const stored: Stored = { ...meta, hasPhrase: !!phrase, sealed };
    this.kv.set(KEY, stored);
    const { sealed: _s, ...out } = stored;
    return out;
  }

  /** The key (and phrase, if kept). Throws VaultLocked when the server secret changed. */
  async unlock(): Promise<VaultSecret | undefined> {
    const s = this.kv.get<Stored>(KEY);
    if (!s) return undefined;
    if (!this.available) throw new VaultLocked();
    const { k, p } = JSON.parse(await open(this.secret!, s.sealed, s.address)) as { k: string; p?: string };
    return { secretKey: bs58.decode(k), phrase: p };
  }

  markBackedUp(now = Date.now()) {
    const s = this.kv.get<Stored>(KEY);
    if (s && !s.backedUpAt) this.kv.set(KEY, { ...s, backedUpAt: now });
  }

  remove() { this.kv.delete(KEY); }

  /** Seals any other secret setting (e.g. a private RPC URL) the same way. */
  async sealValue(name: string, value: string | null) {
    if (value === null) { this.kv.delete(`secret.${name}`); return; }
    if (!this.available) throw new Error('no server secret to protect it with: set DASHBOARD_TOKEN (16+ characters) or WALLET_VAULT_KEY');
    this.kv.set(`secret.${name}`, await seal(this.secret!, value, name));
  }
  async openValue(name: string): Promise<string | undefined> {
    const s = this.kv.get<Sealed>(`secret.${name}`);
    if (!s || !this.available) return undefined;
    try { return await open(this.secret!, s, name); } catch { return undefined; }
  }
  hasValue(name: string) { return this.kv.get(`secret.${name}`) !== undefined; }
}
