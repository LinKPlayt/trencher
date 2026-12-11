# Pre-registration: cohort E (written before cohort E was downloaded)

## Why a fourth holdout

The graduation play (S3 on real crossings) passed the cohort D bar in `PREREGISTERED_D.md`: D alone +6.2% a trade
at low cost (p = 0.019) and +2.0% at high cost; A + B + C + D pooled +3.5% at high cost (p = 0.021). The app now
runs it by default in paper mode.

One refinement looked better: only buy when the volume traded in the minutes up to the crossing is $4k to $8k. It
was found by searching A, B and C together, so those cohorts can't confirm it. On D, which it was not found on, it
made +10.5% a trade at low cost (p = 0.003) and +6.1% at high cost (p = 0.053, 88 trades): promising, but one
confirmation at the edge of significance. Cohort E tests it again, and repeats the test of the base rule.

## Cohort E

Every pump.fun launch in the 24 hours before cohort D (about Dec 6 11:24 to Dec 7 11:24 UTC), listed from the
pump.fun mint authority's signatures, charts for every token (`ALL=1`). Downloaded with the same `cohort.py`;
SOL-quoted curves only (`pools.py`); SOL/USD from `solprice.py`, as before.

## The rules (fixed now)

**Rule 1, base (a repeat of the cohort D test):** S3 on "real by both", exactly as `PREREGISTERED_D.md` and
`realcross.py` define it: buy at the open of the minute after the first 1-minute close at or above 90%; a token that
graduates before that open is a miss; sell at the open of the first minute at least one minute after graduation;
stop 25% below entry (at the stop price, or the open if it gapped through); otherwise sell at the close once 60
minutes have passed. Real by both = the volume check (known before entry) and the Jupiter check (data check).

**Rule 2, the volume band:** Rule 1, and only when `vol5` is between $4,000 and $8,000, where `vol5` is the USD
volume of the crossing candle and the 5 candles before it, as coded in `candidates.py` and `robust.py`
(`tk['v'][max(0, i - 5):i + 1].sum()`). Known before entry.

Costs: low = 2% a side, high = 4% a side (`lc.COSTS`). Bootstrap p-values from `lc.boot`, as before.

## Pass bars

**Rule 2 is adopted in the app** (the play buys only when Jupiter's 5-minute volume at the crossing is in the band,
by default, with a setting to change or clear the band) only if both hold:

1. **Cohort E alone:** mean trade > 0 at HIGH cost, and mean trade > 0 at LOW cost with p < 0.05.
2. **D + E pooled** (the cohorts the band was not found on): mean trade > 0 at HIGH cost with p < 0.05.

Otherwise the band is not used, and is reported as a filter that did not hold up.

**Rule 1 on its own:** if its mean on E is below zero at LOW cost, the play goes back to off by default (it would
have failed to repeat at the cheaper cost model). Anything above zero keeps it as it is; the result is reported
either way, with A + B + C + D + E pooled.

## Reported but not part of the decision

- Pre-registered S3 on every token (comparable with A to D).
- Rule 1 and Rule 2 with the volume check alone (no after-the-fact Jupiter check).
- Stops filled 3% and 5% below the stop price.
- How much each result leans on its best trades.

## How the app measures the band

The backtest's `vol5` sums six 1-minute candles of Jupiter's chart volume. The app reads Jupiter's rolling 5-minute
buy plus sell volume for the token at the scan that sees the crossing. They measure the same thing over slightly
different windows; the paper record will show whether the band behaves the same way live.

## Amendment (written before cohort E was opened)

Added while the cohort E download was still running, before any of it was looked at. The rules and bars above
stay, are run as written (`realcross.py`, `robust.py`) and are reported. This amendment adds a stricter test that
decides what the app does.

**Why.** S3 sells a stopped trade at exactly the stop price whenever a 1-minute low touches it. Curves can fall
through a stop inside one minute (a dev dump is one transaction). In S3, no losing trade loses more than 40%. The
app's paper plays lose 37% on average when they lose, and some sold at −90%. With fills that match the app, S3's
edge goes away:

| Cohorts A to D, real by both | stop fill (S3) | mid fill | close fill |
| --- | --- | --- | --- |
| R1 (S3), n = 773, app cost (3.3% a side) | +5.0% (p = 0.002) | −0.6% | −6.2% |
| R1 on D alone, n = 228, app cost | +3.5% | −1.3% | −6.1% |

Fill models, coded in `fills.py` (committed with this amendment):
- **stop:** S3 as before.
- **close:** the stop minute's close if it ended below the stop.
- **mid:** halfway between those two, which puts losers near the app's paper losers.

