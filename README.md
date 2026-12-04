# trencher

An autonomous Solana meme-coin trading bot. It:
- finds new tokens the moment they launch or graduate
- runs them through layered rug-pull filters
- lets a strategy (rule-based, or Claude) pick among the survivors
- manages each position with a stop loss, partial take-profits, a break-even stop, a trailing stop, and an exit when liquidity is pulled
- journals everything, so you can measure whether it actually makes money before real SOL is at risk

It runs locally under Node, or fully on **Cloudflare**: a Worker plus a Durable Object, with a web dashboard.

> **Status:** feature-complete for paper trading, with live execution behind explicit guard rails. **Default is paper mode:** real market data and real Jupiter quotes, simulated fills.

> ⚠️ Meme coins are extremely high risk, and no filter or strategy guarantees profit. Most of these tokens go to zero. Run in paper mode until the go-live checklist passes, then use a dedicated wallet holding only money you can afford to lose.

## Quick start (local)

```bash
npm install
cp .env.node.example .env     # defaults are safe: TRADING_MODE=paper

npm run check -- <MINT>       # full safety report for one token
npm run scan                  # one discovery + screening pass, no trades
npm run watch                 # live launch/graduation feed + source health (--bundles for bundle analysis)
npm start                     # run the autonomous loop (paper by default)
npm run report                # performance, filter quality, go-live checklist (--days=7, --json)
npm run ctl -- status         # pause | resume | kill | reset
npm test                      # offline unit tests
```

State is kept in `data/trencher.db` (SQLite): the watchlist, creator history, known rugs, the journal and positions. Emergency stop: `touch data/KILL` (or `npm run ctl -- kill`). Either one stops entries and sells every open position.

## Deploy to Cloudflare

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/LinKPlayt/trencher)

There are three ways to deploy:

- **One click:** use the button above. Cloudflare copies the repo to your GitHub account, creates the Worker and its Durable Object, and asks for two secrets: `DASHBOARD_TOKEN` (16+ random characters) and `RPC_URL`.
- **From GitHub (Workers Builds):** connect this repo to a **Worker**, not a Pages project. Every push to `main` then deploys automatically. See [docs/DEPLOY.md](docs/DEPLOY.md#option-a-deploy-from-github-workers-builds) for the exact settings.
- **From your terminal:** `npx wrangler login && npm run cf:deploy`, then `npx wrangler secret put DASHBOARD_TOKEN`.

Then open the Worker URL and enter your token. Opening the dashboard starts the engine. The full guide, including going live, alerts, costs and security, is in [docs/DEPLOY.md](docs/DEPLOY.md).

## How it works

```
 discover ─────► watchlist ──► screen (staged) ──► strategy ──► risk gate ──► on-chain ──► executor ──► positions
 PumpPortal WS    schedules     market + launch →   momentum-v0   kill/pause,   pre-buy      paper (quotes   exits: stop,
 RPC log decode   re-checks     RugCheck →          or Claude     loss limits,  mint check   + slippage)     TP ladder,
 DexScreener      w/ backoff    bundles/funding →   (AI)          sizing                     / live (Jupiter break-even,
 rug feed                       Jupiter round-trip                                           swap, signed)   trailing, LP pull
                                         │                                                              │
                                         └──────────── journal: screenings, decisions, fills, shadow outcomes ─► report / dashboard
```

1. **Discovery** happens in real time: pump.fun launches and graduations (PumpPortal, and on-chain log decoding on Node), DexScreener listings, and RugCheck's live rug feed. See [docs/DISCOVERY.md](docs/DISCOVERY.md).
2. **Screening:** cheapest checks first. It covers market, launch context, RugCheck, bundle/sniper/funding-cluster analysis, and a Jupiter buy+sell round trip. The filters fail closed. See [docs/SAFETY_FILTERS.md](docs/SAFETY_FILTERS.md) and [docs/BUNDLES.md](docs/BUNDLES.md).
3. **Strategy:** `momentum-v0` (rules) or `ai` (Claude, with structured output and a written rationale) chooses among filter survivors only. Neither can override a failed filter.
4. **Risk manager:** decides position size and enforces exposure and position caps, a daily loss limit, entries per day, a losing-streak cooldown and the kill switch.
5. **On-chain pre-buy check:** reads the mint account directly from the chain right before the swap.
6. **Executor:**
   - `paper` simulates fills from live Jupiter quotes, minus an extra slippage haircut.
   - `live` builds the swap through Jupiter, signs it locally (Ed25519 via WebCrypto), sends and confirms it, reads fills from balance changes, and reconciles with the chain. It is capped by hard limits compiled into the code.
7. **Exits and measurement:** see [docs/STRATEGY.md](docs/STRATEGY.md).
   - Exits: the take-profit ladder, break-even stop, trailing stop, liquidity-drop exit, stale and max-hold exits, and the rug-feed emergency exit.
   - Measurement: the journal and shadow outcomes, filter quality, and the go-live checklist.
8. **Alerts:** trades, rug exits and kill or loss-limit events can be sent to Discord, Slack or Telegram.

## Layout

```
src/
  app.ts                 composes the system on a Sql handle (shared by Node and Cloudflare)
  engine.ts              tick: manage positions → screen → decide → enter
  config.ts              env config (zod), runtime-neutral
  alerts.ts              Discord/Slack/Telegram notifications
  data/                  DexScreener, RugCheck, Jupiter, Solana RPC clients
  discovery/             real-time sources, dedupe hub, watchlist, creator registry, rug feed
  bundles/               early-trade tracker + block reconstruction, sniper registry, funding analysis
  safety/                filters (pure functions), staged screener, on-chain mint check
  strategy/              Strategy interface, momentum-v0, AI (Claude)
  risk/                  RiskManager: gate, sizing, exit rules
  execution/             paper executor, live executor, signer, transaction parsing
  portfolio/             positions and fills in SQL
  journal/               screenings, decisions, shadow outcomes, report + go-live checklist
  control/               pause / kill / reset controls
  store/                 Sql interface, migrations, Node SQLite driver
  node/                  Node-only env loading
  cloudflare/            Worker, Durable Object trader, DO SQLite adapter, dashboard
  cli/                   check, scan, watch, report, ctl, wallet:new
tests/                   offline unit tests
docs/                    deploy guide, strategy & measurement, filters, discovery, bundles, roadmap
```

See [docs/ROADMAP.md](docs/ROADMAP.md) for what is done and what is next.
