import bs58 from 'bs58';
import type { Signer } from './signer.js';

/**
 * Just enough of the Solana transaction wire format to sign a transaction built by Jupiter:
 *   [compact-u16 n][n x 64-byte signatures][message]
 *   message (legacy or v0): [0x80|version]? [header: 3 bytes] [compact-u16 k][k x 32-byte account keys] ...
 */
export interface ParsedTx {
  signatureCount: number;
  messageOffset: number;
  message: Uint8Array;
  requiredSigners: number;
  accountKeys: string[];
}

function readCompactU16(b: Uint8Array, o: number): [value: number, size: number] {
  let value = 0, size = 0;
  for (;;) {
    const byte = b[o + size];
    if (byte === undefined) throw new Error('truncated compact-u16');
    value |= (byte & 0x7f) << (7 * size);
    size++;
    if ((byte & 0x80) === 0) break;
    if (size > 3) throw new Error('bad compact-u16');
  }
  return [value, size];
}

export function parseTransaction(tx: Uint8Array): ParsedTx {
  const [n, sz] = readCompactU16(tx, 0);
  const messageOffset = sz + n * 64;
  const message = tx.subarray(messageOffset);
  let o = 0;
  if ((message[0]! & 0x80) !== 0) {
    if ((message[0]! & 0x7f) !== 0) throw new Error(`unsupported message version ${message[0]! & 0x7f}`);
    o = 1;
  }
  const requiredSigners = message[o]!;
  o += 3;
  const [k, ksz] = readCompactU16(message, o);
  o += ksz;
  const accountKeys: string[] = [];
  for (let i = 0; i < k; i++) accountKeys.push(bs58.encode(message.subarray(o + i * 32, o + (i + 1) * 32)));
  if (n !== requiredSigners) throw new Error(`signature slots (${n}) != required signers (${requiredSigners})`);
  return { signatureCount: n, messageOffset, message, requiredSigners, accountKeys };
}

/**
 * Signs a serialized transaction as `signer`. Refuses unless the signer is the fee payer and the
 * only required signer: a transaction needing other signatures is not one we built.
 */
export async function signTransaction(base64: string, signer: Signer): Promise<{ signed: Uint8Array; signature: string }> {
  const tx = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const p = parseTransaction(tx);
  if (p.accountKeys[0] !== signer.address) throw new Error(`fee payer ${p.accountKeys[0]} is not our wallet ${signer.address}`);
  if (p.requiredSigners !== 1) throw new Error(`transaction requires ${p.requiredSigners} signers; expected only ours`);
  const sig = await signer.sign(p.message);
  const signed = new Uint8Array(tx);
  signed.set(sig, p.messageOffset - 64 * p.signatureCount);
  return { signed, signature: bs58.encode(sig) };
}

export const toBase64 = (b: Uint8Array) => {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
};
