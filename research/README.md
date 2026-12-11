# Strategy research scripts

Offline research tools behind [docs/RESEARCH.md](../docs/RESEARCH.md). They are **not part of the app**: the bot
never runs them and never talks to the services they use. They download public market data, rebuild every pump.fun
graduation over a window of days (dead tokens included), and backtest entry and exit rules on it with pessimistic
fills and costs.

Requirements: Python 3.11+ with `requests`, `numpy` and `scikit-learn`; Node 22 for `recorder.mjs`. All data sources
are free and need no key. Everything downloaded goes into this folder and is git-ignored.

## Pipeline

| Step | Command | What it does |
|---|---|---|
| 1 | `python3 collect.py 7 99999 grads` | Lists the pump.fun migration account's transactions over the last 7 days (public Solana RPC), keeps real migrations, and writes `grads.json` (mint, pool, time, SOL in the pool). Resumable. |
| 2 | `python3 candles.py` | 5-minute USD candles for every real graduation (pool started with at least 20 SOL) from Jupiter's public chart API, into `jup/`. |
| 2b | `python3 candles1m.py` | 1-minute candles for the first 16.5 hours, into `jup1m/` (for early-entry questions). |
| 3 | `python3 search.py` | Stage 1: 476 entry rules x 6 exit styles on the oldest 60% of tokens (train). Saves `stage1.pkl`. |
| 4 | `python3 stage2.py` | Stage 2: tunes exits for the best stage-1 rules on train, then scores them once on the newest 40% (test). |
| 5 | `python3 ml2.py` / `RICH=1 python3 ml2.py` | Walk-forward learned filter: retrained every day on earlier days only, tested on the next day. The deployable test. |
| - | `search_turn.py`, `ml.py`, `early.py`, `bigcaps.py` | Side studies: turnover rules, a single-split model, 1-minute early entries, large caps only. |
| - | `node recorder.mjs` | Records PumpPortal's free new-token and migration stream to `live/stream.jsonl` (bonding-curve study). |

`bt.py` is the shared backtester: features at each candle close use only data up to that close; a buy fills at the
next candle's open (or the last close if nobody traded); a candle that touches both the stop and the target counts
as the stop; a stop that gaps through fills near the open; and wick highs count only partly. Three cost models
(`low` ~3%, `mid` ~3.7%, `high` ~6.5% per round trip) cover slippage, fees and how far stops overshoot.

## Round 2: bonding-curve study (`curve/`) and trend following

The graduation play in the app (`GRADUATION_PLAY`) comes from these scripts. Each cohort is every pump.fun launch
in a time window, dead ones included, in its own folder (`COHORT=...`). The rules were fixed before each holdout
cohort was opened: see `curve/PREREGISTERED_B.md` to `curve/PREREGISTERED_E.md`. The play passed D and failed E once
stops were filled realistically (`fills.py`), so the app leaves it off by default.

| Step | Command | What it does |
|---|---|---|
| 1 | `COHORT=data/A python3 solprice.py 3` | SOL/USD 1-minute closes (Jupiter), to convert token candles to SOL. |
| 2 | `COHORT=data/A python3 cohort.py 22 2` | Every pump.fun create from 22 h to 2 h ago (the pump.fun mint authority signs every create; public RPC), each token's graduation time from Jupiter, and 1-minute candles. `ALL=1` charts every launch (needed for windows older than a day); `SIG_RPC=https://api.mainnet-beta.solana.com` lists signatures older than ~35 h. Resumable. |
| 3 | `COHORT=data/A python3 pools.py` | Each curve's quote asset: only SOL-quoted curves follow the SOL curve formula. |
| 4 | `COHORT=data/A python3 lcsim.py` / `lcfeat.py` | Exploration on the selection cohort: entry level, exit delay, stop, time limit; token age and speed. |
| 5 | `COHORT=data/B python3 eval_holdout.py` | Scores the pre-registered rules once on a holdout cohort. |
| 5b | `python3 eval_pooled.py data/C1 data/C2` | The same scoring on several folders pooled (a cohort downloaded in parts, or several cohorts). |
| 6 | `python3 realcross.py A=data/A B=data/B` | S3 on real crossings only: drops tokens whose price-implied progress is wrong (other curve designs), by volume before entry and by Jupiter's progress field. The cohort D test (passed with stops filled at the stop price: see `docs/RESEARCH.md`). |
| 6b | `python3 robust.py D=data/D ALL=data/A,data/B,data/C,data/D` | Reported with the cohort D test: the volume check alone, late stops, the $4k-$8k volume band, reliance on the best trades, and what the Jupiter check drops. |
| 7 | `python3 fills.py E=data/E ALL=data/A,...,data/E` | The cohort E decision: rules R1 to R4 with three stop fills (`stop` at the stop price, `close` at the stop minute's close, `mid` halfway, which matches the app's paper losers). Prints the pre-registered verdict for a group named `E`. |
| - | `python3 explore_features.py ALL=...` | The search on A to D that found R3 and R4 (in-sample there). |
| - | `python3 variants.py data/B data/C` | Robustness: no lookahead in the time limit, a live-like faster entry, stops filled 3% and 5% worse. |
| - | `python3 supply.py data/B` | S3 with and without curves that have more than 1 billion supply (fetches `totalSupply` from Jupiter). |
| - | `python3 features.py A=... B=...`, `candidates.py`, `churn.py` | Exploration across cohorts: which facts at the crossing sort returns the same way in every cohort, and why. |
| - | `python3 gradlag.py` | How soon after a graduation Jupiter reports it (the app's exit timing depends on it). |
| - | `python3 bn_fetch.py`, `python3 trend.py` | Trend following on Solana-ecosystem and major tokens (Binance public archive), chosen on 2020-2023, tested from 2024 on. |

`lc.py` holds the curve math and the simulator: a buy fills at the open of the minute after the first 1-minute close
at or above the entry level (never at a price already seen); a token that graduates before that open is a miss, not a
trade; the stop fills at the stop price or the open if the price gapped through; the exit after graduation is the
open of the first minute at least the exit delay after it. Costs: `low` 2% a side (pump.fun's 1.25% fee plus
slippage; a 0.1 SOL round trip quoted by Jupiter on curves at 88-97% loses 2.65-2.69%) and `high` 4% a side.
