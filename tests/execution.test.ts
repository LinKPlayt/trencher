import { createHash } from 'node:crypto';
import bs58 from 'bs58';
import { describe, expect, it } from 'vitest';
import { EarlyBlockReconstructor } from '../src/bundles/earlyBlocks.js';
import { SniperRegistry } from '../src/bundles/snipers.js';
import type { SolanaRpc } from '../src/data/rpc.js';
import { RpcError } from '../src/data/rpc.js';
import { DISCRIMINATORS } from '../src/discovery/pumpfunChain.js';
import type { WatchEntry } from '../src/discovery/watchlist.js';
import { effectiveLimits, HARD_LIMITS, LiveExecutor } from '../src/execution/live.js';
import { Signer, verify } from '../src/execution/signer.js';
import { parseTransaction, signTransaction, toBase64 } from '../src/execution/transaction.js';

// Deterministic test key (never funded).
const SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

/** Builds a minimal v0 transaction: 1 signature slot, header [1,0,1], keys, blockhash, no instructions, no lookups. */
function fakeTx(feePayer: Uint8Array, extraKeys = 1, requiredSigners = 1) {
  const keys = [feePayer, ...Array.from({ length: extraKeys }, (_, i) => new Uint8Array(32).fill(i + 7))];
  const msg = [0x80, requiredSigners, 0, 1, keys.length, ...keys.flatMap((k) => [...k]), ...new Array(32).fill(9), 0, 0];
  return new Uint8Array([requiredSigners, ...new Array(64 * requiredSigners).fill(0), ...msg]);
}

describe('Signer / transaction signing (WebCrypto Ed25519)', () => {
  it('derives the same address from a 32-byte seed, a 64-byte key and a JSON keypair', async () => {
    const a = await Signer.fromSecret(SEED);
    const full = new Uint8Array([...SEED, ...a.publicKey]);
    const b = await Signer.fromSecret(bs58.encode(full));
    const c = await Signer.fromSecret(JSON.stringify([...full]));
    expect(b.address).toBe(a.address);
    expect(c.address).toBe(a.address);
  });

  it('rejects a keypair whose public half does not match', async () => {
    const bad = new Uint8Array([...SEED, ...new Uint8Array(32).fill(1)]);
    await expect(Signer.fromSecret(bad)).rejects.toThrow(/inconsistent/);
  });

  it('signs the message of a Jupiter-style v0 transaction in the fee-payer slot', async () => {
    const s = await Signer.fromSecret(SEED);
    const tx = fakeTx(s.publicKey);
    const { signed, signature } = await signTransaction(toBase64(tx), s);
    const p = parseTransaction(signed);
    expect(p.accountKeys[0]).toBe(s.address);
    const sig = signed.subarray(1, 65);
    expect(bs58.encode(sig)).toBe(signature);
    expect(await verify(s.publicKey, p.message, sig)).toBe(true);
  });

  it('refuses transactions where we are not the fee payer or not the only signer', async () => {
    const s = await Signer.fromSecret(SEED);
    await expect(signTransaction(toBase64(fakeTx(new Uint8Array(32).fill(3))), s)).rejects.toThrow(/fee payer/);
    await expect(signTransaction(toBase64(fakeTx(s.publicKey, 2, 2)), s)).rejects.toThrow(/2 signers/);
  });
});

describe('Live executor guard rails', () => {
  it('config can only lower the compiled-in hard limits', () => {
    const L = effectiveLimits({ maxTradeSol: 50, maxDailySpendSol: 0.2, priorityFeeMaxLamports: 1e9, slippageBps: 5000 });
    expect(L).toEqual({ maxTradeSol: HARD_LIMITS.maxTradeSol, maxDailySpendSol: 0.2, priorityFeeMaxLamports: HARD_LIMITS.maxPriorityFeeLamports, slippageBps: HARD_LIMITS.maxSlippageBps });
  });

  it('refuses buys above the per-trade and daily caps before touching the network', async () => {
    const s = await Signer.fromSecret(SEED);
    const noNet = { call: () => { throw new Error('network used'); } } as unknown as SolanaRpc;
    const ex = new LiveExecutor({} as never, noNet, s, { maxTradeSol: 0.05, maxDailySpendSol: 0.1, priorityFeeMaxLamports: 1, slippageBps: 300 }, () => 0.08);
    await expect(ex.buy('M', 0.06)).rejects.toThrow(/per-trade cap/);
    await expect(ex.buy('M', 0.05)).rejects.toThrow(/daily spend cap/);
  });
});

