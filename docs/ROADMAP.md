# Roadmap

Each phase must work, be tested, and run in paper mode before the next one starts. **Real money moves only after the go-live checklist ([STRATEGY.md](STRATEGY.md#go-live-checklist)) passes, and it starts small.**

## Phase 1: Baseline ✅
- [x] TypeScript project, config validated with zod, structured logging
- [x] Data clients: DexScreener, RugCheck, Jupiter
- [x] Safety filters in staged checks that fail closed ([SAFETY_FILTERS.md](SAFETY_FILTERS.md))
- [x] Deterministic risk manager, paper executor priced from live Jupiter quotes
- [x] `momentum-v0` strategy behind a `Strategy` interface; CLIs `check`, `scan`, `start`

## Phase 2: Stronger rug defence and data ✅
- [x] Real-time discovery ([DISCOVERY.md](DISCOVERY.md)): PumpPortal, on-chain pump.fun log decoding and DexScreener, with cross-source dedupe
- [x] Graduation tracking as the main entry point; watchlist with backoff
- [x] Launch-context filters: serial creator, graduation speed, dev buy
- [x] SQLite persistence; creator reputation and the live RugCheck rug feed, with an emergency exit
- [x] Bundle, sniper and funding-cluster detection ([BUNDLES.md](BUNDLES.md)). Early trades come from the live stream, or are **rebuilt from blocks** over RPC
- [x] **On-chain mint check right before every buy**: authorities and Token-2022 traps
- [x] **Journal**: every screening, decision, fill and position in SQL; **shadow outcomes** for every screened token
- [x] Watch open positions: **exit on an LP pull** (liquidity drop) and on rug-feed alerts

## Phase 3: Live execution ✅ (guarded)
- [x] `LiveExecutor`: Jupiter swap, then local Ed25519 signing (WebCrypto), then send with rebroadcast, then confirmation by status and block height
- [x] Fills read from on-chain balance changes; unknown outcomes resolved by checking the balance
- [x] Reconcile cash and holdings with the chain at start and every 20 ticks
- [x] Compiled-in hard caps that config can't raise; an explicit acknowledgement phrase is required
- [x] Optional separate send RPC (staked or Jito endpoint)
- [x] Alerts for trades, rug exits, write-offs, failed emergency sells, and the entry gate closing or reopening (Discord, Slack, Telegram)

## Phase 4: Strategy, exits, AI ✅
- [x] A pluggable strategy layer that sees only filter survivors; the risk manager still decides (an early Claude-based strategy was later replaced by the free self-learning one, Phase 10)
- [x] Laddered take-profits, break-even stop, trailing stop, stale (momentum-decay) exit, max hold
- [x] Conviction-scaled sizing, exposure cap, entries per day, losing-streak cooldown
- [x] Report: profit factor, results by exit reason, drawdown, PnL without the best trade, per-filter rug precision and missed-winner cost, and the **go-live checklist**
- [x] Paper fills with an extra slippage haircut, for honest results

## Phase 5: Product ✅
- [x] **Cloudflare deployment** ([DEPLOY.md](DEPLOY.md)): a Worker (dashboard, authenticated API, cron watchdog) and a Durable Object (engine on an alarm loop, SQLite)
- [x] Dashboard: positions with manual sell, trades, performance, go-live checklist, shadow outcomes, filter quality, decisions, discovery health, logs, pause/kill/reset controls
- [x] CLIs: `report`, `ctl`

## Phase 6: iPhone app and market awareness ✅
- [x] Installable iPhone web app (PWA): Home Screen icon, full screen, safe areas, light and dark, tab bar, pull to refresh
- [x] Native push notifications via Web Push (RFC 8291/8292 on WebCrypto, self-generated VAPID keys, dead-subscription pruning)
- [x] Equity curve history and per-position price marks; token logos from DexScreener
- [x] Market-regime gate: SOL/USD trend (Jupiter price API), launch-market temperature and rug rate scale or stop entries
- [x] Risk settings editable from the phone, bounded and persisted

## Phase 7: Hardening ✅
- [x] Independent second security opinion (GoPlus) next to RugCheck, including traps that can be switched on later
- [x] Live sells retry with escalating slippage when a dump outruns the limit
- [x] Hung-tick recovery and a cron stall watchdog with push alerts
- [x] SOL trend restored from stored snapshots after a restart, so the regime gate isn't blind
- [x] Daily recap notification; Home Screen badge; offline start from cached data

## Phase 8: Production fixes ✅
- [x] RPC failover across endpoints; a Workers-friendly free default (Solana's public RPC blocks Cloudflare, which silently failed every funding check and every pre-buy check)
- [x] Correct Token-2022 program ID in the pre-buy check (new pump.fun tokens are Token-2022 and were all refused)
- [x] Repeat sightings no longer reset a token's re-check backoff
- [x] In-app banner when the RPC refuses requests

## Phase 9: Transparency and control ✅
- [x] Switch the decision maker from the app, remembered across restarts
- [x] Activity → Scanned: every recent token with the stage it stopped at and the reason in words (schema v5)
- [x] Filter stats count unique tokens rather than repeat checks
- [x] GoPlus no longer vetoes tokens whose Token-2022 transfer-fee entry is 0%

## Phase 10: Free forever ✅
- [x] Self-learning decision maker trained on the bot's own shadow outcomes (logistic regression, held-out accuracy check, rules until ready); the paid Claude option is removed
- [x] Fits the Cloudflare Workers Free plan: a per-run budget under 50 outbound requests, lean storage under 100k rows written a day, usage meter in the app and a warning when on pace to pass a limit
- [x] Fixed a race where a rug-alert sell during a position's valuation crashed that valuation
- [x] Export closed trades as CSV from the app
- [x] Rules `momentum-v1`: no momentum credit while sellers dominate; penalties for churned volume and fresh post-graduation pumps. Nearly all-new-wallet top 10 is now a veto (from paper trades that passed every filter and rugged)

## Phase 11: Faster exits, constant learning ✅
- [x] Fast position loop: held positions re-priced every 7s between full cycles
- [x] Screening continues while entries are closed (cooldown, pause, full, risk-off), capped at 2 per loop, so learning never stalls
- [x] Free-plan writes cut again (live launches, wallet cache in memory; 10-minute watchlist batching; throttled position writes; unused index dropped): 12k-37k rows/day measured
- [x] Screening budget follows the typical cost with 1.5x headroom, so more tokens are checked per run without passing Cloudflare's hard limit
- [x] Stronger fresh-pump penalty in the rules (a pool minutes old already up 60%+)

## Phase 12: Honest learning data ✅
- [x] Passed tokens sampled every 3 minutes in their first hour (15-minute samples missed the dips that trigger stops, so the learner saw stopped-out trades as fine)
- [x] Push notification when the self-learning model becomes ready, or stops being ready

## Phase 13: Loss limit and live-plan safety ✅
- [x] Daily loss limit counts losses still sitting in open positions, not only closed trades
- [x] Live mode refuses to start on the Workers Free plan (a swap's confirmation needs more requests than one run allows); Node or Workers Paid instead
- [x] Swap confirmation checks blockhash expiry every 5th poll, cutting requests per swap

## Phase 14: Dead rugged positions ✅
- [x] A rugged position whose emergency sell keeps failing is written off after 20 attempts instead of being retried every few seconds forever (it held a slot and spent requests on every check)
- [x] "Emergency sell failed" is pushed once per position: critical alerts skip the hourly cap, so a retry loop used to send one every check

## Phase 15: Bounded storage, no blind positions ✅
- [x] Journal retention actually runs: screenings, shadow outcomes and decisions older than 30 days are deleted (the prune existed but was never called)
- [x] Index on outcome time: the per-minute market-regime check no longer scans the whole table (rows read grew with the table)
- [x] A position that can't be priced while its pool still exists is sold at market once past max hold (or after 30 failed checks)

## Phase 16: Token details and on-demand checks ✅
- [x] Tap any token (position, trade, scanned, decision) for a detail sheet: links, trade breakdown with price path, why it bought, every sell, last verdict, post-screening outcome and decisions
- [x] Check any token: paste an address or link, every safety filter runs (a full report, not stopping at the first fail), nothing is bought
- [x] "Holding now" on Home; trade notifications open the token they are about
- [x] Readable times in banners ("until 9:24 PM (in 3 min)"); a calm note instead of a warning when the bot is simply fully invested
- [x] Insider-network share capped at 100% (RugCheck's networks overlap and were double-counted, e.g. "141%")

## Phase 17: Honest outcomes, feed outage alerts ✅
- [x] A token missing from one DexScreener response no longer counts as rugged: 3 misses in a row are needed, and an empty batch is an outage (one miss used to mark it rugged for good, skewing the learner's labels, the filter-quality report and the market rug rate)
- [x] Alerts when discovery goes quiet for 20+ min or the rug feed is down for 10+ min, and when they recover
- [x] A manual sell that fails says so instead of reporting success

## Phase 18: Consistency pass ✅
- [x] Paper valuation applies the same haircut and fee as a paper sell (stops fired on a value about 1.5% better than a sale returned)
- [x] Tokens sold at a loss are never re-bought; only profitable exits go back on the watchlist after the cooldown
- [x] Home shows what open positions are worth (cash + positions now adds up to equity; it showed their cost)
- [x] The equity chart explains an empty range when the bot was offline, instead of saying the curve is still filling in

## Phase 19: Evidence-based strategy ✅
- [x] Shadow outcomes record each token's price path (schema v9, no extra rows)
- [x] Exit backtester replaying the live exit rules with paper costs, and an auto-tuner with a time-split check (tune on older 70%, verify on newest 30%)
- [x] Insights → Strategy lab: current vs suggested exits, results by token age, one-tap Apply
- [x] Minimum token age 10 → 90 minutes, from rug-timing research and this bot's own outcomes; editable in the app
- [x] momentum-v2: pullback bonus, 5-minute-spike and thin-trading penalties, survival bonus only in an uptrend
- [x] The self-learning model labels outcomes by replaying the current exits on their price paths
- [x] Take-profit ladder, stale exit and minimum age added to in-app settings

## Phase 20: Strategy refinements ✅
- [x] Too-young tokens are rechecked exactly when old enough, without using up watchlist checks (the 90-minute gate used most of them on waiting); a changed minimum age applies to the watchlist at once
- [x] Backtests and the learner's labels charge each token its own measured price impact
- [x] The daily recap mentions a Strategy lab suggestion
- [x] Trading settings grouped into Size and limits, Exits (in sell order) and Entries

## Phase 21: Picking well ✅
- [x] momentum-v2 no longer catches falling knives: a penalty when the 1h price falls 10%+ (30%+ heavier), and no buy without a 1h uptrend (a paper trade bought a token down 52% in the hour on buy pressure alone)
- [x] Strategy lab entry check: what the strategy picked vs what it passed over, under the current exits
- [x] While entries are closed the strategy's answer is still journaled ("would buy / would skip"), so every pass can be judged
- [x] Journal after downtime: late samples no longer become 15m / 1h / 4h results, outcomes close at their 4-hour window, and price paths with holes are not replayed
- [x] Token sheet shows the market at the bot's last check (age, 1h and 5m change, buy share, liquidity, volume)
- [x] Index on decisions by token (schema v10): the token sheet no longer scans 30 days of decisions

## Phase 22: Strategy research ✅
- [x] Offline research on 3,043 pump.fun graduations over three weeks, dead tokens included: rule search, exit tuning and walk-forward learned filters with pessimistic fills and three cost models. No strategy was profitable out of sample after costs ([RESEARCH.md](RESEARCH.md), scripts in `research/`)
- [x] Live mode buys nothing until the paper record passes the six trading checks (`LIVE_REQUIRE_PAPER_PROOF`, on by default); the app shows the hold
- [x] Pools drained below a quarter of the minimum liquidity past the minimum age are dropped for good
- [x] A token sold at a loss is never screened or bought again, even after the watchlist forgot it; a winner waits out the re-entry cooldown (index on positions by token, schema v11)
- [x] Turnover (1h volume ÷ market cap) added to the adaptive model; a model saved with the old feature list is retrained instead of used
- [x] A token dropped while on its bonding curve (out of checks, too old, thin) gets a fresh start when it graduates; before, the graduation was ignored

## Phase 23: The graduation play
- [x] A second strategy next to the main one: buy a pump.fun token when its bonding curve has just crossed 90% sold, sell a minute after it graduates, 25% curve stop, 60-minute limit ([STRATEGY.md](STRATEGY.md#the-graduation-play), research in [RESEARCH.md](RESEARCH.md#round-2-the-graduation-play))
- [x] Was on by default in paper mode after passing its third holdout test (cohort D: +6.2% a play at 2% costs a side)
- [x] Its own slots, size and daily cap; it shares the kill switch, pause, daily loss limit and market risk-off. In live mode it waits for its own paper record, separately from the main strategy's. The main strategy's limits leave plays out, and plays don't block the main strategy
- [x] Tokens on other curve designs (supply over 1 billion, or a market cap that doesn't fit the reported progress) are skipped and counted on the card; one with 2 billion supply had no sell route
- [x] The play's daily cap is spread over the day (at most 1/24th in any hour): signals come about 20 an hour, and a cap used up after midnight UTC left a record of one time of day
- [x] Live entries wait for each strategy's own paper record: plays can't unlock the main strategy, nor the reverse; the go-live checklist is the main strategy's
- [x] Fixed size as tested: a "caution" regime no longer halves plays
- [x] Graduation from Jupiter or the PumpPortal migration feed, whichever comes first (Jupiter lags 2 to 14 seconds)
- [x] Live entries capped at `LIVE_MAX_TRADE_SOL` before the buy; a bigger buy used to be refused by the live executor on every loop
- [x] Insights and the daily recap split results by strategy; positions carry a play label; the card notes skipped curves and a full Jupiter list
- [x] Play token icons from Jupiter show in the app (the dashboard's content security policy blocked them)
- [x] Research: four back-to-back cohorts of every pump.fun launch, rules and pass bars written down before each holdout was opened (`research/curve/`)

## Phase 24: The graduation play, re-tested
- [x] Found that the backtest sold stopped trades at exactly the stop price; the app's paper plays lose about 37% when stopped. Re-scored with stops filled at the stop minute's close, and halfway between (`research/curve/fills.py`)
- [x] Cohort E holdout, rules and bars fixed before it was opened (`PREREGISTERED_E.md`): the base play and three refinements (a volume band, a 95% entry, a fast-rise filter) all lose money with realistic stop fills
- [x] The play is **off by default**; still available as a setting and in the app, for paper testing
- [x] A restart no longer re-signals tokens the play already holds or traded
- [x] Signals record Jupiter's 5-minute volume at entry (`entryVolume5mUsd`), to compare live behaviour with the backtest

## Phase 25: Paper account and wallet groundwork
- [x] Paper balance can be set (a top-up keeps open positions) or reset (sells everything at market, then starts again), from the app's Settings, the API or `npm run ctl -- balance | new-account`
- [x] Money put in is tracked separately from profit (a `capital` ledger, schema v12): a top-up isn't shown as a gain; the equity curve, "since start", the daily loss limit and the losing-streak pause start again at a reset. Trade history and the paper record are kept
- [x] Entries are held while a reset sells; positions with no sell route are closed at their last value
- [x] Out-of-cash is told apart from a full exposure cap (it used to show "Fully invested"); a Home banner points to the top-up
- [x] Wallet card: SOL and SPL / Token-2022 balances of the bot wallet, or any wallet watched by its public address (read-only). Private keys and recovery phrases are refused, never saved or logged
- [x] A configured key shows the bot wallet in paper mode too (address only, nothing signed), so it can be funded and checked before going live
- [x] "To trade with a real wallet" checklist (key, funded, RPC, runner, paper record, acknowledgement, mode) with the fix for each, in the app and `npm run wallet`
- [x] RPC: an endpoint that refuses one request type without an API key (PublicNode and token-account reads) is no longer benched for 30 minutes; only that request moves to the next endpoint

## Phase 26: Wallets in the app
- [x] Create a bot wallet in the app or with `npm run wallet -- create`: a 12-word recovery phrase (BIP39), account 1 of the path Phantom and Solflare use, so the phrase opens it there too
- [x] Import a wallet you have: recovery phrase (12 to 24 words, optional passphrase; checksum and spelling checked without repeating the words) or private key (base58 or byte list). Accounts found at eight derivation paths, with balances; the one in use is pre-selected. A pasted address is refused (32 bytes would make a "key" anyone can derive)
- [x] Encrypted at rest: AES-256-GCM, key from HKDF over `WALLET_VAULT_KEY` or `DASHBOARD_TOKEN`, address authenticated with the ciphertext. An imported phrase is never stored
- [x] Back up (phrase and private key, with an alert), deposit, withdraw (System Program transfer built and signed locally; checked against mainnet by simulation), remove
- [x] Private RPC saved in the app (tested, encrypted, host only shown); go live and back to paper from the app, behind the checklist and a typed confirmation. The trader rebuilds after the running tick; if live can't start it stays in paper and says why. A new `TRADING_MODE` deploy puts the config back in charge
- [x] Home banners for a wallet not backed up yet or locked by a token change
- [x] Node: `npm run wallet -- create | import | withdraw | watch`; `keys/bot.keypair.json` used without editing `.env`

## Phase 27: Live trading details
- [x] Live entries sized to what the executor accepts: the per-trade cap and the 0.02 SOL wallet reserve are part of the risk check, so a wallet that can't afford a trade says "not enough cash" instead of failing every tick; entries close with a clear reason once the live daily spend cap is used up (resets at 00:00 UTC)
- [x] A live buy that went through on-chain is always booked, even when the book's cash lags the wallet (it was refused before, leaving tokens nothing tracked or sold); a new live book starts with no cash until the first wallet read
- [x] A sell that timed out but landed is booked from its own transaction on the next try (it used to sell a take-profit twice, or book the exit as a total loss when nothing was left); the wallet sync does the same
- [x] Rent back from empty token accounts: shown in the wallet card with a button, `npm run wallet -- reclaim`, and automatic in live mode (close-account transaction checked on mainnet by simulation)
- [x] Deposit QR code, made on the server (no outside service); the equity chart's labels stay readable over the line

## Next
- Live trading on Workers Free is not possible (a swap needs more requests than a run allows): the Node runner or Workers Paid
- SPL token withdrawals (SOL only for now), and selling tokens in the wallet the bot doesn't track
- More launchpads and AMMs: letsbonk, Meteora DBC, Raydium LaunchLab, raw Raydium and Meteora pool creation
- A multi-hop funding graph, marking funders seen behind rugs as known-bad
- Jito bundles with tips for sends, and dynamic priority fees from recent fee levels
- Backtest entry rules too (replay recorded screenings through the strategy, not only exits)
- Multiple strategies with capital split between them, and A/B comparison on the same candidate flow
- Sweep profits from the bot wallet to a cold wallet

## Known limitations
- Real-time sources cover pump.fun only. Other launchpads arrive only via DexScreener listings.
- On Cloudflare the `chain` source is off, so the generic sniper-bot registry learns more slowly (from rebuilt blocks only). This makes the bundle filters slightly more conservative.
- Rug detection relies partly on RugCheck's feed. A rug it misses or reports late is caught by the liquidity-drop exit or the stop loss instead, at a worse price.
- Paper fills are the quote minus a flat haircut. Real fills in busy minutes can be worse, so compare live results with paper results before scaling.
- RugCheck's and DexScreener's public APIs are rate-limited, and the public Solana RPC throttles wallet-history calls. Use a private RPC.
- The free public RPCs refuse token-account reads, which every live sell needs: live trading needs a private `RPC_URL`.
- In live mode the app doesn't track deposits and withdrawals: profit there comes from the trade record, not from the balance.
- Paper data from the old JSON portfolio file (before the SQL journal) is not migrated.
