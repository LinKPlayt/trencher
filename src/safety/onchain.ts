import type { SolanaRpc } from '../data/rpc.js';

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EnTJfdTJqVLkUj7ihoN1';

export interface MintCheck {
  /** Reasons the buy must not happen; empty = OK. */
  problems: string[];
  program: 'spl-token' | 'token-2022' | 'unknown';
}

interface ParsedExt { extension: string; state?: Record<string, unknown> }
interface ParsedMint {
  owner: string;
  data: { parsed?: { type?: string; info?: { mintAuthority?: string | null; freezeAuthority?: string | null; extensions?: ParsedExt[] } } };
}

/**
 * Last-moment, trustless check of the mint account straight from the chain, run immediately before a buy.
 * RugCheck's data can lag; a mint or freeze authority, a permanent delegate, an active transfer hook or a
 * frozen default account state each make a token a trap regardless of what the screener saw minutes ago.
 */
export async function checkMintOnChain(rpc: SolanaRpc, mint: string): Promise<MintCheck> {
  const res = await rpc.call<{ value: ParsedMint | null }>('getAccountInfo', [mint, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
  return evaluateMint(res?.value ?? null);
}

export function evaluateMint(acct: ParsedMint | null): MintCheck {
  if (!acct) return { problems: ['mint account not found'], program: 'unknown' };
  const program = acct.owner === TOKEN_PROGRAM ? 'spl-token' : acct.owner === TOKEN_2022_PROGRAM ? 'token-2022' : 'unknown';
  const info = acct.data?.parsed?.type === 'mint' ? acct.data.parsed.info : undefined;
  if (program === 'unknown' || !info) return { problems: [`not a standard token mint (owner ${acct.owner})`], program };

  const problems: string[] = [];
  if (info.mintAuthority) problems.push(`mint authority active on-chain (${info.mintAuthority})`);
  if (info.freezeAuthority) problems.push(`freeze authority active on-chain (${info.freezeAuthority})`);
  for (const e of info.extensions ?? []) {
    const s = e.state ?? {};
    switch (e.extension) {
      case 'permanentDelegate': if (s.delegate) problems.push('permanent delegate set'); break;
      case 'transferHook': if (s.programId) problems.push(`transfer hook program ${String(s.programId)}`); break;
      case 'nonTransferable': problems.push('non-transferable'); break;
      case 'pausableConfig': case 'pausable': problems.push('pausable token'); break;
      case 'defaultAccountState': if (s.accountState === 'frozen') problems.push('new token accounts start frozen'); break;
      case 'transferFeeConfig': {
        const bps = Number((s.newerTransferFee as { transferFeeBasisPoints?: number } | undefined)?.transferFeeBasisPoints ?? 0);
        if (bps > 0) problems.push(`transfer fee ${(bps / 100).toFixed(2)}%`);
        break;
      }
    }
  }
  return { problems, program };
}
