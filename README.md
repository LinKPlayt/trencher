# trencher

An autonomous Solana meme-coin trading wallet. It finds new tokens, runs them through layered rug-pull filters, and trades the survivors with strict, deterministic risk limits. The plan is to add an AI decision layer that can only choose among tokens the filters have already approved.

> **Status: Phase 2 in progress.** Real-time launch detection is done. Still paper trading only: real market data and real Jupiter quotes, simulated fills. Live trading is deliberately not implemented yet.

> ⚠️ Meme coins are extremely high risk. Even with every filter, most of them go to zero. Use a dedicated wallet holding only money you can afford to lose.

## Quick start

```bash
npm install
cp .env.example .env          # defaults are safe: TRADING_MODE=paper

npm run check -- <MINT>       # full safety report for one token
npm run scan                  # one discovery + screening pass, no trades
npm run watch                 # live launch/graduation feed + source health
npm run watch -- --bundles    # ...plus live bundle detection per launch
npm start                     # run the autonomous paper-trading loop
npm test                      # unit tests (offline)
```

Paper portfolio state is saved in `data/paper-portfolio.json`. The watchlist, creator history and known rugs are saved in `data/trencher.db` (SQLite) and survive restarts. To halt all new entries and exit open positions, create the kill-switch file: `touch data/KILL`.

## How it works

```
 discover ──────► watchlist ──► screen (staged) ──► strategy ──► risk gate ──► executor ──► portfolio
 PumpPortal WS     schedules     market+launch →      momentum-v0  limits, kill   paper (Jupiter
 Solana RPC logs   re-checks     RugCheck →           (AI in       switch, TP/SL  quotes) / live
 (+ early trades)  w/ backoff    bundles/funding →    Phase 4)     rug alerts
 DexScreener                     Jupiter round-trip
```

1. **Discovery (real time):** pump.fun launches and graduations from PumpPortal and from Solana RPC logs decoded on-chain, plus DexScreener listings. A watchlist decides when each token gets screened. See [docs/DISCOVERY.md](docs/DISCOVERY.md).
2. **Screening:** the cheapest checks run first, so expensive API calls are only made for tokens that survive: market, then RugCheck, then bundle and funding analysis, then a Jupiter round-trip. See [docs/SAFETY_FILTERS.md](docs/SAFETY_FILTERS.md) and [docs/BUNDLES.md](docs/BUNDLES.md).
3. **Strategy:** ranks the tokens that passed. It cannot override a failed safety check.
4. **Risk manager:** sets position size, max open positions, daily loss limit, take-profit, stop-loss, max hold time and the kill switch.
5. **Executor:** `PaperExecutor` simulates fills from live Jupiter quotes, so paper results include real price impact. `live` is reserved for Phase 3.

## Layout

```
src/
  config.ts              env config, validated with zod
  engine.ts              main loop
  data/                  DexScreener, RugCheck, Jupiter clients
  discovery/             real-time sources, dedupe hub, watchlist, creator registry, rug feed
  bundles/               early-trade tracker, sniper registry, wallet funding, bundle analysis
  store/                 SQLite (watchlist, creators, rugs, wallets, early buys)
  safety/                filters (pure functions), scoring, staged screener
  strategy/              Strategy interface + baseline momentum strategy
  risk/                  RiskManager (the final say on every trade)
  execution/             Executor interface, paper executor, live stub
  portfolio/             positions, PnL, JSON persistence
  wallet/                keypair / watch-only wallet
  cli/                   check, scan, watch, wallet:new
tests/                   offline unit tests
docs/                    roadmap + filter reference
```

See [docs/ROADMAP.md](docs/ROADMAP.md) for the full plan.
