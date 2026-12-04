# Roadmap

Each phase must work, be tested, and be run in paper mode before the next phase starts. **Real money only moves in Phase 3 and later, and starts small.**

## Phase 1: Baseline ✅ (this commit)
Goal: a complete, safe loop end to end, with no funds at risk.

- [x] TypeScript project, config validated with zod, structured logging
- [x] Data clients: DexScreener (discovery + market), RugCheck (risk report), Jupiter (quotes)
- [x] 20 safety filters across 3 staged checks, failing closed ([SAFETY_FILTERS.md](SAFETY_FILTERS.md))
- [x] Deterministic risk manager: sizing, max positions, daily loss limit, TP/SL/time exits, kill switch
- [x] Paper executor priced from live Jupiter quotes; portfolio saved to JSON
- [x] Baseline `momentum-v0` strategy behind a `Strategy` interface
- [x] Wallet loading (keypair or watch-only), `wallet:new` generator
- [x] CLIs: `check <mint>`, `scan`, `start`; offline unit tests

**Exit criteria:** run paper mode for several days, then review rejected and accepted tokens by hand to tune thresholds.

## Phase 2: Stronger rug defence and data
- [x] **Real-time discovery** ([DISCOVERY.md](DISCOVERY.md)): PumpPortal WS + trustless pump.fun log decoding over RPC WS + DexScreener; cross-source dedupe; auto-reconnect
- [x] **Graduation tracking** (bonding curve → PumpSwap migration) as the main entry point
- [x] Watchlist with batched pre-screening, permanent/transient failure classification and backoff
- [x] Launch-context filters: serial creator (hard), graduation speed, dev buy
- [ ] More launchpads / AMMs: letsbonk, Meteora DBC, Raydium LaunchLab, raw Raydium/Meteora pool creation
- [x] SQLite persistence: watchlist, creator launch history, known rugs survive restarts
- [x] Creator reputation: RugCheck `creatorTokens` history + **live rug feed** (rug_feed and creator_rugs filters, emergency exit on a held token)
- [x] **Bundle / sniper detection** ([BUNDLES.md](BUNDLES.md)): creation-block and multi-wallet buys from the live chain stream, generic-bot exclusion, one-hop funding clusters, current insider holdings
- [ ] Multi-hop funding graph; mark funders seen behind rugs as known-bad
- Confirm mint/freeze authorities directly on-chain via RPC; a second independent security API
- Full `simulateTransaction` honeypot test (buy + sell)
- Watch open positions: exit on LP pull, a whale dumping, or an authority being re-enabled
- Extend the SQLite store to every snapshot, verdict and trade (this becomes the AI's training and eval data)

## Phase 3: Live execution (small size)
- `LiveExecutor`: Jupiter swap API → sign → send through a private RPC / Jito bundle → confirm, with retries
- Dynamic priority fees and slippage; checks for partial fills and failed transactions
- Reconcile on-chain token balances with the portfolio on startup
- Hard caps in code (max SOL per trade, per day, total) that config cannot raise
- Encrypted key storage; the bot wallet is funded from a separate cold wallet, and profits are swept back
- Alerts (Telegram/Discord) for every trade, error and kill-switch event

## Phase 4: AI decision layer
- `AiStrategy` implements the same `Strategy` interface. It sees only tokens that passed the filters, plus market context
- An LLM (Claude) reviews token metadata, socials and narrative and scores conviction, with structured output and a written rationale for each decision
- The AI proposes and the risk manager decides: the AI can never bypass the filters or the limits
- Backtest and paper-compare AI against `momentum-v0` on recorded Phase 2 data before it goes live
- Learned exits: trailing stops, partial take-profits, momentum-decay exits

## Phase 5: Product
- Dashboard (web or desktop): live positions, PnL, the filter report for each token, controls (pause, kill, change limits)
- Multiple strategies with capital allocated between them, performance attribution
- Deployment: a long-running service with health checks and auto-restart

## Known baseline limitations
- Real-time sources cover pump.fun only. Other launchpads arrive only via DexScreener listings.
- The paper portfolio is still a JSON file. Moving it into SQLite comes with the trade journal.
- Rug detection relies on RugCheck's feed. A rug it misses, or reports late, isn't caught by the emergency exit (the stop-loss still applies).
- The `chain` source on the public RPC drops the connection now and then (it auto-reconnects). Use a private RPC for production.
- Paper fills assume the quoted price with no extra slippage, plus a flat 0.0005 SOL fee per transaction.
- RugCheck's public API is rate-limited. Heavy use will need an API key.
