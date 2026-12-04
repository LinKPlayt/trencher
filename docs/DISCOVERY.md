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

## Why we wait for graduation by default

pump.fun creates about 50k tokens a day, and almost all of them die on the bonding curve. While a token is on the curve, the dev can't pull liquidity, but holder and price data change very quickly. **Graduation** (the curve fills, about 85 SOL, and migrates to an AMM pool) is the first point where the token has real, measurable liquidity. So by default:

- **Launches** are tracked in memory only. They record the creator, dev buy and launch time, and feed the serial-creator counter.
- **Graduations** are queued, and the first check happens once the new pool is `MIN_TOKEN_AGE_MINUTES` old, after the usual post-migration dump.
- To also screen tokens still on the curve, set `ENTRY_ON_BONDING_CURVE=true` (not recommended).

## Watchlist scheduling

- Due entries are pre-screened in batches with **one DexScreener call per 30 tokens**, using stage-1 filters only (liquidity, age, launch context).
- Only survivors get the expensive RugCheck and Jupiter checks, capped at `MAX_SCREENS_PER_TICK`.
- **Permanent failures** drop the token: rugged, active mint or freeze authority, dangerous Token-2022 extensions, serial creator.
- **Transient failures** reschedule it with backoff: 2 → 4 → 8 → … → 30 min, up to 12 checks or `MAX_TOKEN_AGE_HOURS`.
- After a position closes, the token is re-queued after a 6 h cooldown.

## Launch-context filters

| id | type | check |
|---|---|---|
| `serial_creator` | hard | Creator launched more than `MAX_CREATOR_LAUNCHES_24H` tokens in the last 24 h, as observed by us. |
| `graduation_speed` | soft | Filled the curve in under `MIN_MINUTES_TO_GRADUATE`. Usually bundled or botted supply. |
| `dev_buy` | soft | Creator bought more than `MAX_DEV_BUY_SOL` at launch. |

Creator counts only include launches we've seen, so they are a lower bound until the bot has been running for 24 h. They are not persisted yet.

## Tools

```bash
npm run watch               # live graduations + per-source health/latency
npm run watch -- --launches # also print every launch (noisy: ~30+/min)
```
