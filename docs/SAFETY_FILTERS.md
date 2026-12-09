# Safety filters

These filters cover the rug-pull checks most widely recommended by the Solana community. RugCheck, GMGN, Birdeye, SolSniffer and DexScreener's audit panel all check some combination of them. Each filter is a pure function in `src/safety/filters.ts`, and each threshold can be changed in `.env`.

**Principle: fail closed.** If a hard filter can't verify something (missing data, API error), the token is rejected.

- **Hard** filter: vetoes the trade.
- **Soft** filter: costs 15 points of the 0–100 safety score, which the strategy uses for ranking.

## Stage 1: Market (DexScreener, cheap)

| id | type | check | default |
|---|---|---|---|
| `min_liquidity` | hard | Pool liquidity in USD. Thin pools can be drained or manipulated. | ≥ $10k |
| `token_age` | hard | Skips the first 90 minutes, when most rugs happen (see [STRATEGY.md](STRATEGY.md#why-these-rules)), and anything stale. | 90 min – 72 h |

## Stage 1b: Launch context (real-time discovery, free)

| id | type | check | default |
|---|---|---|---|
| `rug_feed` | hard | The token appeared in RugCheck's live rug feed. | |
| `creator_rugs` | hard | Creator has confirmed rugs, or RugCheck flags them as a repeat rugger. Passes if the creator is unknown. | 0 rugs |
| `serial_creator` | hard | Creator launched too many tokens in 24 h (live sightings + RugCheck `creatorTokens`). Passes if the creator is unknown. | ≤ 2 |
| `graduation_speed` | soft | Bonding curve filled suspiciously fast (bundled or botted). | ≥ 10 min |
| `dev_buy` | soft | Large creator buy at launch, meaning a big bag ready to dump. | ≤ 3 SOL |

See [DISCOVERY.md](DISCOVERY.md) for how launch data is collected.

## Stage 2: Contract and holders (RugCheck report)

| id | type | check | default |
|---|---|---|---|
| `not_rugged` | hard | RugCheck has flagged the token as rugged. | |
| `mint_authority` | hard | Mint authority revoked. Otherwise the dev can print unlimited supply. | revoked |
| `freeze_authority` | hard | Freeze authority revoked. Otherwise the dev can freeze your tokens (honeypot). | revoked |
| `token_extensions` | hard | Token-2022 traps: permanent delegate, transfer hook, pausable, non-transferable, transfer fee. | none |
| `rugcheck_danger` | hard | No risks at RugCheck's `danger` level. | 0 |
| `rugcheck_score` | hard | RugCheck `score_normalised` (lower is safer). | ≤ 40 |
| `lp_locked` | hard | Share of LP burned or locked, weighted by liquidity. Bonding curves count as locked. | ≥ 90% |
| `top10_holders` | hard | Supply held by the top 10 wallets, **excluding pools, AMMs and lockers**. | ≤ 30% |
| `single_holder` | hard | Largest single non-pool wallet. | ≤ 10% |
| `insiders` | hard | Supply held by insider or bundled wallet networks that RugCheck detected. | ≤ 10% |
| `min_holders` | hard | Total holder count. | ≥ 150 |
| `metadata_immutable` | soft | Mutable metadata lets the name or image be swapped (used in rebrand scams). | |
| `creator_balance` | soft | Creator still holds a large share. | ≤ 10% |
| `organic_activity` | soft | At least 50 tx/h and at least 15% of them sells. Many buys with no sells is the classic honeypot pattern. | |
| `socials` | soft | Has a website or social links. | |
| `second_opinion` | hard | Independent check from GoPlus (free API, fetched in parallel with RugCheck). Vetoes on any red flag: balance-mutable or closable authority, mintable, freezable, frozen-by-default accounts, a transfer fee above 0% (current or scheduled) or a hook, **traps that can be switched on later** (upgradable fee, hook or default account state), or an authority or creator address GoPlus flags as malicious. If GoPlus is down or hasn't indexed the token yet, it doesn't veto (RugCheck and the on-chain pre-buy check still apply). `GOPLUS_CHECK=false` turns it off. | 0 flags |

## Stage 2b: Bundles, snipers and funding clusters (own analysis: chain + RPC)

| id | type | check | default |
|---|---|---|---|
| `funding_data` | hard (transient) | Enough wallet-funding lookups succeeded to judge. | ≥ 50% |
| `insider_holdings` | hard | Dev + creation-block bundle + sniper wallets still hold too much. | ≤ 15% |
| `funding_cluster` | hard | Fresh or early wallets sharing one funder hold too much, or dev-funded wallets do. | ≤ 10% / ≤ 5% |
| `bundle_launch` | soft | Large creation-block bundle, or multi-wallet buy transactions at launch. | ≤ 10% |
| `fresh_holders` | soft / hard | Most top-10 holders are brand-new wallets: a warning over 50%, a veto over `MAX_FRESH_TOP10` (80%), the signature of a sybil distribution waiting to dump. | ≤ 50% |

See [BUNDLES.md](BUNDLES.md).

## Stage 3: Tradability (Jupiter round-trip simulation)

Gets a Jupiter quote for **SOL → token** at our position size, then a quote for **token → SOL** for the amount we'd receive.

| id | type | check | default |
|---|---|---|---|
| `sellable` | hard | A sell route exists. If there is no route, it's a honeypot. | |
| `roundtrip_loss` | hard | Total loss across the round trip: fees, impact and hidden tax. | ≤ 10% |
| `price_impact` | hard | Worst-side price impact at our size. | ≤ 5% |

**Limits:** these are quotes, not simulated transactions. They don't run transfer hooks or freeze checks; Stage 2 and the on-chain check below cover those.

## Stage 4: On-chain pre-buy check (immediately before the swap)

Right before a buy, the mint account is read directly from the chain (`getAccountInfo`, jsonParsed). This catches anything that changed after RugCheck indexed the token. The buy is refused if any of these is true:
- a mint or freeze authority is still set
- a permanent delegate is set
- an active transfer hook is set
- the token is non-transferable or pausable
- new accounts start frozen by default
- there is a transfer fee

If the RPC call fails, the buy is also refused (fail closed). Setting: `ONCHAIN_PREBUY_CHECK=true`.

## After entry

Held positions are watched every tick:
- **Liquidity drop:** the bot exits when pool liquidity falls `LIQUIDITY_DROP_EXIT_PCT` below its level at entry.
- **Rug feed:** the bot exits immediately when RugCheck's rug feed flags a held token.

See [STRATEGY.md](STRATEGY.md#exits).

## Measuring the filters

Every screened token is followed for 4 hours, whether it was traded or not. The report shows, for each hard filter, how many of the tokens it rejected later rugged and how many went 2x anyway. Use this to tune thresholds with data instead of guesswork. See [STRATEGY.md](STRATEGY.md#measurement-the-journal).

## Possible additions

- A second, independent risk source (e.g. GoPlus, SolSniffer or Birdeye security), cross-checked against RugCheck.
- Full transaction simulation of a buy *and* a sell (`simulateTransaction`).
- A multi-hop funding graph.
