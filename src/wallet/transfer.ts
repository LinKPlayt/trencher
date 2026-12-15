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

/** The legacy message for `from` paying `lamports` to `to`. */
export function transferMessage(from: Uint8Array, to: Uint8Array, lamports: bigint, recentBlockhash: Uint8Array): Uint8Array {
  if (from.length !== 32 || to.length !== 32 || recentBlockhash.length !== 32) throw new Error('addresses and blockhash must be 32 bytes');
  if (lamports <= 0n || lamports >= 2n ** 64n) throw new Error('amount out of range');
  const data = new Uint8Array(12);
  const dv = new DataView(data.buffer);
  dv.setUint32(0, 2, true); // SystemInstruction::Transfer
  dv.setBigUint64(4, lamports, true);
  return Uint8Array.from([
    1, 0, 1, // one signer (writable); no read-only signers; one read-only account (the program)
    ...compactU16(3), ...from, ...to, ...SYSTEM_PROGRAM,
    ...recentBlockhash,
    ...compactU16(1), 2, ...compactU16(2), 0, 1, ...compactU16(data.length), ...data,
  ]);
}

/** A signed transfer, ready to send (base64), and its signature (the transaction id). */
export async function signedTransfer(signer: Signer, to: string, lamports: bigint, recentBlockhash: string) {
  const msg = transferMessage(signer.publicKey, bs58.decode(to), lamports, bs58.decode(recentBlockhash));
  const unsigned = Uint8Array.from([...compactU16(1), ...new Uint8Array(64), ...msg]);
  const { signed, signature } = await signTransaction(toBase64(unsigned), signer);
  return { wire: toBase64(signed), signature };
}

export interface TransferResult { signature: string; lamports: number; confirmed: boolean; error?: string }

/**
 * Sends `lamports` from the signer's wallet to `to` and waits up to `waitMs` for confirmation. Preflight is on, so a
 * transfer the chain would reject (not enough SOL) fails before it's broadcast.
 */
export async function sendTransfer(rpc: SolanaRpc, signer: Signer, to: string, lamports: number, waitMs = 40_000): Promise<TransferResult> {
  const { value } = await rpc.call<{ value: { blockhash: string; lastValidBlockHeight: number } }>('getLatestBlockhash', [{ commitment: 'confirmed' }]);
  const { wire, signature } = await signedTransfer(signer, to, BigInt(lamports), value.blockhash);
  const send = () => rpc.call<string>('sendTransaction', [wire, { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 3 }]);
  await send();
  const deadline = Date.now() + waitMs;
  let polls = 0;
  while (Date.now() < deadline) {
    await sleep(1_500);
    const st = await rpc.call<{ value: ({ err: unknown; confirmationStatus?: string } | null)[] }>('getSignatureStatuses', [[signature], { searchTransactionHistory: false }]);
    const s = st.value[0];
    if (s?.err) return { signature, lamports, confirmed: false, error: `failed on-chain: ${JSON.stringify(s.err)}` };
    if (s && (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized')) return { signature, lamports, confirmed: true };
    if (++polls % 6 === 0) await send().catch(() => undefined); // rebroadcast now and then; the same signature can't land twice
  }
  return { signature, lamports, confirmed: false };
}
