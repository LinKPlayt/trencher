# Strategy research: what the data says

An honest record of the search for a pump.fun trading strategy that is **profitable out of sample, after costs**.

- **Round 1, trading tokens after they graduate: nothing worked.** Every rule and model that looked good on the data
  it was built on lost money on later data it had not seen.
- **Round 2, the end of the bonding curve: the graduation play passed one test, then failed the next.** Buying when
  a curve passes 90% sold and selling a minute after it graduates passed a test whose rule and pass bar were written
  down before the data was opened (cohort D: +6.2% a trade at 2% costs a side). But that backtest sold every stopped
  trade at exactly the stop price, and curves often fall straight through a stop. Scored with stops filled the way
  the app's own paper plays fill, the edge is gone on every cohort pooled, and on a fifth day (cohort E, rules and
  bar fixed in advance) the play and three refinements all lost money. **It is off by default.**

No backtest can prove future profit. The bar used here: a positive average trade on held-out data after realistic
costs, with a bootstrap p-value under 0.05. In round 2 the rule and the bar were also fixed before each holdout was
opened.

The scripts are in [`research/`](../research/README.md). They are offline tools; the app does not run them.

## Round 1: trading after graduation (no edge found)

### Data

- **Universe:** every pump.fun graduation (migration to PumpSwap), read from the migration account's transactions on
  the public Solana RPC. Survivorship bias would make any strategy look better, so dead tokens are included.
- **Real graduations only:** 55% of migration transactions put under 1 SOL into the new pool (degenerate or
  duplicate migrations whose price is meaningless). A real one starts with about 67 SOL. Kept: pools that started
  with at least 20 SOL, about **340 a day**.
- **Prices:** 5-minute USD candles from Jupiter's public chart API for each token's first 83 hours (they match
  GeckoTerminal within 1 to 3%), plus 1-minute candles for the first 16.5 hours. The 5-minute candle that contains
  the graduation is dropped, because it mixes in bonding-curve trades from minutes earlier.
- **Size:** 3,043 real graduations from 19 Nov to 10 Dec 2026 (all of the last 7 days, part of the 14 before that).

### How tokens behave after graduating

Median price as a multiple of the first post-graduation close (3,043 tokens):

| Time since graduation | 15 min | 30 min | 1 h | 90 min | 3 h | 6 h | 12 h | 24 h | 48 h |
|---|---|---|---|---|---|---|---|---|---|
| Median multiple | 1.00x | 0.71x | 0.32x | 0.17x | 0.09x | 0.07x | 0.07x | 0.06x | 0.05x |
| Still above graduation price | 49% | 37% | 27% | 21% | 15% | 13% | 13% | 11% | 8% |

The typical graduated token loses most of its value within 90 minutes and keeps sliding after that. Most of the
fall happens in the first hour or two, which is why the app waits 90 minutes (`MIN_TOKEN_AGE_MINUTES`) before it
considers a pool. A pool that has drained by then almost never recovers.

### Simulation

- Decisions at a candle's close use only data up to that close.
- A buy fills at the next candle's open (or the last close if nobody traded).
- A candle that touches both the stop and the target counts as the stop. A stop that gaps through fills near the
  open, not at the stop price. Wick highs count only partly toward targets.
- Three cost models per round trip, covering slippage, fees and stop overshoot: **low** about 3%, **mid** about
  3.7% (the Jupiter round trip and fees the app measures on real quotes), **high** about 6.5%.

### Results

#### 1. Hand-written rules (476 entries x 6 exit styles)

Momentum, breakouts, pullbacks, dip buys, volume surges, turnover, age and market-cap bands, each with tight, standard,
wide, runner, scalp and long-hold exits. Searched on the oldest 60% of tokens (train).

- **Not one rule was profitable even on the training data at the low cost model.** The best lost 1.46% a trade.
- Simple baselines (buy at a fixed age and hold) lost 3% to 18% a trade.
- **Stage 2:** the best rules got their exits tuned on train, then were scored once on the newest 40% (test). Every
  one lost on test, mostly 5% to 16% a trade.
