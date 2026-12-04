# Deploying to Cloudflare

The whole bot runs on Cloudflare as one Worker and one Durable Object:

```
              ┌──────────── Worker "trencher" ─────────────┐
 browser ───► │ /            dashboard (static HTML)       │
              │ /api/*       bearer-token API ───────────┐ │
 cron */5 ──► │ scheduled()  watchdog: POST /ensure ─────┤ │
              └──────────────────────────────────────────┼─┘
                                                         ▼
              ┌──────── Durable Object "TraderAgent" (id "main") ────────┐
              │ alarm every LOOP_INTERVAL_SECONDS → engine.tick()        │
              │ SQLite: watchlist, creators, rugs, journal, positions    │
              │ outbound WebSockets: PumpPortal, RugCheck rug feed       │
              └──────────────────────────────────────────────────────────┘
```

- The Durable Object's **alarm** drives the engine. Each alarm schedules the next one *before* ticking, so a failed tick can't stop the loop.
- The **cron watchdog** runs every 5 minutes. It starts the engine after a deploy or an eviction, and re-arms the alarm if it ever lapsed.
- All state is in the Durable Object's SQLite and survives restarts and redeploys.
- The `chain` discovery source (the raw pump.fun log stream) is too heavy for a Durable Object, so it is off on Cloudflare. Early trades for candidates are rebuilt from blocks over RPC instead (`EARLY_FROM_BLOCKS=true`).

## 1. Prerequisites

