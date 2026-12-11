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
