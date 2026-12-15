/** Schema migrations, shared by every runtime. Never edit a released migration: add a new one. */
export const SCHEMA_VERSION = 12;

export const MIGRATIONS: Record<number, string> = {
  1: `
    CREATE TABLE watchlist (
      mint          TEXT PRIMARY KEY,
      state         TEXT NOT NULL,
      next_check_at REAL,
      origin_at     INTEGER NOT NULL,
      data          TEXT NOT NULL,
      updated_at    INTEGER NOT NULL
    );
    CREATE INDEX watchlist_due ON watchlist(state, next_check_at);

    -- Every launch we know of, per creator: observed live, or learned from RugCheck creatorTokens.
    CREATE TABLE creator_launches (
      creator     TEXT NOT NULL,
      mint        TEXT NOT NULL,
      launched_at INTEGER NOT NULL,
      source      TEXT NOT NULL,
      PRIMARY KEY (creator, mint)
    );
    CREATE INDEX creator_launches_time ON creator_launches(launched_at);

    -- Confirmed rugs (RugCheck live rug feed, or reports flagged rugged).
    CREATE TABLE rugs (
      mint                 TEXT PRIMARY KEY,
      creator              TEXT,
      rugged_at            INTEGER NOT NULL,
      platform             TEXT,
      time_to_rug_min      REAL,
      liquidity_pulled_usd REAL,
      many_rugged          INTEGER NOT NULL DEFAULT 0,
      source               TEXT NOT NULL
    );
    CREATE INDEX rugs_creator ON rugs(creator);
  `,
  2: `
    -- Who funded each wallet (first SOL inflow), cached: a wallet's funder never changes.
    CREATE TABLE wallets (
      address         TEXT PRIMARY KEY,
      funder          TEXT,
      funded_at       INTEGER,
      funded_lamports INTEGER,
      tx_count        INTEGER NOT NULL,
      first_seen_at   INTEGER,
      checked_at      INTEGER NOT NULL
    );
    CREATE INDEX wallets_funder ON wallets(funder);

    -- Early (first-blocks) buyers per launch: used to spot generic sniper bots across creators.
    CREATE TABLE early_buys (
      wallet  TEXT NOT NULL,
      mint    TEXT NOT NULL,
      creator TEXT,
      at      INTEGER NOT NULL,
      PRIMARY KEY (wallet, mint)
    );
    CREATE INDEX early_buys_at ON early_buys(at);
  `,

  3: `
    -- Small key/value state: controls (pause/kill), paper cash balance, counters.
    CREATE TABLE kv (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- Positions (open and closed). Token amounts are raw base units stored as TEXT (exceed 2^53).
    CREATE TABLE positions (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      mode           TEXT NOT NULL,
      mint           TEXT NOT NULL,
      symbol         TEXT NOT NULL,
      status         TEXT NOT NULL,
      opened_at      INTEGER NOT NULL,
      closed_at      INTEGER,
      cost_sol       REAL NOT NULL,
      tokens_bought  TEXT NOT NULL,
      tokens_held    TEXT NOT NULL,
      realized_sol   REAL NOT NULL DEFAULT 0,
      last_value_sol REAL NOT NULL,
      peak_multiple  REAL NOT NULL DEFAULT 1,
      last_multiple  REAL NOT NULL DEFAULT 1,
      exit_reason    TEXT,
      pnl_sol        REAL,
      strategy       TEXT,
      conviction     REAL,
      data           TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX positions_open ON positions(mode, status);
    CREATE INDEX positions_closed ON positions(mode, closed_at);

    -- Every executed fill (the trade journal).
    CREATE TABLE fills (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      position_id INTEGER NOT NULL,
      mode        TEXT NOT NULL,
      mint        TEXT NOT NULL,
      side        TEXT NOT NULL,
      at          INTEGER NOT NULL,
      sol         REAL NOT NULL,
      tokens      TEXT NOT NULL,
      reason      TEXT,
      route       TEXT,
      signature   TEXT
    );
    CREATE INDEX fills_position ON fills(position_id);
    CREATE INDEX fills_at ON fills(at);

    -- Every full screening (stage 2+): verdict + compact features. Training/eval data.
    CREATE TABLE screenings (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      mint          TEXT NOT NULL,
      at            INTEGER NOT NULL,
      symbol        TEXT,
      origin        TEXT,
      stopped_at    TEXT,
      safe          INTEGER NOT NULL,
      score         REAL,
      hard_fails    TEXT NOT NULL,
      soft_fails    TEXT NOT NULL,
      price_usd     REAL,
      liquidity_usd REAL,
      mcap_usd      REAL,
      features      TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX screenings_mint ON screenings(mint, at);
    CREATE INDEX screenings_at ON screenings(at);

    -- What happened to each screened token afterwards (shadow tracking), traded or not.
    CREATE TABLE outcomes (
      mint        TEXT PRIMARY KEY,
      symbol      TEXT,
      first_at    INTEGER NOT NULL,
      verdict     TEXT NOT NULL,
      stage       TEXT,
      reasons     TEXT NOT NULL,
      price0      REAL NOT NULL,
      liq0        REAL,
      p15         REAL,
      p60         REAL,
      p240        REAL,
      max_mult    REAL NOT NULL DEFAULT 1,
      min_mult    REAL NOT NULL DEFAULT 1,
      last_price  REAL,
      last_liq    REAL,
      rugged      INTEGER NOT NULL DEFAULT 0,
      next_at     INTEGER NOT NULL,
      done        INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX outcomes_due ON outcomes(done, next_at);

    -- Strategy (incl. AI) decisions, so different strategies can be compared on the same candidates.
    CREATE TABLE decisions (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      at          INTEGER NOT NULL,
      mint        TEXT NOT NULL,
      symbol      TEXT,
      strategy    TEXT NOT NULL,
      action      TEXT NOT NULL,
      conviction  REAL,
      size_sol    REAL,
      rationale   TEXT,
      data        TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX decisions_at ON decisions(at);
  `,
  4: `
    -- Equity curve: one snapshot every few minutes per mode.
    CREATE TABLE equity (
      mode         TEXT NOT NULL,
      at           INTEGER NOT NULL,
      equity_sol   REAL NOT NULL,
      cash_sol     REAL NOT NULL,
      exposure_sol REAL NOT NULL,
      sol_usd      REAL,
      PRIMARY KEY (mode, at)
    );

    -- Price path of each position (value multiple vs entry), for the app's sparklines.
    CREATE TABLE marks (
      position_id INTEGER NOT NULL,
      at          INTEGER NOT NULL,
      mult        REAL NOT NULL,
      value_sol   REAL NOT NULL,
      PRIMARY KEY (position_id, at)
    );

    -- Web Push subscriptions (iPhone home-screen app, desktop browsers).
    CREATE TABLE push_subs (
      endpoint   TEXT PRIMARY KEY,
      p256dh     TEXT NOT NULL,
      auth       TEXT NOT NULL,
      label      TEXT,
      created_at INTEGER NOT NULL,
      last_ok_at INTEGER,
      failures   INTEGER NOT NULL DEFAULT 0
    );
  `,
  5: `
    -- Why a token was rejected, in words (the app's Activity -> Scanned view).
    ALTER TABLE screenings ADD COLUMN reason TEXT;
  `,
  6: `
    -- Never queried (the watchlist is scheduled in memory) but updated on every watchlist write.
    DROP INDEX IF EXISTS watchlist_due;
  `,
  7: `
    -- The market-regime check reads the last 6 hours of outcomes every minute: without this index that was a
    -- full table scan, so rows read grew with the table (Workers Free allows 5M a day).
    CREATE INDEX IF NOT EXISTS outcomes_first ON outcomes(first_at);
  `,
  8: `
    -- Samples in a row where DexScreener returned no pair for the token. One miss is usually the API, not a rug.
    ALTER TABLE outcomes ADD COLUMN misses INTEGER NOT NULL DEFAULT 0;
  `,
  9: `
    -- Price path since screening, as JSON [[minutes, price/price0], ...]: the exit-rule backtester replays it.
    -- Written in the same UPDATE as every sample, so it costs no extra rows.
    ALTER TABLE outcomes ADD COLUMN path TEXT;
  `,
  10: `
    -- The token sheet reads a token's decisions by mint: without this it scanned 30 days of decisions every time.
    CREATE INDEX IF NOT EXISTS decisions_mint ON decisions(mint, at);
  `,
  11: `
    -- "Never re-buy a loser" is checked against the trade history by mint before every screening.
    CREATE INDEX IF NOT EXISTS positions_mint ON positions(mint, closed_at);
  `,
  12: `
    -- Paper balance changes made from the app (top-ups, withdrawals, account resets). Profit counts from them.
    CREATE TABLE capital (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      mode        TEXT NOT NULL,
      at          INTEGER NOT NULL,
      kind        TEXT NOT NULL,
      cash_before REAL NOT NULL,
      cash_after  REAL NOT NULL,
      basis_after REAL NOT NULL,
      note        TEXT
    );
  `,
};