- A Cloudflare account. Durable Objects with SQLite storage are needed; see [costs](#costs).
- Node 22+, and `npm install` in this repo. Wrangler is a dev dependency, so use it through `npx`.
- A **private Solana RPC** URL (Helius, Triton, QuickNode...). The public RPC rate-limits wallet-history lookups, and the bundle and funding filters then reject tokens they can't check.

## 2. Log in

```bash
npx wrangler login
# or, non-interactive (CI):  export CLOUDFLARE_API_TOKEN=...  CLOUDFLARE_ACCOUNT_ID=...
```

## 3. Deploy

```bash
npm run cf:check     # dry-run bundle: catches build errors without deploying
npm run cf:deploy
```

Wrangler prints the URL, for example `https://trencher.<your-subdomain>.workers.dev`.

## 4. Secrets

Secrets never go in `wrangler.toml`. Set them with `wrangler secret put`; each one prompts for the value.

```bash
# Required: protects the API and the controls. Generate a long random value and keep it in your password manager.
openssl rand -hex 24          # copy the output, then:
npx wrangler secret put DASHBOARD_TOKEN

# Strongly recommended
npx wrangler secret put RPC_URL

# Optional
npx wrangler secret put ALERT_WEBHOOK_URL     # Discord or Slack incoming webhook
npx wrangler secret put TELEGRAM_BOT_TOKEN    # plus TELEGRAM_CHAT_ID
npx wrangler secret put TELEGRAM_CHAT_ID
npx wrangler secret put ANTHROPIC_API_KEY     # only with STRATEGY=ai
npx wrangler secret put JUPITER_API_KEY
```

Until `DASHBOARD_TOKEN` is set, the API refuses every request; it fails closed.

## 5. Open the dashboard

Open the Worker URL and paste the dashboard token. The engine starts on the next cron run, within 5 minutes. To start it now:

```bash
curl -X POST -H "authorization: Bearer $DASHBOARD_TOKEN" https://trencher.<sub>.workers.dev/api/ensure
```

What the dashboard shows:
- tiles: equity, PnL today and over 30 days, open positions, profit factor, tokens screened in 24 hours
- open positions, each with a **Sell** button
- closed trades, and performance by exit reason
- the go-live checklist
- shadow outcomes and filter quality
- recent strategy decisions and discovery source health
- the live log

Controls:
- **Pause:** stops new entries; open positions are still managed.
- **Resume**
- **Kill:** stops entries and sells everything.
- **Reset:** clears the kill switch.

Live logs from the terminal:

```bash
npx wrangler tail
```

## Changing settings

Non-secret settings are in `[vars]` in `wrangler.toml`. Every variable in `.env.example` works there, as a quoted string. Edit them and run `npm run cf:deploy` again. The Durable Object restarts with the new config, and its data is kept.

## Local development

```bash
echo 'DASHBOARD_TOKEN=local-test-token-123456' > .dev.vars   # gitignored
npm run cf:dev                                                 # http://localhost:8787
curl -X POST -H 'authorization: Bearer local-test-token-123456' localhost:8787/api/ensure
```

`wrangler dev` runs the same Worker and Durable Object code in a local workerd, with local SQLite.

## API

Every route needs `authorization: Bearer <DASHBOARD_TOKEN>`.

| Method | Path | |
|--------|------|-|
| GET | `/api/status` | engine, risk gate, controls, discovery health, effective config |
| GET | `/api/positions` | open positions |
| GET | `/api/trades?limit=` | closed trades |
| GET | `/api/report?days=` | performance, shadow outcomes, filter quality, go-live checklist |
| GET | `/api/decisions?limit=`, `/api/screenings?limit=` | journal rows |
| GET | `/api/logs?limit=` | recent log lines (in memory) |
| POST | `/api/control` | `{"action":"pause"\|"resume"\|"kill"\|"reset"}` or `{"action":"sell","mint":"..."}` |
| POST | `/api/ensure` | start the engine and arm the alarm |

## Going live

Only do this after the go-live checklist on the dashboard has been green for a while in paper mode.

1. **Dedicated wallet.** Run `npm run wallet:new` locally. It writes `keys/bot.keypair.json` (gitignored) and prints the address. Never use a wallet that holds anything else.
2. **Fund it small:** only what you can lose entirely. The bot keeps 0.02 SOL in reserve for fees and token-account rent.
3. **Secrets:**
   ```bash
   npx wrangler secret put WALLET_SECRET_KEY    # paste the JSON array from keys/bot.keypair.json (or a base58 key)
   npx wrangler secret put LIVE_TRADING_ACK     # type: I_UNDERSTAND_THIS_TRADES_REAL_MONEY
   ```
4. **Caps in `[vars]`:** start small.
   ```toml
   TRADING_MODE = "live"
   POSITION_SIZE_SOL = "0.02"
   LIVE_MAX_TRADE_SOL = "0.03"
   LIVE_MAX_DAILY_SPEND_SOL = "0.2"
   MAX_DAILY_LOSS_SOL = "0.1"
   ```
   Compiled-in hard limits (1 SOL per trade, 5 SOL per day, 5M-lamport priority fee, 15% slippage) can't be raised from config.
5. `npm run cf:deploy`. The dashboard's mode pill turns red and reads **LIVE**. The bot reconciles cash and holdings with the chain on its first tick, and then every 20 ticks.
6. Set alerts (`ALERT_WEBHOOK_URL` or Telegram), so you hear about every trade and every kill-switch or loss-limit event.

Paper and live positions are kept in separate books; switching modes never mixes them.

**Stopping in an emergency:**
- Press **Kill** on the dashboard; it sells everything.
- To stop live trading entirely, set `TRADING_MODE = "paper"` and redeploy, or `npx wrangler secret delete WALLET_SECRET_KEY`. Without the key, live mode refuses to start.
- Tokens left in the wallet can be sold from any Solana wallet app by importing the bot key.

## Security notes

- The `workers.dev` URL is public. Everything except the static page is behind the token, compared in constant time. For more protection, put [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/) in front of the Worker.
- The dashboard stores the token in the browser's localStorage. Use **Sign out** on shared machines.
- Worker secrets can't be read back, but anyone who can deploy to your Cloudflare account could deploy code that uses them. Protect the account with 2FA, and keep only trading money in the bot wallet.
- Token names and symbols come from anonymous creators. The dashboard renders all text as text, never as HTML, and the AI prompt treats names as untrusted data.

## Costs

- **Cloudflare:** one Durable Object kept awake around the clock (its outbound WebSockets hold it in memory), plus about 5,800 alarm runs a day at a 15-second loop. That may fit the Workers Free plan for paper trading, but Workers Paid (from $5/month) gives headroom and is recommended for live trading. Check Cloudflare's current Durable Objects pricing; `LOOP_INTERVAL_SECONDS` is the main lever.
- **Solana RPC:** each screened candidate costs RPC calls (wallet histories, early blocks), plus one call per buy for the on-chain check. A private RPC's free tier is often enough for paper trading; raise `RPC_MAX_RPS` to match your plan.
- **Claude (only with `STRATEGY=ai`):** at most `AI_MAX_CALLS_PER_HOUR` calls an hour (30 by default), and only when candidates pass every filter, which is usually far fewer. The system prompt is cached. See Anthropic's pricing page for current per-token rates.

## Running on a server instead

The same code runs under Node with `npm start` (state in `data/trencher.db`). It is the better choice if you want the full `chain` discovery source. Keep it alive with systemd or pm2. Stop it with Ctrl-C, or with `touch data/KILL` to also sell everything. `npm run ctl -- status|pause|resume|kill|reset` and `npm run report` work against the same database.
