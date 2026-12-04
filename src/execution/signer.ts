import bs58 from 'bs58';

/** Copy into a plain ArrayBuffer-backed view (WebCrypto's BufferSource type rejects shared buffers). */
const ab = (u: Uint8Array) => new Uint8Array(u);

/**
 * Ed25519 signing with WebCrypto (Node 20+ and Cloudflare Workers), so live trading needs no
 * runtime-specific crypto and no web3.js. The secret never leaves this object.
 */
export class Signer {
  private constructor(private key: CryptoKey, readonly publicKey: Uint8Array, readonly address: string) {}

  /**
   * Accepts a 64-byte Solana secret key (seed || pubkey) as base58 or a JSON byte array
   * (the format of `solana-keygen` keypair files), or a 32-byte seed.
   */
  static async fromSecret(secret: string | Uint8Array): Promise<Signer> {
    const bytes = typeof secret === 'string' ? parseSecret(secret) : secret;
    if (bytes.length !== 64 && bytes.length !== 32) throw new Error(`secret key must be 64 (or 32) bytes, got ${bytes.length}`);
    const seed = bytes.subarray(0, 32);
    const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

    // Derive the public key from the seed (via a PKCS8 import) rather than trusting the second half.
    const pkcs8 = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20, ...seed]);
    const tmp = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, true, ['sign']);
    const jwk = (await crypto.subtle.exportKey('jwk', tmp)) as JsonWebKey;
    const pub = Uint8Array.from(atob(jwk.x!.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    if (bytes.length === 64 && !bytes.subarray(32).every((b, i) => b === pub[i])) {
      throw new Error('secret key is inconsistent: its public half does not match the seed');
    }
    const key = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', d: b64u(seed), x: jwk.x }, { name: 'Ed25519' }, false, ['sign']);
    return new Signer(key, pub, bs58.encode(pub));
  }

  async sign(message: Uint8Array): Promise<Uint8Array> {
    return new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, this.key, ab(message)));
  }
}

function parseSecret(s: string): Uint8Array {
  const t = s.trim();
  if (t.startsWith('[')) return Uint8Array.from(JSON.parse(t) as number[]);
  return bs58.decode(t);
}

/** Verifies an Ed25519 signature (used by tests and as a self-check before sending). */
export async function verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): Promise<boolean> {
  const key = await crypto.subtle.importKey('raw', ab(publicKey), { name: 'Ed25519' }, false, ['verify']);
  return crypto.subtle.verify({ name: 'Ed25519' }, key, ab(signature), ab(message));
}