- The one rule that looked good on train, a "turnover" rule (15-minute volume above market cap, runner exits), made
  +19.8% a trade there, but only because of its 3 best trades (without them, -6%). On test it lost 5.6% a trade.

#### 2. Learned filters (gradient boosting and logistic regression)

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

#### 3. Other ideas tested

- **Buying right after graduation (1-minute candles):** buying in minutes 1 to 5 gives a median of 1.0x after 15
  minutes and 0.21x to 0.26x after an hour. No early edge; the post-graduation dump dominates.
- **Large caps only** (market cap above $300k after 12 hours, 239 tokens): -0.7% to -1.7% a trade on test, even with
  a 1.6% round-trip cost.
- **Buying on the bonding curve before graduation:** the first pool price is a median 1.39x the last curve price,
  and the last 10 minutes of a curve that graduates run up a median 6.8x. Profiting from that needs predicting which
  curves will graduate (only a few percent do) and sub-second execution against professional snipers. It could not be
  tested properly with free data and is outside what a Cloudflare free-plan bot can do.

### What changed in the app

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

### What would change the conclusion

- **The bot's own journal.** Every screened token's price path is recorded whether the bot trades it or not, and the
  Strategy lab replays strategies and exits on those paths. Its numbers come from real quotes at the moment of
  decision, which this offline study can only approximate.
- **A paper record that passes the checklist.** If the paper bot passes all six trading checks over several weeks,
  that is real out-of-sample evidence, and it is exactly what unlocks live buying.
- **More history.** 3,043 tokens over three weeks is enough to reject the ideas above with confidence. A small edge
  (around 1% a trade) would need months of data to confirm.

Until then the honest position is: paper trading is the default, live trading is gated, and any live funds should be
an amount you can lose entirely.

## Round 2: the graduation play

### The idea

A pump.fun token trades on a bonding curve until 793.1 million of its tokens are sold; then the curve completes
("graduates") and liquidity moves to a PumpSwap pool. The curve's price is a fixed formula of how much has been
sold, and it rises steeply at the end: a token bought when 90% of the curve is sold is worth about **1.65x** at the
final curve price. Two things decide whether buying there pays:

- **How many go on to graduate.** About half of the tokens that really reach 90% do.
- **What the rest cost.** A curve that stalls falls back fast; a stop and a time limit cap that loss.

And one thing that helps: right after graduation, the new pool's price is often above the curve's final price.

### Data

Every pump.fun launch in five back-to-back windows, dead tokens included (the pump.fun mint authority signs every
create, so listing its transactions gives an unbiased census). For each: Jupiter's record of whether and when it
graduated, and 1-minute USD candles converted to SOL. Only SOL-quoted curves are used (some curves are quoted in
other tokens and follow a different formula).

| Cohort | Launched (UTC) | Launches | Role |
|---|---|---|---|
| E | Dec 6 11:25 to Dec 7 11:24 | 39,539 | Fourth holdout, rules fixed in advance |
| D | Dec 7 11:25 to Dec 8 11:24 | 42,290 | Third holdout, rules fixed in advance |
| C | Dec 8 11:26 to Dec 9 11:24 | 48,785 | Second holdout, rules fixed in advance |
| B | Dec 9 11:10 to Dec 9 22:10 | 20,158 | First holdout, rules fixed in advance |
| A | Dec 9 22:05 to Dec 10 18:05 | 35,593 | Exploration: choose the entry level and exits |

### Costs

