import { LIVE_ACK_PHRASE } from '../config.js';
import { DEFAULT_RPC_FALLBACKS } from '../data/rpc.js';
import { KeyValue, type Sql } from '../store/sql.js';
import type { WalletVault } from './vault.js';

/**
 * Going live from the app: the mode switch, the real-money acknowledgement and a private RPC are saved in the database
 * (the RPC URL sealed in the vault, since it usually carries an API key) and laid over the deployed config at start.
 *
 * The app's mode choice remembers which TRADING_MODE was deployed when it was made. Deploying a different TRADING_MODE
 * drops the choice, so the config file stays in charge whenever it changes.
 */

export const MODE_KEY = 'mode.choice';
export const ACK_KEY = 'live.ack';
export const RPC_SECRET = 'rpcUrl';

export interface ModeChoice { mode: 'paper' | 'live'; envMode: string; at: number }
export interface AppSettingsState {
  /** The mode chosen in the app, if it applies to this deploy. */
  modeChoice?: 'paper' | 'live';
  /** The real-money acknowledgement was given in the app. */
  ackInApp: boolean;
  /** A private RPC was saved in the app (its URL is never shown). */
  rpcInApp?: { host: string };
}

const deployedMode = (env: Record<string, unknown>) => String(env.TRADING_MODE ?? 'paper');

export async function withAppSettings(env: Record<string, unknown>, sql: Sql, vault: WalletVault): Promise<{ env: Record<string, unknown>; state: AppSettingsState }> {
  const kv = new KeyValue(sql);
  const out: Record<string, unknown> = { ...env };
  const state: AppSettingsState = { ackInApp: false };
  const choice = kv.get<ModeChoice>(MODE_KEY);
  if (choice && choice.envMode === deployedMode(env)) { out.TRADING_MODE = choice.mode; state.modeChoice = choice.mode; }
  if (kv.get<{ at: number }>(ACK_KEY)) { out.LIVE_TRADING_ACK = LIVE_ACK_PHRASE; state.ackInApp = true; }
  const rpc = await vault.openValue(RPC_SECRET);
  if (rpc) {
    // The app's RPC goes first; the deployed one and the free endpoints stay as fallbacks.
    const fallbacks = [env.RPC_URL, ...String(env.RPC_FALLBACK_URLS ?? DEFAULT_RPC_FALLBACKS.join(',')).split(',')]
      .map((x) => String(x ?? '').trim()).filter((x) => x && x !== rpc);
    out.RPC_URL = rpc;
    out.RPC_FALLBACK_URLS = [...new Set(fallbacks)].join(',');
    state.rpcInApp = { host: hostOf(rpc) };
  }
  return { env: out, state };
}

export function saveModeChoice(sql: Sql, env: Record<string, unknown>, mode: 'paper' | 'live') {
  const kv = new KeyValue(sql);
  // Choosing what's deployed anyway clears the choice: nothing to remember.
  if (mode === deployedMode(env)) kv.delete(MODE_KEY);
  else kv.set(MODE_KEY, { mode, envMode: deployedMode(env), at: Date.now() } satisfies ModeChoice);
}

export function saveAck(sql: Sql, given: boolean) {
  const kv = new KeyValue(sql);
  if (given) kv.set(ACK_KEY, { at: Date.now() }); else kv.delete(ACK_KEY);
}

export const hostOf = (url: string) => { try { return new URL(url).host; } catch { return 'invalid URL'; } };
