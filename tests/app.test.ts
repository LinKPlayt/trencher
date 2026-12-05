import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { Overrides } from '../src/control/overrides.js';
import { SolPrice } from '../src/data/solPrice.js';
import { safeImageUrl } from '../src/data/dexscreener.js';
import { History } from '../src/journal/history.js';
import { PushHub } from '../src/push/hub.js';
import { b64url, encryptPayload, fromB64url, sendPush, vapidJwt, generateVapidKeys } from '../src/push/webpush.js';
import { MarketRegime } from '../src/risk/regime.js';
import { openDb } from '../src/store/db.js';

const enc = new TextEncoder();
const ab = (u: Uint8Array) => u.slice().buffer as ArrayBuffer;

/** A browser-side subscription: its ECDH key pair and auth secret. */
async function fakeBrowser() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey) as ArrayBuffer);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return { kp, sub: { endpoint: 'https://web.push.apple.com/QXYZ', keys: { p256dh: b64url(pub), auth: b64url(auth) } }, pub, auth };
}

/** RFC 8291 decryption, as the push service's client (the phone) does it. */
async function decrypt(body: Uint8Array, kp: CryptoKeyPair, uaPub: Uint8Array, auth: Uint8Array) {
  const salt = body.subarray(0, 16);
  const rs = new DataView(body.buffer, body.byteOffset).getUint32(16);
  const idlen = body[20]!;
  const asPub = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const hk = async (s: Uint8Array, ikm: Uint8Array, info: Uint8Array, n: number) => new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: ab(s), info: ab(info) }, await crypto.subtle.importKey('raw', ab(ikm), 'HKDF', false, ['deriveBits']), n * 8));
  const asKey = await crypto.subtle.importKey('raw', ab(asPub), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey }, kp.privateKey, 256));
  const ikm = await hk(auth, ecdh, new Uint8Array([...enc.encode('WebPush: info\0'), ...uaPub, ...asPub]), 32);
  const cek = await hk(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hk(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', ab(cek), 'AES-GCM', false, ['decrypt']);
  const pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ab(nonce) }, key, ab(ct)));
  expect(pt.at(-1)).toBe(2); // last-record delimiter
  return { rs, text: new TextDecoder().decode(pt.subarray(0, -1)) };
}

describe('Web Push (RFC 8291 / 8292)', () => {
  it('encrypts a payload the subscriber can decrypt', async () => {
    const b = await fakeBrowser();
    const body = await encryptPayload(b.sub, enc.encode('{"title":"hi"}'));
    const out = await decrypt(body, b.kp, b.pub, b.auth);
    expect(out).toEqual({ rs: 4096, text: '{"title":"hi"}' });
  });

  it('signs a VAPID JWT that verifies with the public key', async () => {
    const keys = await generateVapidKeys();
    const jwt = await vapidJwt('https://web.push.apple.com', 'https://trencher.example', keys);
    const [h, c, s] = jwt.split('.');
    const claims = JSON.parse(new TextDecoder().decode(fromB64url(c!)));
    expect(claims).toMatchObject({ aud: 'https://web.push.apple.com', sub: 'https://trencher.example' });
    const pub = await crypto.subtle.importKey('raw', ab(fromB64url(keys.publicKey)), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, ab(fromB64url(s!)), ab(enc.encode(`${h}.${c}`)))).toBe(true);
  });

  it('sends with the right headers, and the hub prunes gone subscriptions', async () => {
    const b = await fakeBrowser();
    const seen: { url: string; headers: Record<string, string>; body: Uint8Array }[] = [];
    let status = 201;
    const fetchFn = (async (url: string, init: RequestInit) => {
      seen.push({ url, headers: init.headers as Record<string, string>, body: new Uint8Array(init.body as ArrayBuffer) });
      return new Response(null, { status });
    }) as unknown as typeof fetch;

    const keys = await generateVapidKeys();
    const r = await sendPush(b.sub, { title: 't', body: 'b' }, keys, 'https://x.example', { fetchFn });
    expect(r.ok).toBe(true);
    expect(seen[0]!.headers['content-encoding']).toBe('aes128gcm');
    expect(seen[0]!.headers.authorization).toMatch(new RegExp(`^vapid t=.+, k=${keys.publicKey}$`));
    expect(JSON.parse((await decrypt(seen[0]!.body, b.kp, b.pub, b.auth)).text)).toEqual({ title: 't', body: 'b' });

    const db = openDb(':memory:');
    const hub = new PushHub(db, fetchFn);
    hub.subscribe(b.sub, 'iPhone', 'https://trencher.example');
    expect(hub.count).toBe(1);
    expect(await hub.send({ title: 'x', body: 'y' })).toBe(1);
    status = 410;
    expect(await hub.send({ title: 'x', body: 'y' })).toBe(0);
    expect(hub.count).toBe(0);
    expect((await hub.vapid()).publicKey).toBe((await new PushHub(db).vapid()).publicKey); // keys persist
    expect(() => hub.subscribe({ endpoint: 'http://insecure', keys: { p256dh: 'a', auth: 'b' } }, undefined, 'x')).toThrow(/https/);
  });
});