**A new candidate, R3.** It was found by searching cohorts A to D (about 200 variants of entry level, stop, exit
delay, time limit and the volume band), so it is in-sample there and only E can test it:
- buy at the open of the minute after the first 1-minute close at or above **95%**, on real-by-both tokens, when
  `vol5` at that crossing is $4k to $8k;
- stop **15%** below entry;
- sell at the open of the first minute starting at or after graduation;
- 60-minute limit.

On A to D it made:
- mid fill, app cost: +8.9% a trade (n = 210);
- close fill, app cost: +3.5%.

It weakens cohort by cohort: A +14.1%, B +21.4%, C +6.4%, D +1.7% (mid fill, app cost). With about 50 trades
expected on E, it needs a mean near +8% to pass. A fail is the likely outcome and will be reported as one.

**The bar** (applied to E alone by `fills.py`): a rule passes if, at app cost:
- with the mid fill, its mean trade is above zero with bootstrap p < 0.05;
- with the close fill, its mean trade is above zero.

**What the app does,** in this order:
1. R3 passes: the graduation play switches to R3's settings and stays on by default in paper mode.
2. Otherwise, R2 (the band at 90%) passes: the play adopts the band and stays on by default in paper mode.
3. Otherwise, R1 passes: the play stays as it is.
4. Otherwise: the play goes **off by default**. It stays available as a setting, and the docs say why.

This replaces the "Rule 1 on its own" consequence above, which judged S3 with the optimistic fill. It can only make
keeping the play on harder, never easier. A rule that fails is not re-tuned on E.

Run: `python3 fills.py E=<cohort E folder>`.

## Second amendment (also before cohort E was opened)

While the download was still running, one more exploration on cohorts A to D (`speed.py`-style: single features known
at the crossing, scored with the mid fill) found a second candidate:

**R4:**
- R3's entry level and exits (cross 95%, stop 15%, sell at graduation, 60-minute limit), without the volume band;
- only when the curve went from 50% to 95% within about a minute: the crossing candle starts at most 1 minute after
  the first candle that closed at or above 50%.

On A to D (n = 186):
- mid fill, app cost: +7.7% a trade, positive in every cohort (A +8.6%, B +19.3%, C +4.3%, D +5.3%);
- close fill, app cost: +2.2%;
- 66% graduated.

It came from about 45 feature cells, and a few cells positive in all four cohorts is what chance alone would give.
Like R3, only E can test it.

**Bar for the new rules.** R3 and R4 now share the 0.05: each needs **p < 0.025** with the mid fill at app cost, plus
a positive mean with the close fill. This tightens R3's bar above, and it can only make a pass harder. R1 and R2
keep their bar.

**Order of decision:**
1. R3
2. R4
3. R2
4. R1
5. Otherwise off by default.

The first rule that passes sets the play.

**Measuring R4 in the app.** It needs the token's recent 1-minute chart (one extra free Jupiter request per signal) to
see when the curve passed 50%.

Run: `python3 fills.py E=<cohort E folder>` (R4 and the new p bars are in `fills.py`, committed with this text).

## Result (added after cohort E was scored)

Cohort E: every pump.fun launch from Dec 6 11:25 to Dec 7 11:24 UTC, 39,539 launches, 680 graduations.

**The deciding test** (`python3 fills.py E=<cohort E>`), at app cost:

| Rule | Trades | mid fill | close fill | Verdict |
| --- | --- | --- | --- | --- |
| R3 | 60 | −3.1% (p = 0.770) | −8.9% | fail |
| R4 | 59 | −2.5% (p = 0.718) | −8.2% | fail |
| R2 | 98 | −0.3% (p = 0.514) | −8.4% | fail |
| R1 | 221 | −4.0% (p = 0.861) | −10.4% | fail |

No rule passes: **the play goes off by default**, still available as a setting.

**The original rules, as written** (`realcross.py`, `robust.py`; stops at the stop price):
- Rule 1, real by both: +5.0% at low cost (p = 0.054), +0.9% at high cost. Pre-registered S3 on every token: +0.8%
  and −3.2%.
- Rule 2, the volume band: E alone +10.6% at low cost (p = 0.001) and +6.3% at high cost; D + E pooled +6.2% at high
  cost (p = 0.007). This passes the original bar. With realistic stop fills it loses money (above), and the amendment
  made those fills decide.
- A to E pooled, Rule 1 real by both: +7.1% at low cost, +2.9% at high cost (p = 0.030), n = 994.
