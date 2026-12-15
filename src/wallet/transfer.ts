import bs58 from 'bs58';
import { sleep } from '../data/http.js';
import type { SolanaRpc } from '../data/rpc.js';
import { signTransaction, toBase64 } from '../execution/transaction.js';
import type { Signer } from '../execution/signer.js';

/** A plain SOL transfer (System Program), built and signed here: no swap service involved. */

export const LAMPORTS = 1_000_000_000;
/** Base fee of a one-signature transaction. */
export const TRANSFER_FEE_LAMPORTS = 5_000;
/** The least a wallet with no data may hold unless it holds nothing (rent exemption). */
export const RENT_EXEMPT_MIN_LAMPORTS = 890_880;
const SYSTEM_PROGRAM = new Uint8Array(32);

const compactU16 = (n: number) => {
  const out: number[] = [];
  for (;;) { const b = n & 0x7f; n >>= 7; if (n === 0) { out.push(b); return out; } out.push(b | 0x80); }
};

/** One instruction of a legacy message: the program, its accounts (in order) and its data. */
export interface Instruction {
  program: Uint8Array;
  accounts: { key: Uint8Array; writable: boolean; signer?: boolean }[];
  data: Uint8Array;
}

const hex = (k: Uint8Array) => Array.from(k, (b) => b.toString(16).padStart(2, '0')).join('');

/**
 * Compiles instructions into a legacy message paid (and signed) by `payer` alone. Accounts are ordered as the runtime
 * requires: the payer, then other writable accounts, then read-only ones (program ids among them).
 */
export function compileMessage(payer: Uint8Array, instructions: Instruction[], recentBlockhash: Uint8Array): Uint8Array {
  if (payer.length !== 32 || recentBlockhash.length !== 32) throw new Error('addresses and blockhash must be 32 bytes');
  const keys = new Map<string, { key: Uint8Array; writable: boolean }>([[hex(payer), { key: payer, writable: true }]]);
  const add = (key: Uint8Array, writable: boolean) => {
    if (key.length !== 32) throw new Error('addresses must be 32 bytes');
    const k = keys.get(hex(key));
    if (k) k.writable ||= writable; else keys.set(hex(key), { key, writable });
  };
  for (const ix of instructions) {
    for (const a of ix.accounts) {
      if (a.signer && hex(a.key) !== hex(payer)) throw new Error('only the payer can sign');
      add(a.key, a.writable);
    }
    add(ix.program, false);
  }
  const [first, ...rest] = [...keys.values()];
  const ordered = [first!, ...rest.filter((k) => k.writable), ...rest.filter((k) => !k.writable)];
  const index = new Map(ordered.map((k, i) => [hex(k.key), i]));
  const body: number[] = [];
  for (const ix of instructions) {
    body.push(index.get(hex(ix.program))!, ...compactU16(ix.accounts.length), ...ix.accounts.map((a) => index.get(hex(a.key))!),
      ...compactU16(ix.data.length), ...ix.data);
  }
  return Uint8Array.from([
    1, 0, ordered.filter((k) => !k.writable).length, // one signer (the payer, writable), no read-only signers
    ...compactU16(ordered.length), ...ordered.flatMap((k) => [...k.key]),
    ...recentBlockhash,
    ...compactU16(instructions.length), ...body,
  ]);
}

/** The legacy message for `from` paying `lamports` to `to`. */
export function transferMessage(from: Uint8Array, to: Uint8Array, lamports: bigint, recentBlockhash: Uint8Array): Uint8Array {
  if (from.length !== 32 || to.length !== 32 || recentBlockhash.length !== 32) throw new Error('addresses and blockhash must be 32 bytes');
  if (lamports <= 0n || lamports >= 2n ** 64n) throw new Error('amount out of range');
  if (hex(from) === hex(to)) throw new Error('sending to itself');
  const data = new Uint8Array(12);
  const dv = new DataView(data.buffer);
  dv.setUint32(0, 2, true); // SystemInstruction::Transfer
  dv.setBigUint64(4, lamports, true);
  return compileMessage(from, [{ program: SYSTEM_PROGRAM, accounts: [{ key: from, writable: true, signer: true }, { key: to, writable: true }], data }], recentBlockhash);
}

/** A signed transaction for a message paid by `signer`, ready to send (base64), and its signature (the transaction id). */
export async function signMessage(signer: Signer, msg: Uint8Array) {
  const unsigned = Uint8Array.from([...compactU16(1), ...new Uint8Array(64), ...msg]);
  if (unsigned.length > 1232) throw new Error('transaction too large');
  const { signed, signature } = await signTransaction(toBase64(unsigned), signer);
  return { wire: toBase64(signed), signature };
}

/** A signed transfer, ready to send (base64), and its signature (the transaction id). */
export async function signedTransfer(signer: Signer, to: string, lamports: bigint, recentBlockhash: string) {
  return signMessage(signer, transferMessage(signer.publicKey, bs58.decode(to), lamports, bs58.decode(recentBlockhash)));
}

export interface SendResult { signature: string; confirmed: boolean; error?: string }

/**
 * Signs and sends the message `build` makes for a fresh blockhash, and waits up to `waitMs` for confirmation.
 * Preflight is on, so a transaction the chain would reject fails before it's broadcast.
 */
export async function sendMessage(rpc: SolanaRpc, signer: Signer, build: (blockhash: Uint8Array) => Uint8Array, waitMs = 40_000): Promise<SendResult> {
  const { value } = await rpc.call<{ value: { blockhash: string; lastValidBlockHeight: number } }>('getLatestBlockhash', [{ commitment: 'confirmed' }]);
  const { wire, signature } = await signMessage(signer, build(bs58.decode(value.blockhash)));
  const send = () => rpc.call<string>('sendTransaction', [wire, { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 3 }]);
  await send();
  const deadline = Date.now() + waitMs;
  let polls = 0;
  while (Date.now() < deadline) {
    await sleep(1_500);
    const st = await rpc.call<{ value: ({ err: unknown; confirmationStatus?: string } | null)[] }>('getSignatureStatuses', [[signature], { searchTransactionHistory: false }]);
    const s = st.value[0];
    if (s?.err) return { signature, confirmed: false, error: `failed on-chain: ${JSON.stringify(s.err)}` };
    if (s && (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized')) return { signature, confirmed: true };
    if (++polls % 6 === 0) await send().catch(() => undefined); // rebroadcast now and then; the same signature can't land twice
  }
  return { signature, confirmed: false };
}

export interface TransferResult extends SendResult { lamports: number }

/** Sends `lamports` from the signer's wallet to `to` and waits up to `waitMs` for confirmation. */
export async function sendTransfer(rpc: SolanaRpc, signer: Signer, to: string, lamports: number, waitMs = 40_000): Promise<TransferResult> {
  const dest = bs58.decode(to);
  const r = await sendMessage(rpc, signer, (bh) => transferMessage(signer.publicKey, dest, BigInt(lamports), bh), waitMs);
  return { ...r, lamports };
}
