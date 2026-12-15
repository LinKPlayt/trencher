# Strategy, exits and measurement

The safety filters keep the bot out of most rugs. They don't make it profitable by themselves. Profit depends on three things this document covers:

1. **Which** filter survivors get bought (the strategy).
2. **How much** and **how often** (sizing and entry limits).
3. **How positions are exited.** For meme coins, exits usually matter more than entries.

It also covers how the bot **measures** whether all of this works. Nothing here is guaranteed to make money. The journal and the go-live checklist exist so you find out in paper mode, not with real SOL.

## Entry pipeline

```
watchlist due ─► pre-screen (batched market data) ─► full screen (RugCheck, bundles, Jupiter round-trip)
   ─► strategy.decide()  ─► risk.canOpen() / positionSize()  ─► on-chain pre-buy check  ─► executor.buy()
```

- **Strategy** (`STRATEGY`) only sees tokens that passed every hard filter. It returns `buy` or `skip` with a conviction from 0 to 1 and a rationale. Every decision is journaled.
  - `momentum` (`momentum-v2`): a deterministic score. It weighs the safety score (50%), a healthy rather than parabolic 1h trend (only while buyers are still at least 45% of trades), buy pressure, and volume relative to liquidity. It subtracts for sellers dominating (under 40% buys), churned volume (over 8x liquidity in an hour) and a fresh pump (a pool under 30 minutes old already up 60%+, a heavy penalty). New in v2 (see [Why these rules](#why-these-rules)):
    - **Pullback, not spike:** a small bonus for a 5-minute dip (0 to -12%) inside a 1-hour uptrend, and a penalty for buying the top of a 5-minute candle up 30%+.
    - **Survival:** a small bonus for a pool 2 hours or older, only when it is also trending up (an old flat token is not a trade).
    - **Thin trading:** a penalty under 30 trades in the last hour.
    - **Falling knife:** a penalty when the price fell more than 10% in the last hour (heavier past 30%). Dip buyers can outnumber sellers while a token halves; one paper trade bought a token down 52% in the hour on "buy pressure" alone.
    - **Uptrend required:** without a healthy 1-hour uptrend (+5% to +150% with buyers at least 45% of trades), conviction is capped at the buy line, so flow alone is never a buy. Flat tokens go nowhere, and a round trip costs several percent.
    - It buys at a conviction above 0.5.
  - `adaptive` (`adaptive-v1`): learns from this bot's own results. Free: no external API, it runs inside the Worker.
    - **Training data:** every finished shadow outcome (below), joined with the features recorded at its screening. Tokens that passed every filter count 3x, since those are what it judges.
    - **Label (a "win"):** when the token's price path was recorded, the bot's *current* exit rules are replayed on it (the same simulator as the Strategy lab) and a win is a trade that would have made money after costs. Older outcomes without a path fall back to: the first take-profit (+50%) was reached and the stop (-25%) was never touched, or the token was still up 15%+ an hour later without rugging.
    - **Model:** an L2-regularised logistic regression over about 20 features (safety score, liquidity, volume/liquidity, buy pressure, price changes, holder concentration, insider and bundle shares, round-trip cost and others). It retrains every 30 minutes when there are new outcomes; the model is stored in the database.
    - **Buying:** only candidates whose predicted win chance is in the top quarter of what usually passes the filters (and above the base win rate). Conviction, and so size, grows with the margin. The rationale names the features that drove the call.
    - **Notifications:** you get a push when it becomes ready to decide, and if it later drops below the bar.
    - **Guard rails:** it needs `ADAPTIVE_MIN_SAMPLES` (60) finished outcomes and 8 wins, and its accuracy (AUC) on the newest 25% of tokens, after training on the older 75%, must be at least 0.55. Until then the rules decide, and the decision says so.
  - **Switching in the app:** Settings → Decision maker switches between the two at runtime and shows the model's progress, accuracy and what it has learned matters. The choice is stored in the database and overrides `STRATEGY` from then on. Filters and risk limits are the same either way.
- **Risk gate** refuses new entries in these cases:
  - the kill switch is engaged, or entries are paused
  - `MAX_OPEN_POSITIONS` is reached
  - `MAX_DAILY_LOSS_SOL` is hit: today's closed-trade losses plus open positions currently marked below their cost (open gains don't offset anything)
  - `MAX_ENTRIES_PER_DAY` is reached
  - a losing-streak cooldown is running (`LOSS_STREAK_LIMIT` losses in a row → `LOSS_STREAK_COOLDOWN_MINUTES`)
  - `MAX_EXPOSURE_SOL` leaves no room for a minimum-size entry, or the cash doesn't cover one ("not enough cash": in paper mode, top up or reset in Settings › Paper account)
  - a paper account reset is selling the open positions
  - In paper mode a reset starts the daily loss limit and the losing-streak count again; a top-up changes neither.
- **Market regime** (`REGIME_FILTER`): meme coins trade with SOL and with the launch market as a whole, so the bot checks the backdrop before every entry.
  - **Risk-off, no entries:** SOL fell at least `REGIME_SOL_RISKOFF_PCT` (6%) in the last hour.
  - **Caution, half size:** SOL fell at least `REGIME_SOL_CAUTION_PCT` (3%) in the last hour; or the median 60-minute return of tokens screened in the last 6 hours is below `REGIME_COLD_MEDIAN_X60` (0.8x, at least 10 samples); or 60% or more of them rugged.
  - SOL/USD comes from Jupiter's free price API, once a minute. If it is unavailable, the SOL checks are skipped (other checks still apply).
  - Open positions are always managed. A push alert fires when the market enters and leaves risk-off. The app shows the current state and reasons.
- **Sizing:** `POSITION_SIZE_SOL × (0.5 + conviction)` when `SIZE_BY_CONVICTION=true`. That gives 0.5x to 1.5x, capped by remaining exposure and by cash minus a 0.01 SOL reserve. In live mode every entry is also capped at `LIVE_MAX_TRADE_SOL` (the live executor refuses anything bigger), and the compiled-in `HARD_LIMITS` cap that.
- **On-chain pre-buy check** (`ONCHAIN_PREBUY_CHECK`): reads the mint account over RPC immediately before the swap.
  - It refuses the buy on any of these: a live mint or freeze authority, a permanent delegate, an active transfer hook, a non-transferable or pausable token, new accounts frozen by default, or a transfer fee.
  - This catches anything that changed since RugCheck indexed the token.
  - If the RPC call fails, the buy is refused, but the token stays on the watchlist.
- After a full exit, a token can't be re-bought for 6 hours. A rugged token is never re-bought.

- **In-app settings:** the size, position, exposure, loss-limit, stop, take-profit ladder (two levels), trailing, max-hold, stale, liquidity-drop and minimum token age settings can be changed from the iPhone app within fixed bounds. They are stored in the database and override the deployed config. See [DEPLOY.md](DEPLOY.md#changing-settings).

- **Screening never pauses:** while entries are closed (losing-streak cooldown, pause, full slots, market risk-off) the bot keeps checking up to 2 tokens per loop, so the journal, the Scanned view and the self-learning model keep getting data. Only the kill switch stops screening.

## Exits

- **Position checks:** while holding, positions are re-priced every `POSITION_CHECK_SECONDS` (7) between full 15-second loops, so a stop reacts in seconds rather than up to 15.

Every tick, each open position is valued with a live sell quote for its full size, so price impact is included. In paper mode the value also takes the same slippage haircut and fee as a paper sell, so stops and take-profits are judged on what selling would actually return. Pool liquidity comes from one batched DexScreener call. The first rule that fires wins:

| # | Rule | Setting | Sells |
|---|------|---------|-------|
| 1 | Kill switch | dashboard / `npm run ctl -- kill` / `data/KILL` | all |
| 2 | Stop loss, or **break-even stop** after the first take-profit | `STOP_LOSS_PCT`, `BREAKEVEN_AFTER_TP` | all |
| 3 | Trailing stop: once up `TRAILING_ACTIVATE_PCT`, a `TRAILING_STOP_PCT` drop from the peak | | all |
| 4 | **Liquidity drop**: pool liquidity down `LIQUIDITY_DROP_EXIT_PCT` from entry. This is an LP pull in progress, even if the price still looks fine | | all |
| 5 | Take-profit ladder, e.g. `50:0.5,150:0.5` | `TAKE_PROFIT_LEVELS` | that fraction |
| 6 | Max hold | `MAX_HOLD_MINUTES` | all |
| 7 | Stale: no momentum after `STALE_AFTER_MINUTES` (moved less than `STALE_MAX_MOVE_PCT`) | | all |

Exits that don't wait for a tick:

- **Rug feed alert:** a held token appears in RugCheck's live rug feed. The bot sells immediately.
- **After a sell:** a token sold at a profit can be bought again after a 6-hour cooldown. A token sold at a loss (a stop, a rug, a stale exit) is dropped for good.
- **Write-off:** no sell route for 20 checks in a row *and* either no pool left, or the token is a confirmed rug whose emergency sell keeps failing (DexScreener can show a drained pool for a while).
- **No price, pool still there:** if a position can't be valued for 10 checks in a row and is past `MAX_HOLD_MINUTES` (or for 30 checks in any case), it is sold at whatever the market gives, so it can't sit open with its exits unable to run. The position is booked as a total loss, so it stops blocking capacity.
- **Dust:** a partial sell that would leave less than 0.003 SOL sells everything instead.

The ladder plus the break-even stop is the core idea. Once the first take-profit has filled, a position can no longer turn into a loss, and the rest rides with a trailing stop.

## The graduation play

A second, independent strategy (`GRADUATION_PLAY`, or Settings → Graduation play in the app). **Off by default**;
the switch in the app wins over the setting. It doesn't use the filters or the decision maker above. It trades the
end of a pump.fun bonding curve: the curve's price rises steeply as it fills, and a token bought at 90% sold is worth
about 1.65x if the curve completes.

**It is not proven.** It passed the cohort D holdout (+6.2% a play at 2% costs a side), but that backtest sold every
stopped trade at exactly the stop price. Curves often fall through a stop inside one minute, and the app's own paper
plays lose about 37% when stopped. With stops filled that way, it failed the cohort E holdout fixed in advance
(−4.0% a play at the app's paper cost), and so did three refinements tested with it:
[RESEARCH.md](RESEARCH.md#cohort-e-the-play-fails-with-realistic-stop-fills). It stays here for paper testing.

- **Signal:** every full loop, two requests to Jupiter's free token API list pump.fun curves between 78% and 99.5%
  sold that traded in the last 5 minutes. A token is bought when its curve has **just crossed** `GRADUATION_ENTRY_PCT`
  (90): it was seen below that level earlier, it launched under 10 minutes ago, or the scanner has been watching
  for 5+ minutes without a gap (so anything new above the level crossed since the last poll). Only SOL-quoted
  curves, never a completed one, and never the same token twice.
- **Exits** (instead of the table above):
  1. **Graduated:** sell `GRADUATION_EXIT_DELAY_SECONDS` (60) after the curve completes. Jupiter reports a
     graduation 2 to 14 seconds after it happens (six measured, median about 10); PumpPortal's migration event is a
     second source.
  2. **Curve stop:** the price falls `GRADUATION_STOP_PCT` (25%) below entry before graduating (judged on the sell
     quote, with an allowance for the fees already in it).
  3. **Time limit:** not graduated after `GRADUATION_MAX_MINUTES` (60).
  4. The kill switch and rug alerts sell plays like any position.
- **Its own limits:** `GRADUATION_POSITION_SOL` (0.1) per play, `GRADUATION_MAX_OPEN` (2) at once,
  `GRADUATION_MAX_ENTRIES_PER_DAY` (40), spread over the day: at most 1/24th of it (rounded up) in any hour, so the
  record covers every hour, not just the first few after midnight UTC (signals come about 20 an hour). Plays don't use
  the main strategy's slots, exposure, daily entry cap or losing-streak pause, and the main strategy's trades don't
  block plays. Shared with the main strategy: the kill switch, pause, `MAX_DAILY_LOSS_SOL` (counting both), market
  risk-off (a SOL crash), and in live mode `LIVE_MAX_TRADE_SOL`. The live paper-proof gate applies to plays too, but
  judges the play's own paper record, not the main strategy's (the card shows how many checks pass). A "caution"
  regime doesn't halve plays: it reads the main strategy's screened tokens, and the play was tested at a fixed size.
  Tokens on other curve designs (more than 1 billion supply, or a market cap that doesn't fit the reported progress)
  are skipped and counted on the card.
- **Journal:** every signal is recorded as a decision (`graduation-play`), bought or not, with the reason when it
  wasn't. Insights splits results by strategy; the daily recap and the Graduation play card show the play's own.
- **Settings in the app:** entry level, play size, plays open at once, curve stop and time limit.
- **Requests:** 2 per full loop while on, plus 1 per position check while a play is still on its curve.

## Measurement: the journal

Tokens that passed every filter are sampled every 3 minutes for their first hour (others every 15), so the dip that would have triggered a stop is captured and the self-learning model's "win" labels stay honest.

Everything lives in the SQLite database (`DB_PATH` on Node, Durable Object storage on Cloudflare). Screenings, shadow outcomes and decisions are kept for 30 days; trades and fills are kept forever.

| Table | What |
|-------|------|
| `screenings` | Every full screening: verdict, hard and soft failures, the failure reasons in words, and a compact feature vector. The report counts unique tokens, not re-checks. |
| `decisions` | Every strategy decision with conviction and rationale |
| `positions` / `fills` | Every position (paper and live kept separately) and every buy and sell |
| `outcomes` | **Shadow tracking:** every screened token, traded or not, is followed for 4 hours |

Shadow tracking samples each token's price and liquidity at +15 minutes, +1 hour and +4 hours. It records the best and worst multiple seen, and marks the token **rugged** if any of these happen:
- the pool disappears (DexScreener returns no pair for it 3 samples in a row; a single miss is usually the API, and an empty batch is treated as an outage)
- liquidity falls 90%
- price falls 90%
- the rug feed flags it

**After downtime** (the bot offline for a while), samples taken too late don't count: a checkpoint only records a price taken within a tolerance of it (+15m: up to 10 minutes late; +1h: 15; +4h: 60), and an outcome past its 4-hour window is closed with what was measured in time. A price path with a hole of more than 45 minutes is not replayed by the Strategy lab or used for the self-learning labels.

This answers questions that closed trades alone can't:

- **Do the filters work?** Compare the rug rate of tokens that passed with the rug rate of tokens that were rejected.
- **What does each filter cost?** For each hard filter: of the tokens it rejected, how many later rugged (good) and how many went 2x anyway (missed profit). A filter with a low rug rate and a high miss rate is too strict.
- **Is the strategy picking well?** Insights → Strategy lab → "Does the strategy pick well?" compares its picks with the tokens it passed over.

Read it with `npm run report` (`--days=7`, `--json`), or on the dashboard.

## Go-live checklist

The report ends with a checklist for the main strategy (graduation plays are left out: the play has its own record). Don't fund a live wallet until every row passes. In live mode the first six rows are enforced on each strategy's most recent 30 days of **paper** trading, separately: the main strategy waits for its own record and the graduation play for its own, so one can't unlock the other (the window ends at the last paper trade, so the proof does not expire once live) (`LIVE_REQUIRE_PAPER_PROOF`, on by default): the bot opens no new live positions until they pass, and the app says how many pass so far. Sells, stops and emergency exits always run. Set it to `false` only if you accept trading a strategy that has not shown it works.

| Check | Requirement |
|-------|-------------|
| sample size | ≥ 40 closed trades |
| time span | ≥ 7 days between the first and last trade (more than one market mood) |
| net profit | total PnL > 0, after fees and the paper slippage haircut |
| profit factor | gross wins ÷ gross losses ≥ 1.3 |
| not one lucky trade | PnL is still > 0 with the single best trade removed |
| drawdown | the worst peak-to-trough fall is no larger than total profit |
| passed tokens rarely rug | ≤ 10% of passed tokens rugged, over ≥ 30 settled |
| filters beat baseline | passed tokens rug less often than rejected ones |

Paper fills use real Jupiter quotes, minus `PAPER_EXTRA_SLIPPAGE_PCT` (1.5% by default) on every fill and a 0.0005 SOL fee per transaction. Live fills are usually still somewhat worse, especially in busy minutes. When going live, start at the smallest size and compare live results with paper results for the same period before scaling up.

## Strategy lab (backtester)

Insights → **Strategy lab** replays exit rules on what tokens actually did, for free and without any outside service.

- **Data:** from schema v9 the journal stores each tracked token's price path, `[minutes since screening, price ÷ screened price]`, in the same row update as every sample (no extra rows). Passed tokens are sampled every 3 minutes in their first hour, then every 15, for 4 hours. A pool that disappears is recorded as a price of 0.
- **Replay:** for every recent token that passed the filters (the newest 300), it buys at the screened price and runs the same rules in the same order as the live exits: stop (break-even after a take-profit), trailing stop, take-profit ladder, max hold, stale. Costs are the paper executor's (`PAPER_EXTRA_SLIPPAGE_PCT` each way plus the network fee), plus half of each token's measured round-trip loss on each side: the price impact at your position size, from the Jupiter quote taken when it was screened.
- **Tuning:** it changes one setting at a time over a fixed grid (stop, first take-profit level and size, second level, trailing start and distance, max hold, stale exit) until nothing improves, on the **older 70%** of tokens only. A suggestion is shown only if it also beats your settings on the **newest 30%**, is profitable there, and there are at least 30 tokens. Otherwise it says why (usually: it would be curve-fitting).
- **Apply** writes the suggested values as in-app settings; Settings → Trading settings → Defaults undoes it. The daily recap mentions it when the lab has a suggestion.
- **Does the strategy pick well?** Of the tokens that passed every filter, the same replay for those the strategy picked to buy vs those it passed over. If the picks don't beat the rest (after at least 10 of each), the entry rules aren't adding anything. While entries are closed (fully invested, cooldown, paused, market risk-off) the strategy is still asked, and its answer is journaled as a "would buy / would skip" decision (shown as such in the app) so those tokens count too. Nothing is bought.
- **By token age:** the same replay grouped by how old the pool was when screened. This is how to check the `MIN_TOKEN_AGE_MINUTES` gate on your own data.
- **Limits:** moves between samples are missed (stops fill at the next sample, gaps included), the liquidity-pull exit isn't modelled, and live costs differ from paper. Past results do not guarantee future ones.

## Why these rules

What public research and this bot's own journal say, and what changed because of it (December 2026):

- **Most rugs happen early.** A study of 76,469 Solana rug pulls put the median time from launch to rug at about 35 minutes, with three quarters within about 93 minutes ([arXiv 2611.13342](https://arxiv.org/pdf/2611.13342)); others find most memecoins show rug traits within the first hour ([arXiv 2608.20271](https://arxiv.org/pdf/2608.20271), [SolRugDetector](https://arxiv.org/html/2603.24625v1)), and nearly all pump.fun tokens show pump-and-dump traits ([Solidus Labs](https://www.soliduslabs.com/reports/solana-rug-pulls-pump-dumps-crypto-compliance)). This bot's own shadow outcomes agreed: of tokens that passed every filter, 79% of those screened under 30 minutes old later rugged, against 8 to 11% of those over 90 minutes. **Change:** `MIN_TOKEN_AGE_MINUTES` default 10 → **90**, editable in the app. A token that is only too young is rechecked exactly when it reaches the minimum age, without using up any of its 12 watchlist checks.
- **Very few tokens make it.** Under 1-2% of pump.fun launches graduate ([Crypto Briefing](https://cryptobriefing.com/pump-fun-token-survival-rate-study/), [DEXTools](https://www.dextools.io/news/pump-fun-graduation-collapse-solana-fees-2026)). Buying is the exception, so a strict entry is cheap.
- **Exits are where the edge is, and nobody has a proven rule.** Practitioner guides converge on taking the stake out early (around 2x) and trailing the rest ([DEXTools](https://www.dextools.io/tutorials/memecoin-trading-strategy-take-profits), [MadeOnSol](https://madeonsol.com/blog/solana-memecoin-exit-strategy-guide)); the one public grid-search backtest found the right entry/exit pair matters more than either alone ([backtest](https://ketchupjl.github.io/backtesting)). **Change:** instead of guessing, the Strategy lab tunes the exits on this bot's own recorded paths and only suggests what holds up out of sample.
- **Chasing candles and dead pools lose to costs.** **Change:** momentum-v2's pullback / spike / thin-trading rules above.

- **Offline research found no strategy that beats costs.** 3,043 pump.fun graduations over three weeks, 476 hand-written entry rules with 6 exit styles, and learned models tested walk-forward: nothing made money on data it was not built on. The median graduated token is at 0.17x after 90 minutes and 0.06x after a day ([docs/RESEARCH.md](RESEARCH.md)). **Change:** live mode waits for paper proof, pools that have drained (liquidity under a quarter of `MIN_LIQUIDITY_USD` past the minimum age) are dropped from the watchlist for good, tokens sold at a loss are never bought again, and turnover (1h volume ÷ market cap) is a feature of the adaptive model.

## Tuning loop

1. Run in paper mode for at least a week.
2. `npm run report`: look at filter quality first. Loosen filters that reject many tokens that rarely rug but often go 2x. Tighten if passed tokens rug at more than about 10%.
3. Open **Insights → Strategy lab**. If it suggests exit settings, they beat yours on tokens it did not tune on; apply them, or change one setting at a time by hand.
4. Look at exits by reason. If most losses come from `stale` or `max hold`, entries are weak. If winners get stopped out at break-even and then run, widen the trailing stop or raise the first take-profit.
5. Change **one thing at a time** and give it several days. Results from a few trades are noise.
6. To compare `momentum` with `adaptive`, run them over the same period. Each decision is journaled with its strategy name.
