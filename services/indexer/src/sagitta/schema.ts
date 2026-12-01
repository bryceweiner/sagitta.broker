// The Sagitta tables (plan P2.2): markets and their folded state, tickets, positions at average cost, realized wins and
// losses, referrals, fees and burns, every reading a market applied, epochs, side-token balances and the Registry's
// log. Conventions are db.ts's: amounts are decimal TEXT, every row from a log carries its block_number, and a reorg
// deletes above the fork point. State that changes in place (a market's state, an epoch's conversion pool) is kept
// as a log of snapshots plus a current row, so a rollback restores the newest snapshot that survives.

export const SAGITTA_MIGRATIONS = [
  `
  -- One row per listing, from Registry.MarketRegistered and MarketFactory.MarketCreated (both in the listing's tx).
  CREATE TABLE market (
    address TEXT PRIMARY KEY,
    kind INTEGER,
    source TEXT,
    coin TEXT,
    feed_id TEXT,
    listing_key TEXT,
    up_token TEXT,
    down_token TEXT,
    up_on_rise INTEGER,
    feed_class INTEGER,
    fee INTEGER,
    designated INTEGER,
    symbol TEXT,
    up_name TEXT,
    up_symbol TEXT,
    down_name TEXT,
    down_symbol TEXT,
    version INTEGER,
    factory TEXT,
    lister TEXT,
    underlying TEXT,
    created_block INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    created_tx TEXT NOT NULL,
    -- read once in a refresh (implementation immutables and the coin's decimals); null until then
    dust TEXT,
    virtual_shares TEXT,
    virtual_assets TEXT,
    min_live_supply TEXT,
    coin_decimals INTEGER,
    meta_at INTEGER,
    meta_error TEXT
  );
  CREATE INDEX market_by_created ON market (created_block);

  -- Every snapshot of a market's state() as the fold computes it, one per log that changed it.
  CREATE TABLE market_state_log (
    market TEXT NOT NULL,
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    status INTEGER NOT NULL,
    up_pot TEXT NOT NULL,
    down_pot TEXT NOT NULL,
    up_supply TEXT NOT NULL,
    down_supply TEXT NOT NULL,
    up_escrow_shares TEXT NOT NULL,
    down_escrow_shares TEXT NOT NULL,
    escrow TEXT NOT NULL,
    total_owed TEXT NOT NULL,
    accrued_burn TEXT NOT NULL,
    head INTEGER NOT NULL,
    tail INTEGER NOT NULL,
    last_tick_wad TEXT NOT NULL,
    last_time INTEGER NOT NULL,
    last_obs INTEGER NOT NULL,
    cursor TEXT,
    retire_time INTEGER NOT NULL,
    up_epoch INTEGER NOT NULL,
    down_epoch INTEGER NOT NULL,
    readings INTEGER NOT NULL,
    PRIMARY KEY (market, block_number, log_index)
  ) WITHOUT ROWID;

  -- The newest snapshot per market, plus NAV (navE36, from the pots and supplies) and liveness once the params are read.
  CREATE TABLE market_state (
    market TEXT PRIMARY KEY,
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    status INTEGER NOT NULL,
    up_pot TEXT NOT NULL,
    down_pot TEXT NOT NULL,
    up_supply TEXT NOT NULL,
    down_supply TEXT NOT NULL,
    up_escrow_shares TEXT NOT NULL,
    down_escrow_shares TEXT NOT NULL,
    escrow TEXT NOT NULL,
    total_owed TEXT NOT NULL,
    accrued_burn TEXT NOT NULL,
    head INTEGER NOT NULL,
    tail INTEGER NOT NULL,
    last_tick_wad TEXT NOT NULL,
    last_time INTEGER NOT NULL,
    last_obs INTEGER NOT NULL,
    cursor TEXT,
    retire_time INTEGER NOT NULL,
    up_epoch INTEGER NOT NULL,
    down_epoch INTEGER NOT NULL,
    readings INTEGER NOT NULL,
    up_nav_e36 TEXT,
    down_nav_e36 TEXT,
    up_live INTEGER,
    down_live INTEGER
  );

  -- One row per ticket: its commit, then how it ended (filled, refunded, lost, quarantined; a quarantined redeem may be
  -- reclaimed later). A rollback below the settlement puts it back to pending.
  CREATE TABLE ticket (
    market TEXT NOT NULL,
    id INTEGER NOT NULL,
    kind INTEGER NOT NULL,
    side INTEGER NOT NULL,
    owner TEXT NOT NULL,
    recipient TEXT NOT NULL,
    refund_to TEXT NOT NULL,
    referrer TEXT,
    amount TEXT NOT NULL,
    value TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    commit_time INTEGER NOT NULL,
    anchor INTEGER NOT NULL,
    commit_block INTEGER NOT NULL,
    commit_log INTEGER NOT NULL,
    commit_tx TEXT NOT NULL,
    commit_ts INTEGER NOT NULL,
    status TEXT NOT NULL,
    settled_block INTEGER,
    settled_log INTEGER,
    settled_tx TEXT,
    settled_ts INTEGER,
    shares TEXT,
    gross TEXT,
    fee TEXT,
    net TEXT,
    nav_e36 TEXT,
    reading_time INTEGER,
    fill_epoch INTEGER,
    forced INTEGER,
    beneficiary TEXT,
    refund_reason INTEGER,
    refunded_to TEXT,
    refund_amount TEXT,
    error_selector TEXT,
    reclaimed_block INTEGER,
    reclaimed_tx TEXT,
    reclaimed_to TEXT,
    reclaimed_shares TEXT,
    PRIMARY KEY (market, id)
  ) WITHOUT ROWID;
  CREATE INDEX ticket_by_status ON ticket (status, market);
  CREATE INDEX ticket_by_owner ON ticket (owner);
  CREATE INDEX ticket_by_recipient ON ticket (recipient);
  CREATE INDEX ticket_by_settled ON ticket (settled_block);

  -- The position fold's input, staged by the handlers in chain order per source and folded in global order once every
  -- source of the market has reached a block (afterChunk). kind: mint, redeem, transfer (account -> other), convert
  -- (account, epoch -> to_epoch).
  CREATE TABLE pos_event (
    market TEXT NOT NULL,
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    tx_hash TEXT NOT NULL,
    kind TEXT NOT NULL,
    side INTEGER NOT NULL,
    epoch INTEGER NOT NULL,
    account TEXT NOT NULL,
    other TEXT,
    to_epoch INTEGER,
    shares TEXT NOT NULL,
    to_shares TEXT,
    eth TEXT,
    PRIMARY KEY (market, block_number, log_index, seq)
  ) WITHOUT ROWID;
  CREATE INDEX pos_event_by_block ON pos_event (block_number);
  CREATE INDEX pos_event_by_kind_ts ON pos_event (kind, ts);

  -- How far each market's positions are folded.
  CREATE TABLE pos_fold (market TEXT PRIMARY KEY, block INTEGER NOT NULL);

  -- Average-cost positions per market, side and epoch (packages/sdk pnl.ts Position; amounts decimal TEXT).
  CREATE TABLE position (
    market TEXT NOT NULL,
    side INTEGER NOT NULL,
    epoch INTEGER NOT NULL,
    account TEXT NOT NULL,
    shares TEXT NOT NULL,
    unbased TEXT NOT NULL,
    cost TEXT NOT NULL,
    paid_in TEXT NOT NULL,
    paid_out TEXT NOT NULL,
    realized TEXT NOT NULL,
    opened INTEGER NOT NULL,
    first INTEGER NOT NULL,
    last INTEGER NOT NULL,
    n INTEGER NOT NULL,
    PRIMARY KEY (market, side, epoch, account)
  ) WITHOUT ROWID;
  CREATE INDEX position_by_account ON position (account);

  -- Every exit that paid more (a win) or less (a loss) than its shares cost.
  CREATE TABLE realized (
    market TEXT NOT NULL,
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    tx_hash TEXT NOT NULL,
    side INTEGER NOT NULL,
    epoch INTEGER NOT NULL,
    account TEXT NOT NULL,
    kind TEXT NOT NULL,
    shares TEXT NOT NULL,
    cost TEXT NOT NULL,
    out TEXT NOT NULL,
    gain TEXT NOT NULL,
    sign INTEGER NOT NULL,
    ret REAL NOT NULL,
    hold_s INTEGER NOT NULL,
    PRIMARY KEY (market, block_number, log_index, seq)
  ) WITHOUT ROWID;
  CREATE INDEX realized_by_ts ON realized (ts);
  CREATE VIEW win AS SELECT * FROM realized WHERE sign > 0;
  CREATE VIEW loss AS SELECT * FROM realized WHERE sign < 0;

  -- ReferrerBound: a recipient's referrer on one market (each market keeps its own binding).
  CREATE TABLE referral (
    market TEXT NOT NULL,
    recipient TEXT NOT NULL,
    referrer TEXT NOT NULL,
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    tx_hash TEXT NOT NULL,
    PRIMARY KEY (market, recipient)
  ) WITHOUT ROWID;
  CREATE INDEX referral_by_referrer ON referral (referrer);

  -- A referred mint that paid its referrer (FeesAccrued with a referrer, joined with the ticket's commit).
  CREATE TABLE referral_hit (
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    tx_hash TEXT NOT NULL,
    market TEXT NOT NULL,
    ticket INTEGER NOT NULL,
    referrer TEXT NOT NULL,
    funder TEXT NOT NULL,
    deposit TEXT NOT NULL,
    fee TEXT NOT NULL,
    PRIMARY KEY (block_number, log_index)
  ) WITHOUT ROWID;
  CREATE INDEX referral_hit_by_referrer ON referral_hit (referrer, ts);

  -- Every settled ticket's fee split (IMarket.FeeSplit).
  CREATE TABLE fee (
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    market TEXT NOT NULL,
    ticket INTEGER NOT NULL,
    kind INTEGER NOT NULL,
    side INTEGER NOT NULL,
    referrer TEXT,
    fee TEXT NOT NULL,
    to_own_pot TEXT NOT NULL,
    to_other_pot TEXT NOT NULL,
    burn TEXT NOT NULL,
    bounty_share TEXT NOT NULL,
    executor_bounty TEXT NOT NULL,
    referrer_amount TEXT NOT NULL,
    mech_to_burn TEXT NOT NULL,
    PRIMARY KEY (block_number, log_index)
  ) WITHOUT ROWID;
  CREATE INDEX fee_by_market ON fee (market, ts);

  -- ETH on its way to the burn: a market's collectFees, the vault's deposits, and its buyAndBurn.
  CREATE TABLE burn (
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    tx_hash TEXT NOT NULL,
    kind TEXT NOT NULL,
    contract TEXT NOT NULL,
    account TEXT,
    eth TEXT NOT NULL,
    burned TEXT,
    PRIMARY KEY (block_number, log_index)
  ) WITHOUT ROWID;

  -- Every reading a market took: its seed, each applied reading (Rebalanced) and each Feed round skipped. For a Feed
  -- market these are its Chainlink rounds as the market consumed them (the plan's feed_round).
  CREATE TABLE reading (
    market TEXT NOT NULL,
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    kind TEXT NOT NULL,
    time INTEGER,
    obs INTEGER,
    round_id TEXT,
    tick_wad TEXT,
    du_wad TEXT,
    up_wins INTEGER,
    paid TEXT,
    up_pot TEXT,
    down_pot TEXT,
    skip_reason INTEGER,
    PRIMARY KEY (market, block_number, log_index)
  ) WITHOUT ROWID;

  -- Every side token of every epoch (epoch 0 from the listing, later ones from EpochRolled).
  CREATE TABLE side_token (
    token TEXT PRIMARY KEY,
    market TEXT NOT NULL,
    side INTEGER NOT NULL,
    epoch INTEGER NOT NULL,
    created_block INTEGER NOT NULL
  );
  CREATE INDEX side_token_by_market ON side_token (market, side, epoch);

  -- Each epoch's conversion pool (EpochInfo rest and claim; the current epoch's are 0, 0), as snapshots and the newest.
  CREATE TABLE epoch_log (
    market TEXT NOT NULL,
    side INTEGER NOT NULL,
    epoch INTEGER NOT NULL,
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    rest TEXT NOT NULL,
    claim TEXT NOT NULL,
    PRIMARY KEY (market, side, epoch, block_number, log_index)
  ) WITHOUT ROWID;
  CREATE TABLE epoch (
    market TEXT NOT NULL,
    side INTEGER NOT NULL,
    epoch INTEGER NOT NULL,
    token TEXT NOT NULL,
    rest TEXT NOT NULL,
    claim TEXT NOT NULL,
    PRIMARY KEY (market, side, epoch)
  ) WITHOUT ROWID;

  -- Side-token transfers and the balances they leave (custody and the zero address included).
  CREATE TABLE token_transfer (
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    token TEXT NOT NULL,
    sender TEXT NOT NULL,
    receiver TEXT NOT NULL,
    amount TEXT NOT NULL,
    PRIMARY KEY (block_number, log_index)
  ) WITHOUT ROWID;
  CREATE TABLE balance (
    token TEXT NOT NULL,
    account TEXT NOT NULL,
    amount TEXT NOT NULL,
    PRIMARY KEY (token, account)
  ) WITHOUT ROWID;

  -- The Registry's own events (versions, sunsets, pauses, feeds, blocked coins, pins), decoded as JSON.
  CREATE TABLE registry_log (
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    tx_hash TEXT NOT NULL,
    event TEXT NOT NULL,
    args TEXT NOT NULL,
    PRIMARY KEY (block_number, log_index)
  ) WITHOUT ROWID;
  `,
  `
  -- What the store was indexed for (chain_id, registry, burn_vault, start_block): SagittaPlugin.attach refuses, or
  -- wipes, a store indexed for another chain or deployment.
  CREATE TABLE sagitta_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
  -- The reads that keep the newest rows and the per-wallet board reads (reads.ts).
  CREATE INDEX realized_by_block ON realized (block_number, log_index, seq);
  CREATE INDEX realized_by_account ON realized (account, ts);
  CREATE INDEX referral_hit_by_ts ON referral_hit (ts);
  CREATE INDEX pos_event_by_ts ON pos_event (ts);
  `,
  `
  -- A market whose metadata read fails is retried with a back-off (meta_retry_at), after the others: one failing
  -- market never holds the rest of the refresh queue.
  ALTER TABLE market ADD COLUMN meta_tries INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE market ADD COLUMN meta_retry_at INTEGER;
  `,
  `
  -- C3: V4 markets (core.md §4.6), quote markets, the proof fee, the drop forfeit and the burn's modules.
  -- A listing's quote (WETH, native ETH = 0, or an allowlisted quote) and a V4 market's proof fee (config(), read in a
  -- refresh); the fold's lastLossAt (V4: state().lastLossAt; cursor holds the loss run's start).
  ALTER TABLE market ADD COLUMN quote TEXT;
  ALTER TABLE market ADD COLUMN proof_fee TEXT;
  ALTER TABLE market_state_log ADD COLUMN last_loss_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE market_state ADD COLUMN last_loss_at INTEGER NOT NULL DEFAULT 0;
  -- A ticket's proof fee (CommitInfo.fee) and, when its own target was Lost, its forfeit (Forfeited).
  ALTER TABLE ticket ADD COLUMN proof_fee TEXT;
  ALTER TABLE ticket ADD COLUMN forfeit_eth TEXT;
  ALTER TABLE ticket ADD COLUMN forfeit_shares TEXT;
  -- A store indexed before this step holds only pre-V4 rows: fill in what the handlers write for those (a listing
  -- without a quote is 0x0, a commit without a fee is 0), so it reads as a fresh index of the same chain does.
  UPDATE market SET quote = '0x0000000000000000000000000000000000000000' WHERE kind IS NOT NULL AND kind <> 1;
  UPDATE ticket SET proof_fee = '0';

  -- Every V4 pool oracle: V4StateRoots.PoolOracleDeployed's key, or the oracle's key() read in a refresh.
  CREATE TABLE v4_pool (
    oracle TEXT PRIMARY KEY,
    pool_id TEXT NOT NULL,
    currency0 TEXT NOT NULL,
    currency1 TEXT NOT NULL,
    fee INTEGER NOT NULL,
    tick_spacing INTEGER NOT NULL,
    hooks TEXT NOT NULL,
    block_number INTEGER NOT NULL
  );
  -- Every proven reading (V4PoolOracle.ReadingPosted): a pool's slot0 at the end of second tau, and who posted it.
  CREATE TABLE v4_reading (
    oracle TEXT NOT NULL,
    tau INTEGER NOT NULL,
    tick INTEGER NOT NULL,
    sqrt_price_x96 TEXT NOT NULL,
    poster TEXT NOT NULL,
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    tx_hash TEXT NOT NULL,
    PRIMARY KEY (oracle, tau)
  ) WITHOUT ROWID;
  CREATE INDEX v4_reading_by_block ON v4_reading (block_number);
  -- Every proven root (V4StateRoots.RootPosted): the PoolManager's storage root at the end of second tau.
  CREATE TABLE v4_root (
    tau INTEGER PRIMARY KEY,
    l2_block INTEGER NOT NULL,
    block_hash TEXT NOT NULL,
    storage_root TEXT NOT NULL,
    poster TEXT NOT NULL,
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    tx_hash TEXT NOT NULL
  );
  CREATE INDEX v4_root_by_block ON v4_root (block_number);
  -- The targets a V4 market waits on: each ticket's commitTime + 1 (Committed), the retire barrier's retireTime + 1
  -- (Retired) and each re-latch's time + 1 (Relatched). Posted once v4_reading holds (oracle, tau).
  CREATE TABLE proof_due (
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    market TEXT NOT NULL,
    oracle TEXT NOT NULL,
    tau INTEGER NOT NULL,
    kind TEXT NOT NULL,
    ticket INTEGER,
    value TEXT NOT NULL,
    PRIMARY KEY (block_number, log_index)
  ) WITHOUT ROWID;
  CREATE INDEX proof_due_by_tau ON proof_due (tau, oracle);
  -- What each applied reading paid its poster (Market.ProofFeesPaid): the tickets' fees, plus the retire barrier's fee
  -- from burn (from_burn); credited 0 when the poster was a rejected account and it all went to burn.
  CREATE TABLE prover_earnings (
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    tx_hash TEXT NOT NULL,
    market TEXT NOT NULL,
    tau INTEGER NOT NULL,
    poster TEXT NOT NULL,
    tickets INTEGER NOT NULL,
    amount TEXT NOT NULL,
    from_burn TEXT NOT NULL,
    credited INTEGER NOT NULL,
    PRIMARY KEY (block_number, log_index)
  ) WITHOUT ROWID;
  CREATE INDEX prover_earnings_by_poster ON prover_earnings (poster, ts);
  -- Every forfeit (Market.Forfeited): a ticket settled because its own target was Lost. mode: lost (Refunded
  -- ReadingLost) or forced_lost (Refunded Unmatured, at a due loss-run freeze); null until its Refunded is folded.
  CREATE TABLE forfeit (
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    tx_hash TEXT NOT NULL,
    market TEXT NOT NULL,
    ticket INTEGER NOT NULL,
    kind INTEGER NOT NULL,
    side INTEGER NOT NULL,
    owner TEXT NOT NULL,
    refund_to TEXT NOT NULL,
    eth_to_burn TEXT NOT NULL,
    shares_forfeited TEXT NOT NULL,
    proof_fee TEXT NOT NULL,
    mode TEXT,
    PRIMARY KEY (block_number, log_index)
  ) WITHOUT ROWID;
  CREATE INDEX forfeit_by_market ON forfeit (market, ticket);
  -- The BurnVault's timelocked settings (TokenSet, PriceSourceSet, BurnerSet, MaxSpendSet), decoded as JSON.
  CREATE TABLE vault_log (
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    tx_hash TEXT NOT NULL,
    contract TEXT NOT NULL,
    event TEXT NOT NULL,
    args TEXT NOT NULL,
    PRIMARY KEY (block_number, log_index)
  ) WITHOUT ROWID;
  `,
  `
  -- The BurnVault's grid fees (owner, 2026-11-08): each GridFeeCredited (kind 'credit': the grid second tau, its poster as
  -- account, the fee) and each Claimed (kind 'claim': the account, the address it sent to as recipient, the amount).
  -- owed(account) is its credits less its claims; totalOwed, all of them.
  CREATE TABLE grid_fee (
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    tx_hash TEXT NOT NULL,
    kind TEXT NOT NULL,
    tau INTEGER,
    account TEXT NOT NULL,
    recipient TEXT,
    amount TEXT NOT NULL,
    PRIMARY KEY (block_number, log_index)
  ) WITHOUT ROWID;
  CREATE INDEX grid_fee_by_account ON grid_fee (account, ts);
  `,
  `
  -- Elysium's readings ledger (docs/decisions.md, "Elysium line"): every relayed feed the SignerSet deployed
  -- (SignerSet.FeedDeployed: the Solana account it relays as its 32-byte source, its decimals and description) and
  -- every round posted to one (RelayedFeed.Posted), in round order per feed. GET /api/readings serves them.
  CREATE TABLE relayed_feed (
    feed TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    decimals INTEGER NOT NULL,
    description TEXT NOT NULL,
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    tx_hash TEXT NOT NULL
  );
  CREATE INDEX relayed_feed_by_source ON relayed_feed (source);
  CREATE INDEX relayed_feed_by_block ON relayed_feed (block_number);
  -- One row per round: its number on the feed, the answer at the feed's decimals, its observation time, its ref (a
  -- Jupiter blockId, or a copied Chainlink round's id), its flags (CLOSURE 1, STEP 2) and its poster, as signed; ts is
  -- the block time it landed at. signers: the price signers whose signatures the post carried, recovered from the
  -- posting transaction over the round's EIP-712 digest by a refresh (a JSON array); null until then, and for good once
  -- signers_tries reaches the cap (a post made through another contract, or a transaction no upstream serves).
  CREATE TABLE relayed_round (
    feed TEXT NOT NULL,
    round INTEGER NOT NULL,
    answer TEXT NOT NULL,
    observed_at INTEGER NOT NULL,
    ref TEXT NOT NULL,
    flags INTEGER NOT NULL,
    poster TEXT NOT NULL,
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    tx_hash TEXT NOT NULL,
    signers TEXT,
    signers_tries INTEGER NOT NULL DEFAULT 0,
    signers_retry_at INTEGER,
    PRIMARY KEY (feed, round)
  ) WITHOUT ROWID;
  CREATE INDEX relayed_round_by_block ON relayed_round (block_number);
  CREATE INDEX relayed_round_by_observed ON relayed_round (feed, observed_at);
  `,
  `
  -- Memecoins (docs/decisions.md, "Elysium memecoins"): every pool feed the Registry listed (Registry.PoolFeedListed):
  -- its feed id, its RelayedFeed, the origin word (keccak256 of the origin's CAIP-2 id) and the pool word (a PumpSwap
  -- pool account's 32 bytes, or a Robinhood Chain v4 PoolId). One feed per pool, ever, so one row per feed.
  CREATE TABLE pool_feed (
    feed TEXT PRIMARY KEY,
    feed_id TEXT NOT NULL,
    origin TEXT NOT NULL,
    pool TEXT NOT NULL,
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    tx_hash TEXT NOT NULL
  );
  CREATE INDEX pool_feed_by_block ON pool_feed (block_number);
  `,
] as const;

/** Every table of the Sagitta plugin's (and its events plugin's) that holds indexed data: what a store reset wipes. */
export const SAGITTA_DATA_TABLES = [
  "market",
  "market_state_log",
  "market_state",
  "ticket",
  "pos_event",
  "pos_fold",
  "position",
  "realized",
  "referral",
  "referral_hit",
  "fee",
  "burn",
  "reading",
  "side_token",
  "epoch_log",
  "epoch",
  "token_transfer",
  "balance",
  "registry_log",
  "trade_event",
  "v4_pool",
  "v4_reading",
  "v4_root",
  "proof_due",
  "prover_earnings",
  "forfeit",
  "vault_log",
  "grid_fee",
  "relayed_feed",
  "relayed_round",
  "pool_feed",
] as const;
