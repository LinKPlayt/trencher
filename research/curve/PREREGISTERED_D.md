# Pre-registration: cohort D (written before cohort D was opened)

## Why a third holdout

S3 (buy at 90%, sell a minute after graduation) failed the cohort C bar in `PREREGISTERED_C.md`: +2.1% a trade
at low cost (p = 0.20), -1.9% at high cost. Looking into why, a third of the backtest's trades in B and C (14% in A)
turned out not to be real crossings. The backtest infers curve progress from the price, assuming the standard
curve; for these tokens Jupiter's own progress field says the curve was a few percent sold when the price said 90%.
Volume confirms it: the 5 minutes before the "crossing" traded less than the net buying that price move would need.
The app never trades such tokens: it picks curves by Jupiter's progress field and skips curves whose market cap
doesn't fit the standard curve.

On real crossings only, S3 made money in all three cohorts at both cost models (A +7.0% / +2.8%, B +16.8% /
+12.2%, C +5.9% / +1.7%, low / high cost). That correction was found after seeing C, so it proves nothing yet.
Cohort D tests it on launches no analysis has touched.

## Cohort D

Every pump.fun launch from about 82.8 to 58.8 hours before the download started (the 24 hours before cohort C),
listed from the pump.fun mint authority's signatures, charts for every token (`ALL=1`). Downloaded with the same
`cohort.py`; SOL-quoted curves only (`pools.py`), as before.

## The rule (fixed now)

S3 as simulated by `variants.sim` with no lookahead: buy at the open of the minute after the first 1-minute close at
or above 90% (price-implied progress); a token that graduates before that open is a miss; sell at the open of the
first minute at least one minute after graduation; stop 25% below the entry price (filled at the stop price, or at the
open if it gapped through); otherwise sell at the close once 60 minutes have passed.

Population, both checks as coded in `realcross.py` ("real by both"):

1. **Volume:** the volume in the 5 candles up to and including the crossing candle is at least 0.9x the net buying
   that the price move over the same candles implies on the standard curve (known before entry).
2. **Jupiter:** the token graduated, or its price-implied progress at its last candle is within 10 points of
   Jupiter's `bondingCurve` at download time (a data check, not a trading signal).

Costs: low = 2% a side, high = 4% a side (`lc.COSTS`).

## Pass bar

Both must hold:

1. **Cohort D alone:** mean trade > 0 at LOW cost with bootstrap p < 0.05, and mean trade > 0 at HIGH cost.
2. **All four cohorts pooled (A + B + C + D):** mean trade > 0 at HIGH cost with bootstrap p < 0.05. (Before D:
   +4.1%, p = 0.034, n = 545.)

If it passes, the app's graduation play is switched on by default in paper mode (live mode keeps its paper-proof
gate). If it fails, the play stays off and is documented as an experiment that did not prove itself.

## Reported but not part of the decision

- Pre-registered S3 on every token (comparable with A, B, C).
- Stops filled 3% and 5% below the stop price.
- Entry only when 5-minute volume at the crossing is $4k-$8k (found by searching A, B and C together).
