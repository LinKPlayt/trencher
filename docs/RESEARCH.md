# Strategy research: what the data says

This is an honest record of an attempt to find a trading strategy for freshly graduated pump.fun tokens that is
**profitable out of sample, after costs**. The short answer: none was found. Every rule and model that looked good
on the data it was built on lost money on later data it had not seen. This page lists the method, the numbers, and
what changed in the app because of them.

No backtest can prove future profit. The bar used here is lower and still was not met: a positive average trade on
held-out data after realistic costs, with a confidence interval that stays above zero.

The scripts are in [`research/`](../research/README.md). They are offline tools; the app does not run them.

## Data

- **Universe:** every pump.fun graduation (migration to PumpSwap), read from the migration account's transactions on
  the public Solana RPC. Survivorship bias would make any strategy look better, so dead tokens are included.
- **Real graduations only:** 55% of migration transactions put under 1 SOL into the new pool (degenerate or
  duplicate migrations whose price is meaningless). A real one starts with about 67 SOL. Kept: pools that started
  with at least 20 SOL, about **340 a day**.
- **Prices:** 5-minute USD candles from Jupiter's public chart API for each token's first 83 hours (they match
  GeckoTerminal within 1 to 3%), plus 1-minute candles for the first 16.5 hours. The 5-minute candle that contains
  the graduation is dropped, because it mixes in bonding-curve trades from minutes earlier.
- **Size:** 3,043 real graduations from 19 Nov to 10 Dec 2026 (all of the last 7 days, part of the 14 before that).

## How tokens behave after graduating

Median price as a multiple of the first post-graduation close (3,043 tokens):

| Time since graduation | 15 min | 30 min | 1 h | 90 min | 3 h | 6 h | 12 h | 24 h | 48 h |
|---|---|---|---|---|---|---|---|---|---|
| Median multiple | 1.00x | 0.71x | 0.32x | 0.17x | 0.09x | 0.07x | 0.07x | 0.06x | 0.05x |
| Still above graduation price | 49% | 37% | 27% | 21% | 15% | 13% | 13% | 11% | 8% |

The typical graduated token loses most of its value within 90 minutes and keeps sliding after that. Most of the
fall happens in the first hour or two, which is why the app waits 90 minutes (`MIN_TOKEN_AGE_MINUTES`) before it
considers a pool. A pool that has drained by then almost never recovers.

## Simulation

- Decisions at a candle's close use only data up to that close.
- A buy fills at the next candle's open (or the last close if nobody traded).
- A candle that touches both the stop and the target counts as the stop. A stop that gaps through fills near the
  open, not at the stop price. Wick highs count only partly toward targets.
- Three cost models per round trip, covering slippage, fees and stop overshoot: **low** about 3%, **mid** about
  3.7% (the Jupiter round trip and fees the app measures on real quotes), **high** about 6.5%.

## Results

### 1. Hand-written rules (476 entries x 6 exit styles)

Momentum, breakouts, pullbacks, dip buys, volume surges, turnover, age and market-cap bands, each with tight, standard,
wide, runner, scalp and long-hold exits. Searched on the oldest 60% of tokens (train).

- **Not one rule was profitable even on the training data at the low cost model.** The best lost 1.46% a trade.
- Simple baselines (buy at a fixed age and hold) lost 3% to 18% a trade.
- **Stage 2:** the best rules got their exits tuned on train, then were scored once on the newest 40% (test). Every
  one lost on test, mostly 5% to 16% a trade.
- The one rule that looked good on train, a "turnover" rule (15-minute volume above market cap, runner exits), made
  +19.8% a trade there, but only because of its 3 best trades (without them, -6%). On test it lost 5.6% a trade.

### 2. Learned filters (gradient boosting and logistic regression)

A single 60/40 split with rich price-history features gave a gradient-boosting model **+6.7% a trade on test at the
low cost model**, but on only 47 trades, with a 95% interval of -2.8% to +14.9% (p = 0.08), and -3.3% at the high
cost model. Not significant, and it did not survive the stricter test below.

