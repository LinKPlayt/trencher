# trencher

An autonomous Solana meme-coin trading bot. It:
- finds new tokens the moment they launch or graduate
- runs them through layered rug-pull filters
- lets a strategy (fixed rules, or a model that learns from the bot's own results) pick among the survivors
- runs a second, tested strategy on the side: buying pump.fun tokens near the end of their bonding curve and selling right after they graduate
- manages each position with a stop loss, partial take-profits, a break-even stop, a trailing stop, and an exit when liquidity is pulled
- journals everything, so you can measure whether it actually makes money before real SOL is at risk

It runs locally under Node, or fully on **Cloudflare**: a Worker plus a Durable Object, with an **iPhone app** (an installable web app with push notifications, no App Store needed).

> **Status:** feature-complete for paper trading, with live execution behind explicit guard rails. **Default is paper mode:** real market data and real Jupiter quotes, simulated fills.

> ⚠️ Meme coins are extremely high risk, and no filter or strategy guarantees profit. Most of these tokens go to zero. A study of 3,043 pump.fun graduations found no entry rule or model that made money out of sample after costs. A second study of the end of the pump.fun bonding curve found a rule (the graduation play) that passed one test fixed in advance, then failed the next once stopped trades were priced the way they really fill; it is off by default ([docs/RESEARCH.md](docs/RESEARCH.md)). Run in paper mode until the go-live checklist passes; live mode buys nothing until it does. Then use a dedicated wallet holding only money you can afford to lose.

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
npm run ctl -- balance 10     # paper: set the cash balance (open positions are kept)
npm run ctl -- new-account    # paper: start again with PAPER_STARTING_SOL (or: new-account 8)
npm run wallet                # the bot wallet's balance and what live trading still needs
npm run wallet -- create      # make a bot wallet (12-word recovery phrase); or: import, withdraw <ADDR> <SOL|max>, reclaim
npm test                      # offline unit tests
```

State is kept in `data/trencher.db` (SQLite): the watchlist, creator history, known rugs, the journal and positions. Emergency stop: `touch data/KILL` (or `npm run ctl -- kill`). Either one stops entries and sells every open position.

**Out of paper money?** Top up or reset the paper account, either from the app (**Settings › Paper account**) or with `npm run ctl`. A top-up keeps open positions and doesn't count as profit. A reset sells everything and starts again; the trade history and the paper record the go-live checklist reads are kept either way.

## Deploy to Cloudflare

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/LinKPlayt/trencher)

There are three ways to deploy:

- **One click:** use the button above. Cloudflare copies the repo to your GitHub account, creates the Worker and its Durable Object, and asks for two secrets: `DASHBOARD_TOKEN` (16+ random characters) and `RPC_URL` (enter `https://solana-rpc.publicnode.com` to start, or a private RPC; Solana's own public RPC blocks Cloudflare).
- **From GitHub (Workers Builds):** connect this repo to a **Worker**, not a Pages project. Every push to `main` then deploys automatically. See [docs/DEPLOY.md](docs/DEPLOY.md#option-a-deploy-from-github-workers-builds) for the exact settings.
- **From your terminal:** `npx wrangler login && npm run cf:deploy`, then `npx wrangler secret put DASHBOARD_TOKEN`.

Then open the Worker URL and enter your token. Opening the app starts the engine. The full guide, including going live, alerts, costs and security, is in [docs/DEPLOY.md](docs/DEPLOY.md).

## iPhone app

The Worker serves a mobile-first web app you install to your Home Screen:

1. Open the Worker URL in **Safari** and sign in with your token.
2. Tap **Share → Add to Home Screen**, then open trencher from the new icon.
3. In the **Settings** tab, tap **Enable notifications** (iOS 16.4 or later; it only works from the Home Screen app).

What you get: an equity curve with 24H/7D/30D/ALL and touch scrubbing, live positions with sparklines and token logos, one-tap sells, trade and decision history, insights (go-live checklist, exits by reason, filter quality), the market regime, a **Scanned** list showing why each token was rejected, pause/kill controls, a switch between the scoring rules and a self-learning decision maker, a free-plan usage meter, risk settings you can change from the phone, a **paper account** you can top up or reset, and a **wallet**: create a bot wallet (with a 12-word recovery phrase that also opens it in Phantom or Solflare) or import one you have (recovery phrase or private key), see its SOL and tokens, deposit, withdraw, back it up, add a private RPC, and switch to live trading once a checklist says everything is ready. Keys are stored encrypted on your server. Notifications are native Web Push (encrypted, with keys generated on first use, so there is nothing to configure) for buys, sells, rug exits and safety events, plus an optional daily recap at a time you choose. The Home Screen icon shows a badge for unread alerts, and the app opens instantly with the last data it saw, even with no signal.

## How it works

```
 discover ─────► watchlist ──► screen (staged) ──► strategy ──► risk gate ──► on-chain ──► executor ──► positions
 PumpPortal WS    schedules     market + launch →   momentum-v2   kill/pause,   pre-buy      paper (quotes   exits: stop,
 RPC log decode   re-checks     RugCheck →          or adaptive   loss limits,  mint check   + slippage)     TP ladder,
 DexScreener      w/ backoff    bundles/funding →   (learns)      sizing                     / live (Jupiter break-even,
 rug feed                       Jupiter round-trip                                           swap, signed)   trailing, LP pull
                                         │                                                              │
                                         └──────────── journal: screenings, decisions, fills, shadow outcomes ─► report / dashboard
```

1. **Discovery** happens in real time: pump.fun launches and graduations (PumpPortal, and on-chain log decoding on Node), DexScreener listings, and RugCheck's live rug feed. See [docs/DISCOVERY.md](docs/DISCOVERY.md).
2. **Screening:** cheapest checks first. It covers market, launch context, RugCheck plus an independent GoPlus security check, bundle/sniper/funding-cluster analysis, and a Jupiter buy+sell round trip. The filters fail closed. See [docs/SAFETY_FILTERS.md](docs/SAFETY_FILTERS.md) and [docs/BUNDLES.md](docs/BUNDLES.md).
3. **Strategy:** `momentum-v2` (rules) or `adaptive-v1` (a small model trained on what screened tokens did afterwards, with a written reason per decision) chooses among filter survivors only. Neither can override a failed filter.
4. **Risk manager:** decides position size and enforces exposure and position caps, a daily loss limit, entries per day, a losing-streak cooldown and the kill switch. In live mode it also holds back new entries until the paper record passes the go-live checklist's trading checks, judging each strategy on its own record.
5. **On-chain pre-buy check:** reads the mint account directly from the chain right before the swap.
6. **Executor:**
   - `paper` simulates fills from live Jupiter quotes, minus an extra slippage haircut.
   - `live` builds the swap through Jupiter, signs it locally (Ed25519 via WebCrypto), sends and confirms it, reads fills from balance changes, and reconciles with the chain. It is capped by hard limits compiled into the code.
7. **Exits and measurement:** see [docs/STRATEGY.md](docs/STRATEGY.md).
   - Exits: the take-profit ladder, break-even stop, trailing stop, liquidity-drop exit, stale and max-hold exits, and the rug-feed emergency exit.
   - Measurement: the journal and shadow outcomes, filter quality, and the go-live checklist.
8. **Market regime:** entries are halved when SOL is falling or the launch market is cold, and stopped when SOL crashes (SOL/USD from Jupiter's free price API).
9. **Graduation play:** a second strategy next to the main one, off by default (it failed its last holdout test; see below). It buys a pump.fun token when its bonding curve passes 90% sold (from Jupiter's free token API) and sells a minute after it graduates, with a 25% curve stop and a 60-minute limit. It has its own slots and daily cap. See [docs/STRATEGY.md](docs/STRATEGY.md#the-graduation-play).
10. **Alerts:** trades, rug exits and kill or loss-limit events go to the iPhone app as push notifications, and optionally to Discord, Slack or Telegram.

## Layout

```
src/
  app.ts                 composes the system on a Sql handle (shared by Node and Cloudflare)
  engine.ts              tick: manage positions → screen → decide → enter
  config.ts              env config (zod), runtime-neutral
  alerts.ts              alert fan-out: Web Push, Discord/Slack/Telegram
  push/                  Web Push (VAPID + aes128gcm on WebCrypto), subscriptions
  data/                  DexScreener, RugCheck, Jupiter, SOL/USD price, Solana RPC clients
  discovery/             real-time sources, dedupe hub, watchlist, creator registry, rug feed
  bundles/               early-trade tracker + block reconstruction, sniper registry, funding analysis
  safety/                filters (pure functions), staged screener, on-chain mint check
  strategy/              Strategy interface, momentum-v2, adaptive-v1 (self-learning)
  risk/                  RiskManager (gate, sizing, exit rules), market regime
  execution/             paper executor, live executor, signer, transaction parsing
  portfolio/             positions and fills in SQL
  journal/               screenings, decisions, shadow outcomes, equity/price history, report + go-live checklist
  control/               pause / kill / reset controls, in-app settings overrides
  store/                 Sql interface, migrations, Node SQLite driver
  node/                  Node-only env loading
  cloudflare/            Worker, Durable Object trader, DO SQLite adapter, iPhone web app (HTML, manifest, service worker, icons)
  wallet/                read-only wallet balances (SOL + SPL/Token-2022), address checks
  cli/                   check, scan, watch, report, ctl, wallet, wallet:new
tests/                   offline unit tests
research/                offline strategy research scripts (not part of the app; see research/README.md)
docs/                    deploy guide, strategy & measurement, research results, filters, discovery, bundles, roadmap
```

See [docs/ROADMAP.md](docs/ROADMAP.md) for what is done and what is next.
