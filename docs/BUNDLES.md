# Bundle, sniper and funding-cluster detection

**Question:** how much of this token is controlled by wallets working together, and how much of that could still be dumped on us?

RugCheck already reports insider networks (the `insiders` filter). Trencher adds its own independent analysis, built from data it collects itself.

## 1. Early-trade tracking (live, no API calls)

The `chain` source already receives every pump.fun transaction log. For each launch, `EarlyTradeTracker` opens a window at the **creation slot**. It decodes every `TradeEvent` for that mint up to `EARLY_WINDOW_SLOTS` slots later (default 2, about 1 s). Only mints with an open window are decoded, so the CPU cost stays low.

Each launch's summary records:

| signal | meaning |
|---|---|
| **creation-block buys** (slot offset 0) | Only wallets in the creator's Jito bundle, or extremely fast snipers, can buy in the same block as creation. |
| **multi-wallet transactions** | One transaction in which 2+ wallets bought. Only coordinated wallets do this. |
| **sniper buys** (offset 1–2) | Fast buyers right after creation. |
| `complete` | False if the WebSocket reconnected during the window, meaning trades may be missing. |

The summary is attached to the watchlist entry and saved to SQLite, so it's still available hours later when the token graduates.

### Generic sniper bots

Some bots snipe *every* launch. They aren't the dev's wallets. `SniperRegistry` counts how many **different creators'** launches each wallet bought early in the last 24 h. At `GENERIC_SNIPER_CREATORS` (default 5) or more, the wallet counts as a generic bot and is left out of the bundle metrics. Exception: a wallet seen in a multi-wallet transaction always counts.

## 2. Funding graph (at screening time, RPC)

For tokens that pass stages 1–2, `WalletIntel` resolves who funded each wallet in the analysis set: dev wallets, the top 10 real holders, then early non-bot buyers, capped at 20.

- `getSignaturesForAddress(limit 100)`: fewer than 100 transactions means we can see the wallet's whole history.
- `getTransaction` on its **first** transaction: the largest System transfer (or createAccount) into the wallet is its funder.
- Results are cached in SQLite (`wallets` table). A funder never changes, and bundlers reuse wallets across launches, so the cache keeps getting more valuable.

**Clusters:**

- Wallets that share a funder form a cluster if every one of them is **fresh** (fewer than `FRESH_WALLET_TXS` transactions) **or an early buyer of this token**.
- A shared funder alone isn't enough: exchange hot wallets fund thousands of unrelated users.
- A cluster is **dev-linked** if its funder is a dev wallet, shares a funder with the dev, or is a wallet that funded the dev.

## 3. What insiders still hold

A bundle that has already sold can't dump on us again. The hard filters therefore look at **current** holdings, taken from RugCheck's top holders:

- `insiderHoldingPct`: the dev, plus bundle and sniper wallets (generic bots excluded).
- `maxClusterPct` and `devLinkedPct`: the current holdings of the clusters above.

## Filters (stage 2b, between RugCheck and Jupiter)

| id | type | check | default |
|---|---|---|---|
| `funding_data` | hard, **transient** | At least half the wallet lookups succeeded (fails closed on RPC trouble; retried later). | ≥ 50% |
| `insider_holdings` | hard | Dev + bundle + sniper wallets still hold too much. | ≤ 15% |
| `funding_cluster` | hard, permanent | One fresh or early cluster holds too much, **or** dev-linked wallets hold too much. | ≤ 10% / ≤ 5% |
| `bundle_launch` | soft | Creation-block bundle was over 10% of supply, or there were multi-wallet buy transactions. | ≤ 10% |
| `fresh_holders` | soft / hard | More than half of the top 10 holders are fresh wallets is a warning; more than `MAX_FRESH_TOP10` (80%) vetoes the trade. | ≤ 50% |

The analysis is skipped (filters show `n/a`) when `BUNDLE_ANALYSIS=false`. Early-trade signals are `n/a` for tokens whose launch the chain source didn't see (e.g. DexScreener-only listings). The funding graph still runs for those.

## What we measured (public RPC, first ~25 min)

- 373 launches tracked. **9% had non-dev wallets buy ≥10% of supply in the creation block**, and 6% had multi-wallet buy transactions. The worst single case: 14 wallets bought 38.6% in 3 shared transactions.
- That same token's bundle had **already sold** within 2 minutes (insiders held 0.27%). This is why the hard filter looks at current holdings, not launch size.
- Bundle wallets often have 100+ transactions (reused). Two of them shared a funder at about 0.23 SOL each. This is why a cluster can be "early buyers" and not just fresh wallets.

## Costs and limits

- Uncached analysis: about 20–40 RPC calls per token, roughly 5–10 s at the default `RPC_MAX_RPS=4`. It only runs for tokens that already passed every earlier stage. A private RPC lets you raise the rate.
- The public RPC rate-limits `getSignaturesForAddress` heavily. A 429 response slows every lookup down, and incomplete data gives the transient `funding_data` result, never a permanent rejection.
- Funding is resolved one hop deep. Bundlers who route funds through several intermediate wallets, or through an exchange, aren't linked. Deeper graph traversal is a later improvement.
- The generic-bot registry needs time running to learn which wallets are bots. In the first hour, a few bot wallets may be counted as snipers (this can only make the bot more cautious).
