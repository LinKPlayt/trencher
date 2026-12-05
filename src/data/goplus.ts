import { getJson } from './http.js';
import type { SecondOpinion } from '../types.js';

const BASE = 'https://api.gopluslabs.io/api/v1/solana/token_security';

interface Auth { address?: string; malicious_address?: number }
interface Flag { status?: string; authority?: Auth[]; metadata_upgrade_authority?: Auth[] }

/** Subset of GoPlus's Solana token-security response. All optional: treat anything unexpected as "not flagged". */
export interface GoPlusToken {
  balance_mutable_authority?: Flag;
  closable?: Flag;
  default_account_state?: string;
  default_account_state_upgradable?: Flag;
  freezable?: Flag;
  mintable?: Flag;
  metadata_mutable?: Flag;
  non_transferable?: string;
  transfer_fee?: Record<string, unknown> | null;
  transfer_fee_upgradable?: Flag;
  transfer_hook?: unknown[] | null;
  transfer_hook_upgradable?: Flag;
  creators?: Auth[] | null;
  trusted_token?: number;
}

/**
 * Turns a GoPlus report into hard red flags (any one vetoes the trade) and softer warnings.
 * This is an independent second opinion next to RugCheck and our own on-chain read: it adds
 * "can be switched on later" traps (upgradable fee/hook/frozen-by-default), balance-mutable and
 * closable authorities, and authorities GoPlus has flagged as malicious.
 */
export function evaluateGoPlus(t: GoPlusToken): { flags: string[]; warnings: string[] } {
  const flags: string[] = [];
  const warnings: string[] = [];
  const on = (f?: Flag) => f?.status === '1';
  if (on(t.balance_mutable_authority)) flags.push('an authority can change token balances');
  if (on(t.closable)) flags.push('token can be closed by an authority');
  if (on(t.mintable)) flags.push('mintable');
  if (on(t.freezable)) flags.push('freezable');
  if (t.default_account_state === '2') flags.push('new token accounts start frozen');
  if (on(t.default_account_state_upgradable)) flags.push('default account state can be changed (can freeze new holders)');
  if (t.non_transferable === '1') flags.push('non-transferable');
  const fee = transferFeeRate(t.transfer_fee);
  if (fee > 0) flags.push(`transfer fee ${(fee * 100).toFixed(2)}%`);
  if (on(t.transfer_fee_upgradable)) flags.push('transfer fee can be added later');
  if (Array.isArray(t.transfer_hook) && t.transfer_hook.length > 0) flags.push('transfer hook');
  if (on(t.transfer_hook_upgradable)) flags.push('transfer hook can be added later');

  const authorities = [
    t.balance_mutable_authority, t.closable, t.freezable, t.mintable, t.default_account_state_upgradable,
    t.transfer_fee_upgradable, t.transfer_hook_upgradable,
  ].flatMap((f) => f?.authority ?? []);
  authorities.push(...(t.metadata_mutable?.metadata_upgrade_authority ?? []), ...(t.creators ?? []));
  if (authorities.some((a) => a?.malicious_address === 1)) flags.push('an authority or creator address is flagged malicious');

  if (on(t.metadata_mutable)) warnings.push('metadata mutable');
  return { flags, warnings };
}

/** Highest current or scheduled fee rate (0.01 = 1%). An entry with a 0% fee is not a trap by itself
 *  (the upgradable flag covers "can be raised later"). Unknown shapes count as a fee: fail closed. */
export function transferFeeRate(f: GoPlusToken['transfer_fee']): number {
  if (!f || Object.keys(f).length === 0) return 0;
  const rates: unknown[] = [];
  const cur = (f as { current_fee_rate?: { fee_rate?: unknown } }).current_fee_rate;
  if (cur) rates.push(cur.fee_rate);
  const sched = (f as { scheduled_fee_rate?: { fee_rate?: unknown }[] }).scheduled_fee_rate;
  if (Array.isArray(sched)) for (const s of sched) rates.push(s?.fee_rate);
  if (rates.length === 0) return 1;
  const nums = rates.map((r) => Number(r));
  return nums.some((n) => !Number.isFinite(n)) ? 1 : Math.max(0, ...nums);
}

/** Never throws: an outage or a token GoPlus hasn't indexed yet comes back as `indexed: false`. */
export async function goPlusCheck(mint: string, fetchJson: typeof getJson = getJson): Promise<SecondOpinion> {
  try {
    const r = await fetchJson<{ code?: number; message?: string; result?: Record<string, GoPlusToken> }>(
      `${BASE}?contract_addresses=${encodeURIComponent(mint)}`, { minIntervalMs: 2_000, timeoutMs: 8_000, retries: 1 });
    const t = r.result?.[mint];
    if (r.code !== 1 || !t || Object.keys(t).length === 0) return { source: 'goplus', indexed: false, flags: [], warnings: [], error: r.code !== 1 ? r.message : undefined };
    return { source: 'goplus', indexed: true, ...evaluateGoPlus(t) };
  } catch (err) {
    return { source: 'goplus', indexed: false, flags: [], warnings: [], error: String(err).slice(0, 200) };
  }
}
