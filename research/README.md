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