describe('pump.fun discriminators', () => {
  it('match sha256("event:<Name>")[0..8]', () => {
    for (const [name, bytes] of Object.entries(DISCRIMINATORS)) {
      expect([...createHash('sha256').update(`event:${name}`).digest().subarray(0, 8)]).toEqual(bytes);
    }
  });
});

describe('EarlyBlockReconstructor', () => {
  const MINT = bs58.encode(new Uint8Array(32).fill(5));
  const tradeLog = (wallet: Uint8Array, tokens: bigint, isBuy = true) => {
    const b = Buffer.alloc(89);
    Buffer.from(DISCRIMINATORS.TradeEvent).copy(b, 0);
    bs58.decode(MINT).forEach((x, i) => (b[8 + i] = x));
    b.writeBigUInt64LE(1_000_000_000n, 40);
    b.writeBigUInt64LE(tokens, 48);
    b[56] = isBuy ? 1 : 0;
    Buffer.from(wallet).copy(b, 57);
    return `Program data: ${b.toString('base64')}`;
  };
  const W = (n: number) => new Uint8Array(32).fill(n);

  it('rebuilds creation-block bundles and snipers from getBlock', async () => {
    const blocks: Record<number, unknown> = {
      100: { transactions: [
        { transaction: { signatures: ['create'] }, meta: { err: null, logMessages: [tradeLog(W(1), 50_000_000_000_000n)] } }, // dev 5%
        { transaction: { signatures: ['bundle'] }, meta: { err: null, logMessages: [tradeLog(W(2), 60_000_000_000_000n), tradeLog(W(3), 60_000_000_000_000n)] } },
        { transaction: { signatures: ['failed'] }, meta: { err: { x: 1 }, logMessages: [tradeLog(W(4), 1n)] } },
      ] },
      102: { transactions: [{ transaction: { signatures: ['snipe'] }, meta: { err: null, logMessages: [tradeLog(W(5), 10_000_000_000_000n)] } }] },
    };
    const rpc = {
      call: async (method: string, params: unknown[]) => {
        if (method === 'getTransaction') return { slot: 100 };
        const slot = params[0] as number;
        if (slot === 101) throw new RpcError('getBlock', -32007, 'slot skipped');
        return blocks[slot] ?? null;
      },
    } as unknown as SolanaRpc;
    const snipers = new SniperRegistry();
    const r = new EarlyBlockReconstructor(rpc, 2, snipers);
    const entry = { mint: MINT, platform: 'pump.fun', createSignature: 'create', creator: bs58.encode(W(1)), devWallets: [bs58.encode(W(1))],
      sources: [], state: 'queued', nextCheckAt: 0, checks: 0, firstSeenAt: 0 } as WatchEntry;
    const early = (await r.reconstruct(entry))!;
    expect(early).toMatchObject({ createSlot: 100, windowSlots: 2, complete: true, multiWalletTxs: 1 });
    const byWallet = Object.fromEntries(early.buyers.map((b) => [b.wallet, b]));
    expect(byWallet[bs58.encode(W(1))]).toMatchObject({ isDev: true, firstSlotOffset: 0 });
    expect(byWallet[bs58.encode(W(2))]).toMatchObject({ sharedTx: true, firstSlotOffset: 0, netPct: 6 });
    expect(byWallet[bs58.encode(W(5))]).toMatchObject({ firstSlotOffset: 2, netPct: 1 });
    expect(byWallet[bs58.encode(W(4))]).toBeUndefined(); // failed tx ignored
    expect(snipers.creatorsSniped(bs58.encode(W(2)))).toBe(1);
    expect(await r.reconstruct(entry)).toBeUndefined(); // attempted once only
  });

  it('skips launches it cannot locate', async () => {
    const r = new EarlyBlockReconstructor({} as SolanaRpc, 2);
    expect(await r.reconstruct({ mint: 'x', platform: 'dexscreener' } as WatchEntry)).toBeUndefined();
    expect(await r.reconstruct({ mint: 'y', platform: 'pump.fun' } as WatchEntry)).toBeUndefined();
  });
});
