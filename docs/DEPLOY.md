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

## 2. Deploy

Pick one of three options.

### Option A: deploy from GitHub (Workers Builds)

Cloudflare builds and deploys on every push. Nothing to install locally.

1. In the Cloudflare dashboard, go to **Workers & Pages** → **Create** → **Workers** (not Pages) → **Import a repository**, and pick this repo.
2. Use these build settings; they are Cloudflare's defaults, so usually nothing needs changing.

   | Setting | Value |
   |---------|-------|
   | Project / Worker name | `trencher` (must match `name` in `wrangler.toml`) |
   | Production branch | `main` (the branch that holds this code) |
   | Root directory | `/` (empty) |
   | Build command | *(empty)*, or `npm run build` (a dry-run bundle, harmless) |
   | Deploy command | `npx wrangler deploy` |

3. **Save and Deploy.** Cloudflare installs the dependencies with `npm ci` (Node 22, from `.node-version`) and runs `wrangler deploy`. That creates the Worker, the Durable Object with its SQLite storage, and the 5-minute cron.
4. Add the secrets: Worker → **Settings** → **Variables and Secrets** → **Add**, type **Secret**. At minimum add `DASHBOARD_TOKEN`; see [step 3](#3-secrets).

If a build fails, open the Worker → **Deployments** → **View build log**. Common causes:

| Log says | Fix |
|----------|-----|
| `Missing entry-point` / no `wrangler.toml` found | The production branch doesn't contain this code (e.g. `main` only has a README), or the root directory is wrong. Point the build at the branch with the code. |
| `The name in your Wrangler configuration file ... must match the name of your Worker` | Rename the Worker to `trencher`, or change `name` in `wrangler.toml`. |
| Pages: `Output directory not found`, or `wrangler.toml` not supported | The repo was connected as a **Pages** project. Delete it and create a **Worker** instead; Pages can't host Durable Objects. |
| `package.json and package-lock.json are out of sync` | Run `npm install` locally and commit `package-lock.json`. |

### Option B: one-click button

Use the **Deploy to Cloudflare** button in the README. It copies the repo to your GitHub account, provisions everything, and asks for `DASHBOARD_TOKEN` and `RPC_URL` (listed in `.dev.vars.example`). After that it behaves like option A.

### Option C: from your terminal

```bash
npx wrangler login     # or set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID
npm run cf:check       # dry run: catches build errors without deploying
npm run cf:deploy
```

Wrangler prints the URL, for example `https://trencher.<your-subdomain>.workers.dev`.

## 3. Secrets

Secrets never go in `wrangler.toml`. In the Cloudflare dashboard, add them under Worker → **Settings** → **Variables and Secrets**, with type **Secret**. Or set them from a terminal with `wrangler secret put`, which prompts for each value. Secrets survive later deploys.

```bash
# Required: protects the API and the controls. Generate a long random value and keep it in your password manager.
openssl rand -hex 24          # copy the output, then:
npx wrangler secret put DASHBOARD_TOKEN

# Recommended: a private Solana RPC (a free Helius key works). Without it the bot uses PublicNode's free endpoint.
npx wrangler secret put RPC_URL

# Optional
npx wrangler secret put ALERT_WEBHOOK_URL     # Discord or Slack incoming webhook
npx wrangler secret put TELEGRAM_BOT_TOKEN    # plus TELEGRAM_CHAT_ID
npx wrangler secret put TELEGRAM_CHAT_ID
npx wrangler secret put JUPITER_API_KEY
```

Until `DASHBOARD_TOKEN` is set, the API refuses every request (it fails closed), and the dashboard shows the setup steps. Placeholder values such as `CHANGE_ME` are rejected.

### About the Solana RPC

The bot needs a Solana RPC for its on-chain checks (wallet funding analysis and the mint check before every buy). **Solana's own public endpoint (`api.mainnet-beta.solana.com`) blocks Cloudflare Workers** with `403 Your IP or provider is blocked`. That is why the default is PublicNode's free endpoint, with Solana's as a fallback for Node. The client fails over automatically between `RPC_URL` and `RPC_FALLBACK_URLS` when one blocks, rate-limits or goes down. If every endpoint is refusing requests, the app shows a red banner: the checks that need RPC fail closed, so the bot will not buy until it is fixed.

For steadier results, create a free Helius account, copy your mainnet RPC URL (it contains your key), and set it as the `RPC_URL` secret. PublicNode stays as the fallback.

**Live trading needs a private RPC.** Before every sell the bot reads how many tokens the wallet holds (`getTokenAccountsByOwner`). PublicNode refuses that request without a personal token, and Solana's public endpoint blocks Workers, so on the free endpoints alone a live sell can't start. When an endpoint refuses one kind of request, only that request is sent to the next endpoint: the endpoint stays in use for everything else. The app's **Settings › Wallet** card tests this by reading a wallet, and ticks "Solana RPC reads token balances" only when the read worked.

## 4. Open the app

Open the Worker URL and enter the dashboard token. The engine starts as soon as the app makes its first request. If you never open it, the next cron run starts it within 5 minutes.

### Install it on your iPhone

1. Open the Worker URL in **Safari** (not an in-app browser) and sign in.
2. Tap the **Share** button, then **Add to Home Screen**, then **Add**.
3. Open **trencher** from the Home Screen. It runs full screen, like a native app, and stays signed in.
4. Go to **Settings → Notifications → Enable notifications** and allow them. Tap **Send test** to check.

Notifications need iOS 16.4 or later and only work from the Home Screen app, not from a Safari tab. They use standard Web Push: the Worker generates its own VAPID keys on first use and stores them in the Durable Object, so there are no keys or accounts to set up. Turn them off in the same place. If you reinstall the app, enable them again.

What you get notified about:
- every buy and sell (set `ALERT_LEVEL=important` to get only warnings and critical events)
- rug exits, write-offs and failed emergency sells (one alert per position, not one per retry)
- **data feed outages:** no new tokens from any discovery source for 20+ minutes, or the RugCheck rug feed down for 10+ minutes (open positions then rely on price checks and stops), and again when each recovers
- new entries stopping or resuming (kill switch, pause, daily loss limit, losing streak, market risk-off)
- **engine problems:** the cron watchdog alerts if the engine hasn't completed a tick for 5+ minutes, and again when it recovers; a tick that hangs for 5 minutes is replaced and reported
- an optional **daily recap** (equity and its 24h change, trades, open positions, market state). Choose the time, or turn it off, under Settings → Notifications. It goes to Discord, Slack or Telegram too, if set up.

The Home Screen icon shows a badge with the number of unread alerts; it clears when you open the app.

### What the app shows

- **Home:** equity in SOL and USD, PnL today, 30 days and since start; **Holding now**, every open position at a glance; the equity curve (24H, 7D, 30D, ALL; drag to read any point); the market regime; go-live progress; win rate, profit factor and average trade.
- **Positions:** each open position with its logo, PnL, a price sparkline since entry, stop and trailing levels, a DexScreener chart link, and a **Sell** button.
- **Activity:** a **Check any token** box at the top (paste an address or a DexScreener, pump.fun or Solscan link): it runs every safety filter on demand and shows each one passed or failed, the market numbers and the sell test. Nothing is bought. Below it: closed trades; **Scanned**, every token the bot checked recently, with the stage it stopped at and why in plain words ("creator launched 4 tokens in 24h"); strategy decisions with their reasons; and the live log.
- **Insights:** the go-live checklist, performance (with **Export CSV** of every closed trade), exits by reason, shadow outcomes, filter quality, discovery source health, and **Cloudflare usage** against the Free plan's limits.
- **Settings:** notifications, trading controls, the **decision maker** (the scoring rules, or a self-learning model with its progress and what it has learned), the free-plan usage meter, trading settings, the paper account and the wallet (below).

**Paper account** (Settings): the paper cash, equity, what was put in and the profit since the last reset.
- **Set balance** tops up (or lowers) the cash. Open positions are kept. The amount added counts as money put in, not as profit, so the "since start" figure stays honest.
- **Reset account** sells every open position at market, then starts again with the amount typed (or `PAPER_STARTING_SOL`). The equity curve, "since start", the daily loss limit and the losing-streak pause start again from the reset. Trade history, the journal and the paper record the go-live checklist reads are kept.
- Each change is listed under the card. Both work in paper mode only: in live mode the balance is the wallet's.
- When the paper cash runs out, a banner on Home says so and points here.

**Wallet** (Settings): the bot wallet, and everything needed to trade with it.
- **Create wallet** makes a new Solana wallet only the bot uses and shows its 12-word recovery phrase once. Write it on paper, then confirm: until you do, a Home banner reminds you, and the go-live checklist stays open. The same phrase opens the wallet in Phantom or Solflare (account 1, `m/44'/501'/0'/0'`).
- **Import wallet** uses one you have: paste its recovery phrase (12 or 24 words, with an optional passphrase) or its private key (base58 as Phantom exports it, or a `[1,2,…]` byte list). For a phrase, the app looks at the places wallet apps keep accounts (Phantom, Solflare and Backpack accounts 1 to 5, older Solflare / Trust / Ledger Live, `solana-keygen`) and pre-selects the one that holds SOL. Only that account's key is kept, never the phrase. A pasted address is refused: an address only lets the app watch a wallet. A wallet only for the bot is safest, because the bot can spend what is in it (up to its hard limits).
- **How keys are stored:** sealed with AES-256-GCM under a key derived from a server secret the database doesn't hold (`WALLET_VAULT_KEY` if set, otherwise `DASHBOARD_TOKEN`). Anyone reading the database (a backup, Cloudflare's data browser) sees ciphertext. If you change `DASHBOARD_TOKEN`, first set `WALLET_VAULT_KEY` to the old token, or the saved wallet is locked (you can then remove it and import it again from its backup).
- **Back up** shows the recovery phrase (wallets made here) and the private key again. **Deposit** shows the address to send SOL to, with a QR code (made on your server) for sending from another device. **Withdraw** sends SOL to any address (Max sends everything; 0.02 SOL stays while live positions are open). Every key reveal, withdrawal and wallet change sends an alert, so you notice if someone else has your token.
- **Rent back:** each token the bot buys gets a token account that locks about 0.002 SOL of rent, and selling empties it without closing it (about 4% of a 0.05 SOL trade). The wallet card shows the SOL locked in empty accounts; **Get it back** closes them (tokens the bot holds keep theirs). In live mode the bot does this on its own once three or more have piled up.
- **Remove wallet** forgets it (paper mode only, and only once it's backed up). The SOL stays in the wallet on-chain.
- **Private RPC:** paste your provider's URL (it carries an API key). It is tested, stored encrypted, used first from then on (the trader restarts in a few seconds), and only its host is ever shown.
- **Watch** (when there is no bot wallet): any wallet by its public address, read-only. `WALLET_PUBLIC_KEY` in `[vars]` does the same from config.
- **Use as paper balance** sets the paper cash to the wallet's SOL, to practise at your real size.
- **To trade with a real wallet** is the checklist of what live mode still needs, each item with the fix; **Go live** turns on once the rest is ticked (below).
- A wallet set as a server secret (`WALLET_SECRET_KEY`) takes precedence over one saved in the app; while it is set the app can't create, import or remove one.

**Tap any token** (a position, a trade, a scanned token or a decision) for its details: links to DexScreener, RugCheck, Solscan and Birdeye; for trades, what was spent and got back, the hold time, the peak, the price path, why it bought and every sell; the bot's last safety verdict with a **Run full check** button; what the token did after the bot screened it (15 min, 1 h, 4 h, peak, low); and every buy/skip decision with its reasons. Tapping a trade notification opens that token's details.

Pull down to refresh. The app follows the phone's light or dark mode. With no connection it opens with the last data it saw, and says how old it is.

Controls (Settings tab):
- **Pause:** stops new entries; open positions are still managed.
- **Resume**
- **Kill:** stops entries and sells everything.
- **Reset:** clears the kill switch.

Live logs from the terminal:

```bash
npx wrangler tail
```

## Changing settings

**From the app:** Settings → Trading settings lets you change position size, max open positions, max exposure, daily loss limit, entries per day, stop loss, the take-profit ladder (two levels), trailing stop, max hold, the stale exit, the liquidity-drop exit, the minimum token age, and the graduation play's entry level, size, open plays, curve stop and time limit. Settings → Graduation play switches that strategy on or off (remembered; it overrides `GRADUATION_PLAY`, which when unset means on in paper mode and off in live mode). Insights → Strategy lab can fill in the exit settings for you from its backtest (Apply). Each value has safe bounds (for example, stop loss 5–60%). Changes apply on the next tick and survive restarts and redeploys. **Reset** returns to the deployed values. These overrides take precedence over `wrangler.toml`, and live-mode hard caps still apply.

**Everything else:** non-secret settings are in `[vars]` in `wrangler.toml`. Every variable in `.env.node.example` works there, as a quoted string. Edit them and push to `main` (option A), or run `npm run cf:deploy` again. The Durable Object restarts with the new config, and its data is kept.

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
| GET | `/api/lab` | Strategy lab: exit rules replayed on recorded price paths, suggested settings, results by token age |
| GET | `/api/decisions?limit=`, `/api/screenings?limit=` | journal rows; screenings include `reason`, the hard failures in words |
| GET / POST | `/api/graduation` | the graduation play's state, signals and results; `{"enabled":true}` or `{"enabled":false}` to switch it (remembered across restarts) |
| GET / POST | `/api/strategy` | the active decision maker and the self-learning model's status; `{"kind":"adaptive"}` or `{"kind":"momentum"}` to switch (remembered across restarts) |
| GET | `/api/trades.csv` | every closed trade as CSV (UTC times, SOL amounts); the app's Insights → Export CSV opens the share sheet |
| GET | `/api/usage` | Cloudflare usage today: outbound requests per run, rows read and written, requests, projected to a full day, and the biggest writers |
| GET | `/api/logs?limit=` | recent log lines (in memory) |
| POST | `/api/control` | `{"action":"pause"\|"resume"\|"kill"\|"reset"}` or `{"action":"sell","mint":"..."}` |
| POST | `/api/ensure` | start the engine and arm the alarm |
| GET | `/api/overview?range=24h\|7d\|30d\|all` | everything the app's home screen needs in one call |
| GET | `/api/equity?range=`, `/api/marks?id=` | equity curve; price marks for one position |
| GET / POST | `/api/account` | the paper account (cash, equity, put in, profit, recent changes); `{"action":"set","sol":10}` sets the cash, `{"action":"reset","sol":5}` sells everything and starts again (`sol` optional: `PAPER_STARTING_SOL`). Paper mode only |
| GET / POST | `/api/wallet?refresh=1` | wallet balances and the live-trading checklist. POST `{"action": …}`: `create`; `preview` / `import` with `secret` (phrase or private key), `account`, `passphrase`; `reveal`; `backed-up`; `remove` with `address`; `withdraw` with `to` and `sol` (a number or `"max"`); `reclaim` (close empty token accounts); `rpc` with `url` (`null` removes it); `go-live` with `confirm: "REAL MONEY"`; `paper`. `{"address":"<public address>"}` watches a wallet, `{"address":null}` stops |
| GET / POST | `/api/settings` | list the in-app settings; `{"changes":{"stopLossPct":20}}`, `{"changes":{"stopLossPct":null}}` resets one, `{"reset":true}` resets all |
| GET | `/api/push/key` | VAPID public key |
| POST | `/api/push/subscribe`, `/api/push/unsubscribe`, `/api/push/test` | manage push subscriptions |
| GET / POST | `/api/recap` | daily recap settings and a preview; `{"enabled":true,"hourUtc":13}` to change, `{"send":true}` to send one now |

## Going live

Only do this after the go-live checklist on the dashboard has been green for a while in paper mode. **Settings › Wallet › To trade with a real wallet** lists every step and ticks each one as it's done (`npm run wallet` prints the same list on Node). The bot enforces part of this: in live mode it opens no new positions until its most recent 30 days of paper trading pass the six trading checks (`LIVE_REQUIRE_PAPER_PROOF = "true"` by default; the Insights tab shows the hold). Exits always run. Read [RESEARCH.md](RESEARCH.md) first: no strategy tested there made money after costs.

**Plan requirement:** live trading on Cloudflare needs the Workers Paid plan (set `CLOUDFLARE_PLAN = "paid"`). Confirming one swap takes more outbound requests than the Free plan's 50 per run, and a swap cut off half way could land on-chain without the bot recording it, so live mode refuses to start on Free. The Node runner (`npm start` on your own machine or server) is the free alternative for live trading.

**From the app (Cloudflare):**
1. **Bot wallet:** Settings › Wallet › **Create wallet** (write the 12 words down and confirm), or **Import wallet**.
2. **Fund it small:** **Deposit** shows the address. "Funded" turns green once the wallet holds one trade plus the 0.02 SOL the bot keeps for fees and token-account rent. Only send what you can lose entirely.
3. **Private RPC:** paste your provider's URL under Private RPC (see [About the Solana RPC](#about-the-solana-rpc)).
4. **Workers Paid** and `CLOUDFLARE_PLAN = "paid"` in `[vars]`, then deploy (see the plan requirement above). Lower the caps there too if you like (step 6).
5. **Go live:** once every other item is ticked, tap **Go live** and type `REAL MONEY`. That is the real-money acknowledgement; the trader restarts in live mode within seconds and sends an alert. If live mode can't start (for example the wallet is locked), the bot stays in paper mode and the app says why. **Back to paper trading** switches back (sell the live positions first; Kill sells them all).

The app's choice holds until you deploy a different `TRADING_MODE`: changing that value in `wrangler.toml` always puts the config file back in charge.

**From config instead** (or on Node):
1. **Dedicated wallet.** `npm run wallet -- create` (or `npm run wallet -- import`) writes `keys/bot.keypair.json` (gitignored, readable only by you); Node uses it automatically. For Cloudflare, `npx wrangler secret put WALLET_SECRET_KEY` and paste the file's contents.
2. **Fund it small**, as above.
3. **Private RPC:** `RPC_URL` in `.env`, or `npx wrangler secret put RPC_URL`.
4. **Acknowledgement:** `LIVE_TRADING_ACK=I_UNDERSTAND_THIS_TRADES_REAL_MONEY` in `.env`, or:
   ```bash
   npx wrangler secret put LIVE_TRADING_ACK     # type: I_UNDERSTAND_THIS_TRADES_REAL_MONEY
   ```
5. `TRADING_MODE = "live"` (in `.env` or `[vars]`), then restart or deploy.

6. **Caps** (`[vars]` or `.env`): start small.
   ```toml
   POSITION_SIZE_SOL = "0.02"
   LIVE_MAX_TRADE_SOL = "0.03"
   LIVE_MAX_DAILY_SPEND_SOL = "0.2"
   MAX_DAILY_LOSS_SOL = "0.1"
   ```
   Compiled-in hard limits (1 SOL per trade, 5 SOL per day, 5M-lamport priority fee, 15% slippage) can't be raised from config.
   If a sell fails on-chain or expires (the price moved past the slippage limit, common in a dump), it retries straight away with double the slippage, then 30%, the compiled-in ceiling for sells. Getting out at a bad price beats holding a token to zero. A swap whose outcome is unknown is never retried blindly; the next reconcile settles it.
7. Once live, the dashboard's mode pill turns red and reads **LIVE**. The bot reconciles cash and holdings with the chain on its first tick, and then every 20 ticks.
8. Set alerts (`ALERT_WEBHOOK_URL` or Telegram), so you hear about every trade and every kill-switch or loss-limit event.

Paper and live positions are kept in separate books; switching modes never mixes them.

**Stopping in an emergency:**
- Press **Kill** on the dashboard; it sells everything.
- **Back to paper trading** in Settings › Wallet (after Kill has sold the positions).
- From config: deploy a different `TRADING_MODE` (that drops the app's choice), or remove the wallet key. Without a key, live mode refuses to start.
- Tokens left in the wallet can be sold from any Solana wallet app with the backup: the recovery phrase, or the private key from **Back up**.

## Security notes

- The `workers.dev` URL is public. Everything except the static page is behind the token, compared in constant time. For more protection, put [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/) in front of the Worker.
- The dashboard stores the token in the browser's localStorage. Use **Sign out** on shared machines.
- Worker secrets can't be read back, but anyone who can deploy to your Cloudflare account could deploy code that uses them. Protect the account with 2FA, and keep only trading money in the bot wallet.
- Token names and symbols come from anonymous creators. The dashboard renders all text as text, never as HTML.
- **With a wallet in the app, the dashboard token guards real money:** whoever has it can show the wallet's key or withdraw. Use a long random token, keep it in a password manager, and treat a phone that's signed in like a wallet. Every key reveal and withdrawal sends an alert; if one wasn't you, withdraw what's left to a safe wallet and change the token (set `WALLET_VAULT_KEY` to the old token first, or import the wallet again after).
- Keys saved in the app are encrypted with a key derived from `WALLET_VAULT_KEY` or `DASHBOARD_TOKEN`; a recovery phrase you import is used once to find the account and is never stored. Secrets typed in the app go only to your own Worker, over HTTPS, and are never logged.

## Costs: everything runs on free tiers

Every service the bot uses is free, and none needs an account or API key:

| Service | Used for | Cost |
|---|---|---|
| Cloudflare Workers + Durable Objects | runs the bot, its database and the app | Workers Free plan (see below) |
| PumpPortal, DexScreener | discovery and market data | free, keyless |
| RugCheck, GoPlus | security checks and the live rug feed | free, keyless |
| Jupiter (`lite-api.jup.ag`) | quotes, sell tests, SOL price, live swaps | free, keyless |
| Jupiter token data (`datapi.jup.ag`) | bonding-curve progress and graduations, for the graduation play (only while it is on) | free, keyless |
| PublicNode Solana RPC | on-chain checks | free, keyless (a free Helius key is optional and faster) |
| Web Push | iPhone notifications | free (keys generated by the bot) |
| Decision maker | rules or the self-learning model | free: both run inside the Worker |

### Fitting the Workers Free plan

The Free plan has hard daily limits; going over makes that kind of operation fail until 00:00 UTC. With `CLOUDFLARE_PLAN = "free"` (the default) the bot stays inside them:

- **50 outbound requests per run.** Each engine run keeps a budget of 40. Open positions are managed first; new tokens are only screened while enough budget is left (the bot learns how many requests a screening costs, about 7 to 15), and the rest wait for the next run 15 seconds later.
- **100,000 database rows written per day.** On the Free plan these stay in memory instead of the database: tokens still on the bonding curve, launches seen live, rugs of tokens the bot never saw, and the wallet-funding cache. Watchlist changes are saved every 10 minutes, and routine position updates at most once a minute (a new peak is saved at once). An unused index was dropped. Measured in local runs at busy times: 12,000 to 37,000 rows a day (it was about 125,000 to 170,000). A restart (for example a deploy) forgets the in-memory parts, which only matters for tokens it was already watching.
- **Graduation play:** 2 requests per full loop while it is on, plus 1 per position check while a play is still on its curve. They come out of the same per-run budget.
- **100,000 requests per day.** About 5,800 alarm runs a day at the 15-second loop, up to about 12,000 while holding positions (they are checked every `POSITION_CHECK_SECONDS`, 7), plus app requests.
- **5 million rows read per day.** Measured at about 160,000.
- **13,000 GB-seconds of Durable Object time per day.** The bot's open WebSockets keep its Durable Object in memory around the clock: about 11,000 GB-s a day, inside the limit but without much headroom.

Insights → **Cloudflare usage** shows today's numbers and projects them to a full day. On the Free plan, the bot sends one notification a day if it is on pace to pass a limit. The levers are `LOOP_INTERVAL_SECONDS` (a slower loop) and `MAX_SCREENS_PER_TICK`. On Workers Paid (from $5/month) set `CLOUDFLARE_PLAN = "paid"` for a 900-request budget per run and full storage.

## Running on a server instead

The same code runs under Node with `npm start` (state in `data/trencher.db`). It is the better choice if you want the full `chain` discovery source. Keep it alive with systemd or pm2. Stop it with Ctrl-C, or with `touch data/KILL` to also sell everything. `npm run ctl -- status|pause|resume|kill|reset` and `npm run report` work against the same database. `npm run ctl -- balance <sol>` and `npm run ctl -- new-account [sol]` set or restart the paper balance (a new account needs every position closed first: use `kill`, or reset from the app). `npm run wallet` shows the bot wallet and the live checklist; for live trading on Node, set `WALLET_KEYPAIR_PATH=keys/bot.keypair.json`, a private `RPC_URL`, `LIVE_TRADING_ACK` and finally `TRADING_MODE=live` in `.env`.