Jupiter routes curve buys and sells (label "Pump.fun"). A 0.1 SOL round trip quoted on curves at 88-97% loses
**2.65-2.69%** (pump.fun's fee is about 1.25% a side). Two cost models: **low** 2% a side and **high** 4% a side.
The app's paper mode charges about 3.3% a side (the quote, plus 1.5% extra slippage per fill and a transaction fee).

### Method

1. On cohort A only: tried entry levels (50-95%), exit delays after graduation, stops and time limits. Best: buy at
   90%, sell one minute after graduation, 25% stop, give up after 60 minutes ("S3").
2. Before opening B, wrote down four rules and a pass bar ([`PREREGISTERED_B.md`](../research/curve/PREREGISTERED_B.md)).
3. Before opening C, fixed S3 and a stricter two-step bar ([`PREREGISTERED_C.md`](../research/curve/PREREGISTERED_C.md)).
   **S3 failed it.**
4. Looking into why, found that the backtest was trading tokens the app never would (below), corrected for it, and
   before opening D fixed the corrected rule and a new bar ([`PREREGISTERED_D.md`](../research/curve/PREREGISTERED_D.md)).
   **It passed.**
5. Found that the simulator's stops were too kind (below). Before opening E, fixed the original tests, stricter ones
   with realistic stop fills that decide what the app does, and three refinements
   ([`PREREGISTERED_E.md`](../research/curve/PREREGISTERED_E.md)). **Everything failed the deciding test.**

The simulator buys at the open of the minute after the first close at or above 90% (never at a price already seen);
a token that graduates before that open is a miss, not a trade; the stop fills at the stop price, or at the open
when the price gapped through it; the exit is the open of the first minute at least one minute after graduation.

### Results as pre-registered (every SOL-quoted token)

| Cohort | Trades | Mean, low cost | Mean, high cost | p (low) | Won | Graduated |
|---|---|---|---|---|---|---|
| A (exploration) | 212 | +5.5% | +1.3% | 0.057 | 42% | 46% |
| B (holdout) | 175 | +8.6% | +4.3% | 0.015 | 42% | 43% |
| C (holdout) | 425 | +2.1% | -1.9% | 0.20 | 34% | 34% |
| D (holdout) | 360 | +0.3% | -3.6% | 0.45 | 35% | 36% |
| E (holdout) | 349 | +0.8% | -3.2% | 0.38 | 36% | 37% |

C failed its bar (it needed p < 0.05 at low cost and a positive mean at high cost), and so did B and C pooled at high
cost (-0.0%, p = 0.51).
D's and E's rows are reported for comparison; they were judged on the corrected rule below.

### What the backtest got wrong: crossings that weren't

The backtest reads curve progress off the price, assuming the standard curve. For about a third of its trades in B
and C (14% in A) that was badly wrong: Jupiter's own progress field put the curve at a few percent sold when the
price said 90%, and the 5 minutes before the "crossing" traded less volume than the net buying that move would need
(impossible on a standard curve). These are other curve designs. Only 17% of them graduated, and they lost money.

The app never trades them: it picks curves by Jupiter's progress field and skips any whose supply or market cap
doesn't fit the standard curve. So the backtest that matches the app keeps real crossings only: the volume is
consistent with the move (known before entry), and a token that didn't graduate ended where Jupiter says its curve is.

| Cohort | Trades | Mean, low cost | Mean, high cost | p (low) | p (high) | Graduated |
|---|---|---|---|---|---|---|
| A | 173 | +7.0% | +2.8% | 0.026 | 0.23 | 50% |
| B | 108 | +16.8% | +12.2% | 0.002 | 0.022 | 57% |
| C | 264 | +5.9% | +1.7% | 0.025 | 0.30 | 49% |
| D (holdout) | 228 | +6.2% | +2.0% | 0.019 | 0.24 | 52% |
| All four | 773 | +7.7% | +3.5% | <0.001 | 0.021 | 51% |
| E (holdout) | 221 | +5.0% | +0.9% | 0.054 | 0.38 | 53% |
| All five | 994 | +7.1% | +2.9% | <0.001 | 0.030 | 52% |

These numbers sell a stopped trade at exactly the stop price. The next sections show why that is too kind.

This correction was found after C had failed, so A, B and C can't confirm it. D can.

**Verdict on D: passed.** Both parts of the bar fixed before D was opened held. D alone made +6.2% a trade at low cost
(p = 0.019) and +2.0% at high cost; all four cohorts pooled made +3.5% a trade at high cost (p = 0.021). As committed
in advance, the graduation play then ran by default in paper mode. Cohort E reversed that (below).

### Robustness

How much to trust it:

- **D at high cost is not significant on its own** (p = 0.24). The pass rests on D at low cost and on the four
  cohorts pooled at high cost.
- **The correction carries the result.** On every token (the original rule), D made +0.3% / -3.6%. Which tokens count
  matters, and the second check is after the fact: it can only drop tokens that did not graduate. It dropped 50 that
  passed the volume check across the four cohorts (about -22% a trade). For two thirds of them the price put the curve
  more than 30 points fuller than Jupiter's own progress field, the mark of a different curve design that the app's
  live check skips. With the volume check alone (known before entry), D made +3.7% / -0.3% and the four cohorts +5.9% /
  +1.8% (p = 0.15 at high cost), which would not have passed. So the result depends on the app skipping those
  tokens as they happen, which is what its consistency check is for. Its paper record will show whether it does.
- **A minority pays for the rest.** 44% of trades win at high cost and the median trade loses 23%. Without the 5 best
  of 773 trades the pooled high-cost mean falls from +3.5% to +1.1%; without the 10 best, to 0.0%.
- **Late stops.** Filling every stop 3% or 5% worse: pooled +2.6% / +1.9% at high cost, D +1.1% / +0.4%.
- **A filter to test next.** Only buying when the 5 minutes up to the crossing traded $4k to $8k (found by searching
  A, B and C together) made +10.5% / +6.1% on D (88 trades, p = 0.053 at high cost). Promising, but it was found by
  searching and one confirmation at the edge of significance is thin, so the app doesn't use it yet. (On E it held
  up with the old stop fill, +6.3% at high cost, and lost money with realistic ones: below.)
