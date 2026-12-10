# Real-time discovery

Trencher learns about tokens from several independent sources at once, de-duplicates them, and feeds a **watchlist**. The watchlist decides *when* each token is worth spending rate-limited API calls on.

```
 PumpPortal WS ─┐                          ┌─ launch      → track only (creator, dev buy, launch time)
 Solana RPC WS ─┼─► DiscoveryHub (dedupe) ─┼─ graduation  → queue, first check after MIN_TOKEN_AGE
 DexScreener   ─┘   + CreatorRegistry      └─ listing     → queue now
                                                   │
                     every tick: due entries ──► batched DexScreener (30/call) ──► stage-1 pre-screen
                                                   │                                 (no per-token calls)
                                                   └─► survivors ──► RugCheck + Jupiter (capped per tick)
```

## Sources

| id | what | trust | notes |
|---|---|---|---|
| `pumpportal` | `wss://pumpportal.fun/api/data`: `subscribeNewToken` + `subscribeMigration` | third-party relay | Usually first by ~0.5–1 s. In testing it delivered only about a third of the launches the chain saw. Only one connection per client is allowed. |
| `chain` | Solana RPC `logsSubscribe` on the pump.fun program. Decodes Anchor events from `Program data:` logs: `CreateEvent` (launch, including Token-2022 `CreateV2`), the creator's first `TradeEvent` (dev buy), `CompleteEvent` and `CompletePumpAmmMigrationEvent` (graduation + pool) | **trustless** | The most complete source. Uses heavy bandwidth (pump.fun emits many logs per second): use a private RPC in production. |
| `dexscreener` | Polls latest profiles and boosts every 60 s | aggregator | Biased toward paid listings, but covers non-pump.fun tokens. |

The decoders are tested against real mainnet transactions in `tests/fixtures/`.

The graduation play ([STRATEGY.md](STRATEGY.md#the-graduation-play)) has its own feed: Jupiter's free token data API
(`datapi.jup.ag`), polled every full loop for pump.fun curves between 78% and 99.5% sold that traded in the last 5
minutes, and for the graduation time of curves it holds. It doesn't use the watchlist, so it keeps working while
PumpPortal or the chain stream is down; a migration event from them is only a second source for the exit.

## Why we wait for graduation by default

pump.fun creates about 50k tokens a day, and almost all of them die on the bonding curve. While a token is on the curve, the dev can't pull liquidity, but holder and price data change very quickly. **Graduation** (the curve fills, about 85 SOL, and migrates to an AMM pool) is the first point where the token has real, measurable liquidity. So by default:

- **Launches** are tracked in memory only. They record the creator, dev buy and launch time, and feed the serial-creator counter.
- **Graduations** are queued, and the first check happens once the new pool is `MIN_TOKEN_AGE_MINUTES` old, after the usual post-migration dump. Any token found to be only too young (for example a DexScreener listing) is rechecked when its pool reaches that age, and the wait doesn't count against its checks.
- To also screen tokens still on the curve, set `ENTRY_ON_BONDING_CURVE=true` (not recommended).

## Watchlist scheduling

- Due entries are pre-screened in batches with **one DexScreener call per 30 tokens**, using stage-1 filters only (liquidity, age, launch context).
- Only survivors get the expensive RugCheck and Jupiter checks, capped at `MAX_SCREENS_PER_TICK`.
- **Permanent failures** drop the token: rugged, active mint or freeze authority, dangerous Token-2022 extensions, serial creator.
- **Transient failures** reschedule it with backoff: 2 → 4 → 8 → … → 30 min, up to 12 checks or `MAX_TOKEN_AGE_HOURS`.
- **Drained pools** are dropped: past the minimum age with measured liquidity under a quarter of `MIN_LIQUIDITY_USD`. The median graduated token is at 0.17x after 90 minutes and does not come back ([RESEARCH.md](RESEARCH.md)).
- A token dropped while still on its bonding curve (out of checks, too old or thin) gets a fresh start if it later graduates: the new pool is a different market. Rugged tokens, permanent failures and tokens already traded stay dropped.
- After a position closes in profit, the token is re-queued after a 6 h cooldown. A token sold at a loss is never screened or bought again, even if it is rediscovered after the watchlist forgot it.

## Creator reputation

Each creator wallet builds up a record from three inputs:

| input | what it adds |
|---|---|
| Launches we see live (`chain`, `pumpportal`) | Launch time per creator, from the moment the bot starts. |
| RugCheck report `creatorTokens` | The creator's other recent tokens, fetched whenever a token reaches stage 2. A serial launcher is caught even if we never saw their earlier launches. |
| **RugCheck live rug feed** (`/v1/stats/rugs/stream` SSE, backfilled from `/ticker` on every connect) | Confirmed rugs: mint, creator, time to rug, liquidity pulled, and RugCheck's `manyRugged` (repeat-rugger) flag. |

When a rug arrives:

- The creator is marked as a rugger.
- The token is dropped from the watchlist for good. It is never re-queued, even if it graduates later.
- **If we hold it, the engine sells immediately**, without waiting for the next tick.

## Launch-context filters

| id | type | check |
|---|---|---|
| `rug_feed` | hard | The token itself appears in the rug feed. |
| `creator_rugs` | hard | Creator has more than `MAX_CREATOR_RUGS` confirmed rugs (default 0), or is flagged as a repeat rugger. |
| `serial_creator` | hard | Creator launched more than `MAX_CREATOR_LAUNCHES_24H` tokens in the last 24 h, counting live sightings plus RugCheck history. |
| `graduation_speed` | soft | Filled the curve in under `MIN_MINUTES_TO_GRADUATE`. Usually bundled or botted supply. |
| `dev_buy` | soft | Creator bought more than `MAX_DEV_BUY_SOL` at launch. |

The free launch-context filters run in stage 1. They run again in stage 2, after the RugCheck report has added creator history, so a serial or rugging creator found there is rejected before the Jupiter check.

## Persistence (`DB_PATH`, default `data/trencher.db`)

SQLite, using Node's built-in `node:sqlite` (no extra dependency).

| table | contents | retention |
|---|---|---|
| `watchlist` | Every tracked token: state, next check, launch context. Saved every 30 s and on shutdown. | `MAX_TOKEN_AGE_HOURS` |
| `creator_launches` | creator → mint → launch time, source `observed` or `rugcheck`. | 30 days (2 days kept in memory) |
| `rugs` | Every confirmed rug and its creator. | forever |

On restart, the watchlist (including retry schedules and re-entry cooldowns), creator history and known rugs are restored. Creator counts are only a lower bound for the first 24 h of observation. They never go below what RugCheck reports.

## Tools

```bash
npm run watch               # live graduations, rugs, per-source health/latency
npm run watch -- --launches # also print every launch (noisy: ~30+/min)
npm run check -- <MINT>     # includes the creator's launch/rug record
```