**Walk-forward (the deployable test):** the model is retrained every day on earlier days only and trades the next
day, checking each token every 10 minutes from 30 minutes to 24 hours after graduation, as the app does. Features
are what DexScreener reports for a pair (price change, volume over 5 min / 1 h / 6 h / 24 h, market cap, pool age,
turnover). 18 test days:

| Model | Trades | Low cost (~3%) | Mid cost (~3.7%) | High cost (~6.5%) |
|---|---|---|---|---|
| Gradient boosting | 588 | -2.3% (95% CI -4.7 to +0.1) | -6.4% | -12.6% |
| Gradient boosting + price-history features | 576 | -2.4% (95% CI -4.8 to +0.1) | -6.5% | -12.6% |
| Logistic regression | 722 | -7.1% | -11.2% | -17.8% |
| Logistic regression + price-history features | 751 | -6.0% | -10.2% | -16.7% |

The best model wins about half its trades (median trade +4%), but its losses are bigger than its wins (profit factor
0.84 at low cost, 0.65 at mid cost). It is better than chance at ranking tokens; it is not good enough to pay for the
cost of trading them. The features it leaned on most: low market cap, high recent volume relative to size
(turnover), younger pools, rising volume and green candles.

### 3. Other ideas tested

- **Buying right after graduation (1-minute candles):** buying in minutes 1 to 5 gives a median of 1.0x after 15
  minutes and 0.21x to 0.26x after an hour. No early edge; the post-graduation dump dominates.
- **Large caps only** (market cap above $300k after 12 hours, 239 tokens): -0.7% to -1.7% a trade on test, even with
  a 1.6% round-trip cost.
- **Buying on the bonding curve before graduation:** the first pool price is a median 1.39x the last curve price,
  and the last 10 minutes of a curve that graduates run up a median 6.8x. Profiting from that needs predicting which
  curves will graduate (only a few percent do) and sub-second execution against professional snipers. It could not be
  tested properly with free data and is outside what a Cloudflare free-plan bot can do.

## What changed in the app

Nothing here justifies switching the bot to a new "proven" strategy, so none was added. What changed instead:

1. **Live trading waits for paper proof** (`LIVE_REQUIRE_PAPER_PROOF`, on by default). In live mode the bot opens no
   new positions until its most recent 30 days of paper trading pass the six trading checks on the Insights
   go-live checklist (enough trades over enough days, net profit, profit factor, not one lucky trade, drawdown).
   Sells, stops and emergency exits always run.
2. **Drained pools are dropped for good.** A pool past the minimum age with liquidity under a quarter of
   `MIN_LIQUIDITY_USD` leaves the watchlist instead of being re-checked up to 12 times.
3. **Turnover feeds the self-learning model.** 1-hour volume relative to market cap, the strongest single feature
   here, is now one of the adaptive model's inputs. The model still has to beat chance on recent tokens before it
   decides anything.
4. **No re-buying losers.** A token the bot sold at a loss is never screened or bought again, even after the
   watchlist forgot it (eviction or restart). A token sold in profit waits out the 6-hour re-entry cooldown.
5. **The 90-minute minimum age stays.** The decay table above is the reason.

## What would change the conclusion

- **The bot's own journal.** Every screened token's price path is recorded whether the bot trades it or not, and the
  Strategy lab replays strategies and exits on those paths. Its numbers come from real quotes at the moment of
  decision, which this offline study can only approximate.
- **A paper record that passes the checklist.** If the paper bot passes all six trading checks over several weeks,
  that is real out-of-sample evidence, and it is exactly what unlocks live buying.
- **More history.** 3,043 tokens over three weeks is enough to reject the ideas above with confidence. A small edge
  (around 1% a trade) would need months of data to confirm.

Until then the honest position is: paper trading is the default, live trading is gated, and any live funds should be
an amount you can lose entirely.