- **The app's own paper plays** (a local run, real quotes at each check): 34 closed, -6.5% a play, -0.22 SOL. 16
  graduated (+29% on average), 14 hit the curve stop (-37% on average, median -33%, the worst -90%), 3 were sold on
  rug alerts (-61% on average), 1 timed out. Too few to judge on their own, but their stopped trades are what showed
  the backtest's stops were too kind.

### What the D pass missed: stops that fill late

The simulator sold a stopped trade at exactly the stop price whenever a 1-minute low touched it. A curve can fall
through a stop inside one minute: a dev selling the bag is one transaction. So in the backtest no losing trade lost
more than 40%. The app's paper plays, priced with real quotes at each check, lose about 37% on average when stopped,
and a stop can fill at -90%.

Scored again with two fills nearer the truth (`research/curve/fills.py`):
- **close:** if the stop minute ended below the stop, the sale is at that minute's close;
- **mid:** halfway between the stop price and that close, which puts losing trades near the app's own.

| Real by both, at the app's paper cost (3.3% a side) | stop price (as before) | mid | close |
|---|---|---|---|
| D, 228 trades | +3.5% | -1.3% | -6.1% |
| A to D, 773 trades | +5.0% (p = 0.002) | -0.6% | -6.2% |

With realistic stops, the graduation play's edge on cohorts A to D is gone. The D test was passed fairly, but on a
simulator that was too kind to losing trades.

### Cohort E: the play fails with realistic stop fills

Before cohort E was opened, its test was fixed in writing: the original rules and bars, plus an amendment that lets
realistic stop fills decide what the app does ([`PREREGISTERED_E.md`](../research/curve/PREREGISTERED_E.md)). A rule
passes if, at the app's paper cost, its mean trade is above zero with the mid fill (bootstrap p under 0.05, or under
0.025 for rules found by searching) and above zero with the close fill. Four rules, decided in the order R3, R4, R2,
R1, otherwise off:

- **R1:** the base play (buy on crossing 90%, 25% stop, sell a minute after graduation).
- **R2:** R1, only when the 6 minutes up to the crossing traded $4k to $8k.
- **R3:** buy on crossing 95% with that volume band, 15% stop, sell at graduation. Found by searching A to D.
- **R4:** R3's entry and exits without the band, only when the curve went from 50% to 95% within about a minute.
  Found by searching A to D.

| Cohort E, app cost | Trades | stop price | mid (decides) | close | Verdict |
|---|---|---|---|---|---|
| R1 | 221 | +2.4% | -4.0% (p = 0.86) | -10.4% | fail |
| R2 | 98 | +7.8% | -0.3% (p = 0.51) | -8.4% | fail |
| R3 | 60 | +2.6% | -3.1% (p = 0.77) | -8.9% | fail |
| R4 | 59 | +3.2% | -2.5% (p = 0.72) | -8.2% | fail |