describe('Market regime', () => {
  const cfg = { enabled: true, solCautionPct: 3, solRiskOffPct: 6, coldMedianX60: 0.8 };
  it('goes risk-off on a SOL crash and caution in a cold launch market', () => {
    const db = openDb(':memory:');
    const now = Date.now();
    const sol = new SolPrice(async () => 0);
    sol.add(100, now - 60 * 60_000);
    sol.add(97, now - 30 * 60_000);
    sol.add(92, now);
    const r = new MarketRegime(db, sol, cfg).compute(now);
    expect(r).toMatchObject({ state: 'risk-off', sizeMult: 0 });
    expect(r.sol1hPct).toBeCloseTo(-8);

    const calm = new SolPrice(async () => 0);
    calm.add(100, now - 60 * 60_000); calm.add(101, now);
    for (let i = 0; i < 12; i++) {
      db.run(`INSERT INTO outcomes (mint, first_at, verdict, reasons, price0, liq0, p60, max_mult, min_mult, rugged, next_at, done)
              VALUES (?, ?, 'reject', '', 1, 1, 0.6, 1, 0.5, 0, 0, 1)`, `M${i}`, now - 2 * 3_600_000);
    }
    const cold = new MarketRegime(db, calm, cfg).compute(now);
    expect(cold).toMatchObject({ state: 'caution', sizeMult: 0.5, memeSamples: 12 });
    expect(new MarketRegime(db, calm, { ...cfg, enabled: false }).compute(now).state).toBe('normal');
  });
});

describe('App settings overrides', () => {
  it('validates, persists across restarts, and applies to the live config object', () => {
    const db = openDb(':memory:');
    const c1 = loadConfig({});
    const o = new Overrides(db, c1);
    o.update({ positionSizeSol: 0.05, maxOpenPositions: 5 });
    expect(c1.risk.positionSizeSol).toBe(0.05);
    expect(() => o.update({ stopLossPct: 95 })).toThrow(/between 5 and 60/);
    expect(() => o.update({ maxOpenPositions: 2.5 })).toThrow(/whole number/);
    expect(() => o.update({ nope: 1 })).toThrow(/unknown setting/);
    expect(c1.risk.stopLossPct).toBe(25); // failed update changed nothing

    const c2 = loadConfig({});
    new Overrides(db, c2); // a restart re-applies saved values
    expect(c2.risk).toMatchObject({ positionSizeSol: 0.05, maxOpenPositions: 5 });
    o.update({ positionSizeSol: null });
    expect(c1.risk.positionSizeSol).toBe(0.1);
    o.reset();
    expect(c1.risk.maxOpenPositions).toBe(3);
  });
});

describe('History', () => {
  it('throttles writes and thins long series', () => {
    const db = openDb(':memory:');
    const h = new History(db);
    const t0 = Date.now() - 3 * 86_400_000;
    for (let i = 0; i < 1000; i++) h.recordEquity('paper', { equitySol: 5 + i / 1000, cashSol: 5, exposureSol: 0, solUsd: 100 }, t0 + i * 60_000);
    const pts = h.equity('paper', 7 * 86_400_000, Date.now(), 50);
    expect(pts.length).toBe(50);
    expect(pts.at(-1)!.equitySol).toBeCloseTo(5 + 995 / 1000); // throttled to every 5 min, last kept
    h.recordMark(1, 1.1, 0.11, t0); h.recordMark(1, 1.2, 0.12, t0 + 1000); h.recordMark(1, 1.3, 0.13, t0 + 61_000);
    expect(h.marks(1).map((m) => m.mult)).toEqual([1.1, 1.3]);
    expect(h.marksFor([1, 2])).toEqual({ 1: [{ at: t0, mult: 1.1 }, { at: t0 + 61_000, mult: 1.3 }] });
  });

  it('only accepts token logos from the DexScreener CDN', () => {
    expect(safeImageUrl('https://cdn.dexscreener.com/cms/images/x.png')).toMatch(/^https:\/\/cdn\.dexscreener\.com/);
    expect(safeImageUrl('https://evil.example/x.png')).toBeUndefined();
    expect(safeImageUrl('javascript:alert(1)')).toBeUndefined();
    expect(safeImageUrl('http://cdn.dexscreener.com/x.png')).toBeUndefined();
  });
});
