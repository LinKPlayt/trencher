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
  - `momentum` (`momentum-v1`): a deterministic score. It weighs the safety score (50%), a healthy rather than parabolic 1h trend (only while buyers are still at least 45% of trades), buy pressure, and volume relative to liquidity. It subtracts for sellers dominating (under 40% buys), churned volume (over 8x liquidity in an hour) and a fresh pump (a pool under 30 minutes old already up 60%+, a heavy penalty). It buys at a conviction above 0.5.
  - `adaptive` (`adaptive-v1`): learns from this bot's own results. Free: no external API, it runs inside the Worker.
    - **Training data:** every finished shadow outcome (below), joined with the features recorded at its screening. Tokens that passed every filter count 3x, since those are what it judges.
    - **Label (a "win"):** the first take-profit (+50%) was reached and the stop (-25%) was never touched, or the token was still up 15%+ an hour later without rugging.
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
  - `MAX_EXPOSURE_SOL` or the balance leaves no room for a minimum-size entry
- **Market regime** (`REGIME_FILTER`): meme coins trade with SOL and with the launch market as a whole, so the bot checks the backdrop before every entry.
  - **Risk-off, no entries:** SOL fell at least `REGIME_SOL_RISKOFF_PCT` (6%) in the last hour.
  - **Caution, half size:** SOL fell at least `REGIME_SOL_CAUTION_PCT` (3%) in the last hour; or the median 60-minute return of tokens screened in the last 6 hours is below `REGIME_COLD_MEDIAN_X60` (0.8x, at least 10 samples); or 60% or more of them rugged.
  - SOL/USD comes from Jupiter's free price API, once a minute. If it is unavailable, the SOL checks are skipped (other checks still apply).
  - Open positions are always managed. A push alert fires when the market enters and leaves risk-off. The app shows the current state and reasons.
- **Sizing:** `POSITION_SIZE_SOL × (0.5 + conviction)` when `SIZE_BY_CONVICTION=true`. That gives 0.5x to 1.5x, capped by remaining exposure and by cash minus a 0.01 SOL reserve. In live mode, `LIVE_MAX_TRADE_SOL` and the compiled-in `HARD_LIMITS` cap it further.
- **On-chain pre-buy check** (`ONCHAIN_PREBUY_CHECK`): reads the mint account over RPC immediately before the swap.
  - It refuses the buy on any of these: a live mint or freeze authority, a permanent delegate, an active transfer hook, a non-transferable or pausable token, new accounts frozen by default, or a transfer fee.
  - This catches anything that changed since RugCheck indexed the token.
  - If the RPC call fails, the buy is refused, but the token stays on the watchlist.
- After a full exit, a token can't be re-bought for 6 hours. A rugged token is never re-bought.

- **In-app settings:** the size, position, exposure, loss-limit, stop, trailing, max-hold and liquidity-drop settings can be changed from the iPhone app within fixed bounds. They are stored in the database and override the deployed config. See [DEPLOY.md](DEPLOY.md#changing-settings).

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

This answers questions that closed trades alone can't:

- **Do the filters work?** Compare the rug rate of tokens that passed with the rug rate of tokens that were rejected.
- **What does each filter cost?** For each hard filter: of the tokens it rejected, how many later rugged (good) and how many went 2x anyway (missed profit). A filter with a low rug rate and a high miss rate is too strict.
- **Is the strategy picking well?** Compare the shadow returns of passed tokens with the bot's own trades.

Read it with `npm run report` (`--days=7`, `--json`), or on the dashboard.

## Go-live checklist

The report ends with an advisory checklist. Nothing enforces it, but don't fund a live wallet until every row passes:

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

## Tuning loop

1. Run in paper mode for at least a week.
2. `npm run report`: look at filter quality first. Loosen filters that reject many tokens that rarely rug but often go 2x. Tighten if passed tokens rug at more than about 10%.
3. Look at exits by reason. If most losses come from `stale` or `max hold`, entries are weak. If winners get stopped out at break-even and then run, widen the trailing stop or raise the first take-profit.
4. Change **one thing at a time** and give it several days. Results from a few trades are noise.
5. To compare `momentum` with `adaptive`, run them over the same period. Each decision is journaled with its strategy name.