**Verdict: no rule passes, so the graduation play is off by default.** It stays in the app as a setting.

The original, optimistic-fill bars were also run as written. Rule 1 stayed above zero at low cost (+5.0%, p = 0.054).
Rule 2, the volume band, passed both parts of its original bar: E alone +10.6% at low cost (p = 0.001) and +6.3% at high
cost; D and E pooled +6.2% at high cost (p = 0.007). That pass rests entirely on stops filling at the stop price. With
realistic fills R2 loses money on E. The amendment, written before E was opened, made those fills decide.

What the five cohorts say together, with the mid fill at the app's cost (in time order, oldest first):

| Rule | E (Dec 6) | D (Dec 7) | C (Dec 8) | B (Dec 9) | A (Dec 9-10) | All five |
|---|---|---|---|---|---|---|
| R1 | -4.0% | -1.3% | -3.4% | +9.1% | -1.5% | -1.4% (n = 994) |
| R2 | -0.3% | -0.7% | +2.8% | +22.1% | +7.9% | +4.5% (n = 446, p = 0.056) |
| R3 | -3.1% | +1.7% | +6.4% | +21.4% | +14.1% | +6.2% (n = 270) |
| R4 | -2.5% | +5.3% | +4.3% | +19.3% | +8.6% | +5.2% (n = 245) |

The refinements look good where they were found (A to D, and above all B) and fail on the one day they were not.
Pooled numbers that include the cohorts a rule was found on can't confirm it.

### What can still go wrong

- **Thin edge, fat tails.** Fewer than half the trades win and the median trade loses; the profit comes from tokens
  that graduate and keep rising. A run of stalls is normal and can last days.
- **Costs decide it.** The play earns about 4 points a trade less at 4% a side than at 2%. The app's paper mode sits
  between the two; real fills behind other buyers in a fast curve may not.
- **Stops fill late.** This is what sank it: see the two sections above.
- **Five days of one market.** All cohorts come from December 6-10, 2026. Pump.fun changes fees and mechanics, and
  other bots can crowd the same trade.

## Round 2: trend following on large tokens (failed)

Daily breakout and moving-average rules on 22 large Solana-ecosystem and major tokens (Binance public archive).
Chosen on 2020-2023 (best: 30-day breakout in, 15-day breakdown out, Sharpe 1.78 on SOL, BTC, ETH, RAY and HNT).
From 2024 on, across all 22 tokens: Sharpe 0.04, -10% in USD, and negative measured in SOL. Rejected.

## What changed in the app in round 2

1. **The graduation play** ([STRATEGY.md](STRATEGY.md#the-graduation-play)), a second strategy next to the main one
   with its own slots, size and daily cap. On by default in paper mode after cohort D; **off by default since cohort
   E**. The switch in the app wins over the default, and live buys wait for the play's own paper record.
2. **Only standard curves.** Tokens with more than 1 billion supply, or whose market cap doesn't fit Jupiter's
   progress field, are skipped and counted on the card. The backtest's losses on such tokens are why.
3. **Tested size.** A play is always `GRADUATION_POSITION_SOL`; the "caution" regime, which reads the main strategy's
   tokens, doesn't halve it. A SOL crash (risk-off) still stops new plays.
4. **Graduation from two sources.** Jupiter reports a graduation 2 to 14 seconds late; PumpPortal's migration event
   is used when it comes first.

## Where this leaves the bot

No strategy here has proven itself profitable. The main strategy has no proven edge and keeps learning in paper mode.
The graduation play passed one test fixed in advance and failed the next once stops were priced realistically; it is
off by default and can be switched on for paper testing, where its own record is kept apart from the main strategy's.
Live buying stays locked until a strategy's paper record passes the go-live checklist, and any live funds should be an
amount you can lose entirely.

Searching the same five days again would mostly find noise: every refinement found by searching has failed on the
next day it met. A new idea would need a new holdout, fixed in advance and scored with realistic stop fills.
