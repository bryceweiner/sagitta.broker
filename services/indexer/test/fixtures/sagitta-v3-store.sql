-- A store created by the indexer at main 1ac7973 (sagitta schema version 3, before the v4 step): the sagitta story
-- (test/sagitta-story.ts) indexed to block 1019 with SagittaPlugin and WatchPlugin([]). Written once by a script that
-- ran that commit's own code; sagitta-migrate.test.ts loads it, migrates it and indexes on. Do not edit by hand.
CREATE TABLE schema_version (component TEXT PRIMARY KEY, version INTEGER NOT NULL);
CREATE TABLE cursor (
    source TEXT PRIMARY KEY,
    block INTEGER NOT NULL,
    start_block INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
CREATE TABLE block (
    number INTEGER PRIMARY KEY,
    hash TEXT NOT NULL,
    timestamp INTEGER
  );
CREATE TABLE child_source (
    id TEXT PRIMARY KEY,
    template TEXT NOT NULL,
    address TEXT NOT NULL,
    start_block INTEGER NOT NULL,
    created_block INTEGER NOT NULL,
    args TEXT
  );
CREATE TABLE reorg_log (
    at INTEGER NOT NULL,
    fork_point INTEGER NOT NULL,
    max_cursor INTEGER NOT NULL,
    upstream TEXT NOT NULL
  );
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
  , meta_tries INTEGER NOT NULL DEFAULT 0, meta_retry_at INTEGER);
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
CREATE TABLE pos_fold (market TEXT PRIMARY KEY, block INTEGER NOT NULL);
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
CREATE TABLE side_token (
    token TEXT PRIMARY KEY,
    market TEXT NOT NULL,
    side INTEGER NOT NULL,
    epoch INTEGER NOT NULL,
    created_block INTEGER NOT NULL
  );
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
CREATE TABLE registry_log (
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    tx_hash TEXT NOT NULL,
    event TEXT NOT NULL,
    args TEXT NOT NULL,
    PRIMARY KEY (block_number, log_index)
  ) WITHOUT ROWID;
CREATE TABLE sagitta_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE trade_event (
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    tx_hash TEXT NOT NULL,
    block_hash TEXT NOT NULL,
    ts INTEGER NOT NULL,
    source TEXT NOT NULL,
    contract TEXT NOT NULL,
    event TEXT NOT NULL,
    kind TEXT NOT NULL,
    market TEXT NOT NULL,
    actor TEXT,
    side INTEGER,
    tokens TEXT,
    eth TEXT,
    ticket TEXT,
    data TEXT,
    PRIMARY KEY (block_number, log_index, seq)
  ) WITHOUT ROWID;
CREATE TABLE watch_log (
    source TEXT NOT NULL,
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    address TEXT NOT NULL,
    topics TEXT NOT NULL,
    data TEXT NOT NULL,
    block_hash TEXT NOT NULL,
    tx_hash TEXT NOT NULL,
    tx_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    PRIMARY KEY (source, block_number, log_index)
  ) WITHOUT ROWID;
INSERT INTO "schema_version" ("component", "version") VALUES ('core', 1);
INSERT INTO "schema_version" ("component", "version") VALUES ('sagitta', 3);
INSERT INTO "schema_version" ("component", "version") VALUES ('sagitta-events', 1);
INSERT INTO "schema_version" ("component", "version") VALUES ('watch', 1);
INSERT INTO "cursor" ("source", "block", "start_block", "updated_at") VALUES ('sagitta:registry:0x00000000000000000000000000000000000e6157', 1019, 1001, 1794000000000);
INSERT INTO "cursor" ("source", "block", "start_block", "updated_at") VALUES ('sagitta:burn-vault:0x00000000000000000000000000000000000b0bb1', 1019, 1001, 1794000000000);
INSERT INTO "cursor" ("source", "block", "start_block", "updated_at") VALUES ('sagitta-factory:0x000000000000000000000000000000000000fac7', 1019, 1001, 1794000000000);
INSERT INTO "cursor" ("source", "block", "start_block", "updated_at") VALUES ('sagitta-market:0x5a9177a00000000000000000000000000000c0de', 1019, 1003, 1794000000000);
INSERT INTO "cursor" ("source", "block", "start_block", "updated_at") VALUES ('sagitta-token:0x5a9177a0000000000000000000000000000000a1', 1019, 1003, 1794000000000);
INSERT INTO "cursor" ("source", "block", "start_block", "updated_at") VALUES ('sagitta-token:0x5a9177a0000000000000000000000000000000d1', 1019, 1003, 1794000000000);
INSERT INTO "block" ("number", "hash", "timestamp") VALUES (1001, '0x20ac75caf5b1ef927a630f14b968f0804d024da08df931d9cd698cdaad113e0b', 1793000001);
INSERT INTO "block" ("number", "hash", "timestamp") VALUES (1002, '0xa64afcaa4474df2aba514072a548d7a41cd111b9d07c8c94ca5fdb61b057da31', 1793000002);
INSERT INTO "block" ("number", "hash", "timestamp") VALUES (1003, '0x56de940d0efb6e9cb4918d0aa1734492e71848fa43bc5b7d644d94ad5522b518', 1793000003);
INSERT INTO "block" ("number", "hash", "timestamp") VALUES (1005, '0xf99fa597ed0009de167929eec67a49b799abb3f5f59aba7e44faee3d9989a79a', 1793000005);
INSERT INTO "block" ("number", "hash", "timestamp") VALUES (1008, '0xdbd5cae2e61385b6a09b87b7929fdbe4346ae30684a7291f71b3cd9aba2eaf0c', 1793000008);
INSERT INTO "block" ("number", "hash", "timestamp") VALUES (1010, '0x9229de44987f3af40520e1bbc99776ecffb0241181a0225fec1f8804f94d74dd', 1793000010);
INSERT INTO "block" ("number", "hash", "timestamp") VALUES (1012, '0xd2ce33117d6da1f8e14a1274c4578feb83c7127b84413a97a19a2f7e0314fd19', 1793000012);
INSERT INTO "block" ("number", "hash", "timestamp") VALUES (1015, '0x718cd6308279498bc837c6ccefdbda05b6ed62122e6bd5cf8b62392301a39f84', 1793000015);
INSERT INTO "block" ("number", "hash", "timestamp") VALUES (1016, '0xe14b3a32cab7e1043f8a06218bc1a4b8dc9db56aa9156cc15f9bc1a0a2159345', 1793000016);
INSERT INTO "block" ("number", "hash", "timestamp") VALUES (1018, '0xe5c0bda4283344ecfb94e8dac44cfc1abdcacfe789fc20990f8b576e87222ba4', 1793000018);
INSERT INTO "block" ("number", "hash", "timestamp") VALUES (1019, '0x809bc1b7ad26879344eae74308dd6d32c90029eb40d484c325f77ee618c79830', 1793000019);
INSERT INTO "child_source" ("id", "template", "address", "start_block", "created_block", "args") VALUES ('sagitta-factory:0x000000000000000000000000000000000000fac7', 'sagitta-factory', '0x000000000000000000000000000000000000fac7', 1001, 1001, '{"version":1}');
INSERT INTO "child_source" ("id", "template", "address", "start_block", "created_block", "args") VALUES ('sagitta-market:0x5a9177a00000000000000000000000000000c0de', 'sagitta-market', '0x5a9177a00000000000000000000000000000c0de', 1003, 1003, NULL);
INSERT INTO "child_source" ("id", "template", "address", "start_block", "created_block", "args") VALUES ('sagitta-token:0x5a9177a0000000000000000000000000000000a1', 'sagitta-token', '0x5a9177a0000000000000000000000000000000a1', 1003, 1003, '{"market":"0x5a9177a00000000000000000000000000000c0de","side":0,"epoch":0}');
INSERT INTO "child_source" ("id", "template", "address", "start_block", "created_block", "args") VALUES ('sagitta-token:0x5a9177a0000000000000000000000000000000d1', 'sagitta-token', '0x5a9177a0000000000000000000000000000000d1', 1003, 1003, '{"market":"0x5a9177a00000000000000000000000000000c0de","side":1,"epoch":0}');
INSERT INTO "market" ("address", "kind", "source", "coin", "feed_id", "listing_key", "up_token", "down_token", "up_on_rise", "feed_class", "fee", "designated", "symbol", "up_name", "up_symbol", "down_name", "down_symbol", "version", "factory", "lister", "underlying", "created_block", "created_at", "created_tx", "dust", "virtual_shares", "virtual_assets", "min_live_supply", "coin_decimals", "meta_at", "meta_error", "meta_tries", "meta_retry_at") VALUES ('0x5a9177a00000000000000000000000000000c0de', 0, '0x00000000000000000000000000000000000000b1', '0x39dbed3a2bd333467115de45665cc57f813c4571', NULL, '0x00000000000000000000000039dbed3a2bd333467115de45665cc57f813c4571', '0x5a9177a0000000000000000000000000000000a1', '0x5a9177a0000000000000000000000000000000d1', 1, 0, 10000, 1, 'PONS', 'PONS 100x UP', 'PONSUP', 'PONS 100x DOWN', 'PONSDN', 1, '0x000000000000000000000000000000000000fac7', '0x00000000000000000000000000000000000a11ce', NULL, 1003, 1793000003, '0xe2800e13064258d819437daa6516598d12950d50f6d4aa4c2c3e2e1036f828c7', '1000000000', '1000000000', '1000000000', '1000000000000', 18, 1794000000000, NULL, 0, NULL);
INSERT INTO "market_state_log" ("market", "block_number", "log_index", "ts", "status", "up_pot", "down_pot", "up_supply", "down_supply", "up_escrow_shares", "down_escrow_shares", "escrow", "total_owed", "accrued_burn", "head", "tail", "last_tick_wad", "last_time", "last_obs", "cursor", "retire_time", "up_epoch", "down_epoch", "readings") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1003, 2, 1793000003, 0, '1000000000', '1000000000', '0', '0', '0', '0', '0', '0', '0', 0, 0, '100000000000000000000', 1793000001, 1793000002, NULL, 0, 0, 0, 0);
INSERT INTO "market_state_log" ("market", "block_number", "log_index", "ts", "status", "up_pot", "down_pot", "up_supply", "down_supply", "up_escrow_shares", "down_escrow_shares", "escrow", "total_owed", "accrued_burn", "head", "tail", "last_tick_wad", "last_time", "last_obs", "cursor", "retire_time", "up_epoch", "down_epoch", "readings") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1005, 1, 1793000005, 0, '1000000000', '1000000000', '0', '0', '0', '0', '100000000000000000', '0', '0', 0, 1, '100000000000000000000', 1793000001, 1793000002, NULL, 0, 0, 0, 0);
INSERT INTO "market_state_log" ("market", "block_number", "log_index", "ts", "status", "up_pot", "down_pot", "up_supply", "down_supply", "up_escrow_shares", "down_escrow_shares", "escrow", "total_owed", "accrued_burn", "head", "tail", "last_tick_wad", "last_time", "last_obs", "cursor", "retire_time", "up_epoch", "down_epoch", "readings") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1008, 0, 1793000008, 0, '1000000000', '1000000000', '0', '0', '0', '0', '100000000000000000', '0', '0', 0, 1, '101000000000000000000', 1793000005, 1793000006, NULL, 0, 0, 0, 1);
INSERT INTO "market_state_log" ("market", "block_number", "log_index", "ts", "status", "up_pot", "down_pot", "up_supply", "down_supply", "up_escrow_shares", "down_escrow_shares", "escrow", "total_owed", "accrued_burn", "head", "tail", "last_tick_wad", "last_time", "last_obs", "cursor", "retire_time", "up_epoch", "down_epoch", "readings") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1008, 1, 1793000008, 0, '1000000000', '1000000000', '0', '0', '0', '0', '100000000000000000', '400000000000000', '0', 0, 1, '101000000000000000000', 1793000005, 1793000006, NULL, 0, 0, 0, 1);
INSERT INTO "market_state_log" ("market", "block_number", "log_index", "ts", "status", "up_pot", "down_pot", "up_supply", "down_supply", "up_escrow_shares", "down_escrow_shares", "escrow", "total_owed", "accrued_burn", "head", "tail", "last_tick_wad", "last_time", "last_obs", "cursor", "retire_time", "up_epoch", "down_epoch", "readings") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1008, 3, 1793000008, 0, '1000000000', '1000000000', '0', '0', '0', '0', '100000000000000000', '400000000000000', '700000000000000', 0, 1, '101000000000000000000', 1793000005, 1793000006, NULL, 0, 0, 0, 1);
INSERT INTO "market_state_log" ("market", "block_number", "log_index", "ts", "status", "up_pot", "down_pot", "up_supply", "down_supply", "up_escrow_shares", "down_escrow_shares", "escrow", "total_owed", "accrued_burn", "head", "tail", "last_tick_wad", "last_time", "last_obs", "cursor", "retire_time", "up_epoch", "down_epoch", "readings") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1008, 4, 1793000008, 0, '98400001000000000', '400001000000000', '8000000000000000000', '0', '0', '0', '0', '400000000000000', '700000000000000', 1, 1, '101000000000000000000', 1793000005, 1793000006, NULL, 0, 0, 0, 1);
INSERT INTO "market_state_log" ("market", "block_number", "log_index", "ts", "status", "up_pot", "down_pot", "up_supply", "down_supply", "up_escrow_shares", "down_escrow_shares", "escrow", "total_owed", "accrued_burn", "head", "tail", "last_tick_wad", "last_time", "last_obs", "cursor", "retire_time", "up_epoch", "down_epoch", "readings") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1008, 6, 1793000008, 0, '98400001000000000', '400001000000000', '8000000000000000000', '0', '0', '0', '0', '500000000000000', '700000000000000', 1, 1, '101000000000000000000', 1793000005, 1793000006, NULL, 0, 0, 0, 1);
INSERT INTO "market_state_log" ("market", "block_number", "log_index", "ts", "status", "up_pot", "down_pot", "up_supply", "down_supply", "up_escrow_shares", "down_escrow_shares", "escrow", "total_owed", "accrued_burn", "head", "tail", "last_tick_wad", "last_time", "last_obs", "cursor", "retire_time", "up_epoch", "down_epoch", "readings") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1010, 0, 1793000010, 0, '98400001000000000', '400001000000000', '8000000000000000000', '0', '0', '0', '50000000000000000', '500000000000000', '700000000000000', 1, 2, '101000000000000000000', 1793000005, 1793000006, NULL, 0, 0, 0, 1);
INSERT INTO "market_state_log" ("market", "block_number", "log_index", "ts", "status", "up_pot", "down_pot", "up_supply", "down_supply", "up_escrow_shares", "down_escrow_shares", "escrow", "total_owed", "accrued_burn", "head", "tail", "last_tick_wad", "last_time", "last_obs", "cursor", "retire_time", "up_epoch", "down_epoch", "readings") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1012, 1, 1793000012, 0, '98400001000000000', '400001000000000', '8000000000000000000', '0', '0', '0', '50000000000000000', '500000000000000', '1200000000000000', 1, 2, '101000000000000000000', 1793000005, 1793000006, NULL, 0, 0, 0, 1);
INSERT INTO "market_state_log" ("market", "block_number", "log_index", "ts", "status", "up_pot", "down_pot", "up_supply", "down_supply", "up_escrow_shares", "down_escrow_shares", "escrow", "total_owed", "accrued_burn", "head", "tail", "last_tick_wad", "last_time", "last_obs", "cursor", "retire_time", "up_epoch", "down_epoch", "readings") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1012, 2, 1793000012, 0, '98600001000000000', '49600001000000000', '8000000000000000000', '5000000000000000000', '0', '0', '0', '500000000000000', '1200000000000000', 2, 2, '101000000000000000000', 1793000005, 1793000006, NULL, 0, 0, 0, 1);
INSERT INTO "market_state_log" ("market", "block_number", "log_index", "ts", "status", "up_pot", "down_pot", "up_supply", "down_supply", "up_escrow_shares", "down_escrow_shares", "escrow", "total_owed", "accrued_burn", "head", "tail", "last_tick_wad", "last_time", "last_obs", "cursor", "retire_time", "up_epoch", "down_epoch", "readings") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1012, 4, 1793000012, 0, '98600001000000000', '49600001000000000', '8000000000000000000', '5000000000000000000', '0', '0', '0', '600000000000000', '1200000000000000', 2, 2, '101000000000000000000', 1793000005, 1793000006, NULL, 0, 0, 0, 1);
INSERT INTO "market_state_log" ("market", "block_number", "log_index", "ts", "status", "up_pot", "down_pot", "up_supply", "down_supply", "up_escrow_shares", "down_escrow_shares", "escrow", "total_owed", "accrued_burn", "head", "tail", "last_tick_wad", "last_time", "last_obs", "cursor", "retire_time", "up_epoch", "down_epoch", "readings") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1015, 0, 1793000015, 0, '108600001000000000', '39600001000000000', '8000000000000000000', '5000000000000000000', '0', '0', '0', '600000000000000', '1200000000000000', 2, 2, '102000000000000000000', 1793000013, 1793000014, NULL, 0, 0, 0, 2);
INSERT INTO "market_state_log" ("market", "block_number", "log_index", "ts", "status", "up_pot", "down_pot", "up_supply", "down_supply", "up_escrow_shares", "down_escrow_shares", "escrow", "total_owed", "accrued_burn", "head", "tail", "last_tick_wad", "last_time", "last_obs", "cursor", "retire_time", "up_epoch", "down_epoch", "readings") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1018, 0, 1793000018, 0, '108600001000000000', '39600001000000000', '8000000000000000000', '5000000000000000000', '2000000000000000000', '0', '0', '600000000000000', '1200000000000000', 2, 3, '102000000000000000000', 1793000013, 1793000014, NULL, 0, 0, 0, 2);
INSERT INTO "market_state" ("market", "block_number", "log_index", "ts", "status", "up_pot", "down_pot", "up_supply", "down_supply", "up_escrow_shares", "down_escrow_shares", "escrow", "total_owed", "accrued_burn", "head", "tail", "last_tick_wad", "last_time", "last_obs", "cursor", "retire_time", "up_epoch", "down_epoch", "readings", "up_nav_e36", "down_nav_e36", "up_live", "down_live") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1018, 0, 1793000018, 0, '108600001000000000', '39600001000000000', '8000000000000000000', '5000000000000000000', '2000000000000000000', '0', '0', '600000000000000', '1200000000000000', 2, 3, '102000000000000000000', 1793000013, 1793000014, NULL, 0, 0, 0, 2, '13575000248303124968962109378879736', '7920000398415999920316800015936639', 1, 1);
INSERT INTO "ticket" ("market", "id", "kind", "side", "owner", "recipient", "refund_to", "referrer", "amount", "value", "epoch", "commit_time", "anchor", "commit_block", "commit_log", "commit_tx", "commit_ts", "status", "settled_block", "settled_log", "settled_tx", "settled_ts", "shares", "gross", "fee", "net", "nav_e36", "reading_time", "fill_epoch", "forced", "beneficiary", "refund_reason", "refunded_to", "refund_amount", "error_selector", "reclaimed_block", "reclaimed_tx", "reclaimed_to", "reclaimed_shares") VALUES ('0x5a9177a00000000000000000000000000000c0de', 0, 0, 0, '0x00000000000000000000000000000000000a11ce', '0x00000000000000000000000000000000000a11ce', '0x00000000000000000000000000000000000a11ce', '0x00000000000000000000000000000000000ca201', '100000000000000000', '100000000000000000', 0, 1793000005, 7, 1005, 1, '0x7c38b392fd3bae4994d7c486d3a0fcf9bcccc188216a196aafc1e7cfbe14100e', 1793000005, 'filled', 1008, 4, '0x2e68e1efe66289be4642b3e294e94a9524d52a8930c683103e1d9f73027e810f', 1793000008, '8000000000000000000', '100000000000000000', '4000000000000000', '96000000000000000', '12000000000000000', 1793000005, 0, 0, '0x000000000000000000000000000000000000beef', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "ticket" ("market", "id", "kind", "side", "owner", "recipient", "refund_to", "referrer", "amount", "value", "epoch", "commit_time", "anchor", "commit_block", "commit_log", "commit_tx", "commit_ts", "status", "settled_block", "settled_log", "settled_tx", "settled_ts", "shares", "gross", "fee", "net", "nav_e36", "reading_time", "fill_epoch", "forced", "beneficiary", "refund_reason", "refunded_to", "refund_amount", "error_selector", "reclaimed_block", "reclaimed_tx", "reclaimed_to", "reclaimed_shares") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1, 0, 1, '0x0000000000000000000000000000000000000b0b', '0x0000000000000000000000000000000000000b0b', '0x0000000000000000000000000000000000000b0b', NULL, '50000000000000000', '50000000000000000', 0, 1793000010, 7, 1010, 0, '0x5b6dcebec530677433ae62989f4aa25fc92090457cc48717aafa5adaa6eb5aad', 1793000010, 'filled', 1012, 2, '0xa815ca7012840fa92de2010ca1c35ce3e255ba1737f3eabba06a2e7539a9c839', 1793000012, '5000000000000000000', '50000000000000000', '2000000000000000', '48000000000000000', '12000000000000000', 1793000010, 0, 0, '0x000000000000000000000000000000000000beef', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "ticket" ("market", "id", "kind", "side", "owner", "recipient", "refund_to", "referrer", "amount", "value", "epoch", "commit_time", "anchor", "commit_block", "commit_log", "commit_tx", "commit_ts", "status", "settled_block", "settled_log", "settled_tx", "settled_ts", "shares", "gross", "fee", "net", "nav_e36", "reading_time", "fill_epoch", "forced", "beneficiary", "refund_reason", "refunded_to", "refund_amount", "error_selector", "reclaimed_block", "reclaimed_tx", "reclaimed_to", "reclaimed_shares") VALUES ('0x5a9177a00000000000000000000000000000c0de', 2, 1, 0, '0x00000000000000000000000000000000000a11ce', '0x00000000000000000000000000000000000a11ce', '0x00000000000000000000000000000000000a11ce', NULL, '2000000000000000000', '2000000000000000000', 0, 1793000018, 7, 1018, 0, '0xa475814fb23f47978eb105a435f604cdf48ec66664162367b88aaceaafabc01f', 1793000018, 'pending', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "pos_event" ("market", "block_number", "log_index", "seq", "ts", "tx_hash", "kind", "side", "epoch", "account", "other", "to_epoch", "shares", "to_shares", "eth") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1008, 4, 0, 1793000008, '0x2e68e1efe66289be4642b3e294e94a9524d52a8930c683103e1d9f73027e810f', 'mint', 0, 0, '0x00000000000000000000000000000000000a11ce', NULL, NULL, '8000000000000000000', NULL, '100000000000000000');
INSERT INTO "pos_event" ("market", "block_number", "log_index", "seq", "ts", "tx_hash", "kind", "side", "epoch", "account", "other", "to_epoch", "shares", "to_shares", "eth") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1012, 2, 0, 1793000012, '0xa815ca7012840fa92de2010ca1c35ce3e255ba1737f3eabba06a2e7539a9c839', 'mint', 1, 0, '0x0000000000000000000000000000000000000b0b', NULL, NULL, '5000000000000000000', NULL, '50000000000000000');
INSERT INTO "pos_event" ("market", "block_number", "log_index", "seq", "ts", "tx_hash", "kind", "side", "epoch", "account", "other", "to_epoch", "shares", "to_shares", "eth") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1016, 0, 0, 1793000016, '0xe5518e245ca864baa6c417f0e50087fabb81ac3029bc4cf9d0d77e39a07d4635', 'transfer', 0, 0, '0x00000000000000000000000000000000000a11ce', '0x000000000000000000000000000000000000da7e', NULL, '4000000000000000000', NULL, NULL);
INSERT INTO "pos_fold" ("market", "block") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1019);
INSERT INTO "position" ("market", "side", "epoch", "account", "shares", "unbased", "cost", "paid_in", "paid_out", "realized", "opened", "first", "last", "n") VALUES ('0x5a9177a00000000000000000000000000000c0de', 0, 0, '0x000000000000000000000000000000000000da7e', '4000000000000000000', '0', '50000000000000000', '50000000000000000', '0', '0', 1793000016, 1793000016, 1793000016, 1);
INSERT INTO "position" ("market", "side", "epoch", "account", "shares", "unbased", "cost", "paid_in", "paid_out", "realized", "opened", "first", "last", "n") VALUES ('0x5a9177a00000000000000000000000000000c0de', 0, 0, '0x00000000000000000000000000000000000a11ce', '4000000000000000000', '0', '50000000000000000', '50000000000000000', '0', '0', 1793000008, 1793000008, 1793000016, 2);
INSERT INTO "position" ("market", "side", "epoch", "account", "shares", "unbased", "cost", "paid_in", "paid_out", "realized", "opened", "first", "last", "n") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1, 0, '0x0000000000000000000000000000000000000b0b', '5000000000000000000', '0', '50000000000000000', '50000000000000000', '0', '0', 1793000012, 1793000012, 1793000012, 1);
INSERT INTO "referral" ("market", "recipient", "referrer", "block_number", "log_index", "ts", "tx_hash") VALUES ('0x5a9177a00000000000000000000000000000c0de', '0x00000000000000000000000000000000000a11ce', '0x00000000000000000000000000000000000ca201', 1005, 0, 1793000005, '0xef9698395cdba0a4e21aba7d4e7f52d81d5f4009bf5e62eb8822c4d9dbd006b3');
INSERT INTO "referral_hit" ("block_number", "log_index", "ts", "tx_hash", "market", "ticket", "referrer", "funder", "deposit", "fee") VALUES (1008, 3, 1793000008, '0x3a64b4d4b1e36ce4f7d2eed3c7c6b46d68893b2b1a0191aecfdfc4d6c1b0d4be', '0x5a9177a00000000000000000000000000000c0de', 0, '0x00000000000000000000000000000000000ca201', '0x00000000000000000000000000000000000a11ce', '100000000000000000', '400000000000000');
INSERT INTO "fee" ("block_number", "log_index", "ts", "market", "ticket", "kind", "side", "referrer", "fee", "to_own_pot", "to_other_pot", "burn", "bounty_share", "executor_bounty", "referrer_amount", "mech_to_burn") VALUES (1008, 3, 1793000008, '0x5a9177a00000000000000000000000000000c0de', 0, 0, 0, '0x00000000000000000000000000000000000ca201', '4000000000000000', '2400000000000000', '400000000000000', '400000000000000', '400000000000000', '100000000000000', '400000000000000', '0');
INSERT INTO "fee" ("block_number", "log_index", "ts", "market", "ticket", "kind", "side", "referrer", "fee", "to_own_pot", "to_other_pot", "burn", "bounty_share", "executor_bounty", "referrer_amount", "mech_to_burn") VALUES (1012, 1, 1793000012, '0x5a9177a00000000000000000000000000000c0de', 1, 0, 1, NULL, '2000000000000000', '0', '0', '400000000000000', '200000000000000', '100000000000000', '0', '0');
INSERT INTO "reading" ("market", "block_number", "log_index", "ts", "kind", "time", "obs", "round_id", "tick_wad", "du_wad", "up_wins", "paid", "up_pot", "down_pot", "skip_reason") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1003, 2, 1793000003, 'seed', 1793000001, 1793000002, NULL, '100000000000000000000', NULL, NULL, NULL, '1000000000', '1000000000', NULL);
INSERT INTO "reading" ("market", "block_number", "log_index", "ts", "kind", "time", "obs", "round_id", "tick_wad", "du_wad", "up_wins", "paid", "up_pot", "down_pot", "skip_reason") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1008, 0, 1793000008, 'rebalance', 1793000005, 1793000006, '0', '101000000000000000000', '1000000000000000000', 1, '0', '1000000000', '1000000000', NULL);
INSERT INTO "reading" ("market", "block_number", "log_index", "ts", "kind", "time", "obs", "round_id", "tick_wad", "du_wad", "up_wins", "paid", "up_pot", "down_pot", "skip_reason") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1015, 0, 1793000015, 'rebalance', 1793000013, 1793000014, '0', '102000000000000000000', '1000000000000000000', 1, '10000000000000000', '108600001000000000', '39600001000000000', NULL);
INSERT INTO "side_token" ("token", "market", "side", "epoch", "created_block") VALUES ('0x5a9177a0000000000000000000000000000000a1', '0x5a9177a00000000000000000000000000000c0de', 0, 0, 1003);
INSERT INTO "side_token" ("token", "market", "side", "epoch", "created_block") VALUES ('0x5a9177a0000000000000000000000000000000d1', '0x5a9177a00000000000000000000000000000c0de', 1, 0, 1003);
INSERT INTO "epoch" ("market", "side", "epoch", "token", "rest", "claim") VALUES ('0x5a9177a00000000000000000000000000000c0de', 0, 0, '0x5a9177a0000000000000000000000000000000a1', '0', '0');
INSERT INTO "epoch" ("market", "side", "epoch", "token", "rest", "claim") VALUES ('0x5a9177a00000000000000000000000000000c0de', 1, 0, '0x5a9177a0000000000000000000000000000000d1', '0', '0');
INSERT INTO "token_transfer" ("block_number", "log_index", "token", "sender", "receiver", "amount") VALUES (1008, 5, '0x5a9177a0000000000000000000000000000000a1', '0x0000000000000000000000000000000000000000', '0x00000000000000000000000000000000000a11ce', '8000000000000000000');
INSERT INTO "token_transfer" ("block_number", "log_index", "token", "sender", "receiver", "amount") VALUES (1012, 3, '0x5a9177a0000000000000000000000000000000d1', '0x0000000000000000000000000000000000000000', '0x0000000000000000000000000000000000000b0b', '5000000000000000000');
INSERT INTO "token_transfer" ("block_number", "log_index", "token", "sender", "receiver", "amount") VALUES (1016, 0, '0x5a9177a0000000000000000000000000000000a1', '0x00000000000000000000000000000000000a11ce', '0x000000000000000000000000000000000000da7e', '4000000000000000000');
INSERT INTO "token_transfer" ("block_number", "log_index", "token", "sender", "receiver", "amount") VALUES (1018, 1, '0x5a9177a0000000000000000000000000000000a1', '0x00000000000000000000000000000000000a11ce', '0x5a9177a00000000000000000000000000000c0de', '2000000000000000000');
INSERT INTO "balance" ("token", "account", "amount") VALUES ('0x5a9177a0000000000000000000000000000000a1', '0x0000000000000000000000000000000000000000', '-8000000000000000000');
INSERT INTO "balance" ("token", "account", "amount") VALUES ('0x5a9177a0000000000000000000000000000000a1', '0x000000000000000000000000000000000000da7e', '4000000000000000000');
INSERT INTO "balance" ("token", "account", "amount") VALUES ('0x5a9177a0000000000000000000000000000000a1', '0x00000000000000000000000000000000000a11ce', '2000000000000000000');
INSERT INTO "balance" ("token", "account", "amount") VALUES ('0x5a9177a0000000000000000000000000000000a1', '0x5a9177a00000000000000000000000000000c0de', '2000000000000000000');
INSERT INTO "balance" ("token", "account", "amount") VALUES ('0x5a9177a0000000000000000000000000000000d1', '0x0000000000000000000000000000000000000000', '-5000000000000000000');
INSERT INTO "balance" ("token", "account", "amount") VALUES ('0x5a9177a0000000000000000000000000000000d1', '0x0000000000000000000000000000000000000b0b', '5000000000000000000');
INSERT INTO "registry_log" ("block_number", "log_index", "ts", "tx_hash", "event", "args") VALUES (1001, 0, 1793000001, '0xf8e1cd49d1bcffeb325623bce0e99768c8674061f0912f739d0ca42ca89ce066', 'VersionAdded', '{"version":1,"factory":"0x000000000000000000000000000000000000FaC7","marketImpl":"0x0000000000000000000000000000000000001111","sideImpl":"0x0000000000000000000000000000000000002222"}');
INSERT INTO "registry_log" ("block_number", "log_index", "ts", "tx_hash", "event", "args") VALUES (1003, 1, 1793000003, '0xe2800e13064258d819437daa6516598d12950d50f6d4aa4c2c3e2e1036f828c7', 'MarketRegistered', '{"market":"0x5a9177a00000000000000000000000000000C0de","version":1,"listingKey":"0x00000000000000000000000039dbed3a2bd333467115de45665cc57f813c4571","record":{"listing":{"market":"0x5a9177a00000000000000000000000000000C0de","kind":0,"listingKey":"0x00000000000000000000000039dbed3a2bd333467115de45665cc57f813c4571","source":"0x00000000000000000000000000000000000000B1","coin":"0x39dBED3a2bd333467115dE45665cC57F813C4571","feedId":"0x0000000000000000000000000000000000000000000000000000000000000000","upToken":"0x5A9177a0000000000000000000000000000000a1","downToken":"0x5A9177a0000000000000000000000000000000D1","lister":"0x00000000000000000000000000000000000A11cE","quote":"0x0000000000000000000000000000000000000000","underlying":"0x0000000000000000000000000000000000000000"},"version":1,"createdAt":1793000003,"paused":false,"sunset":false}}');
INSERT INTO "sagitta_meta" ("key", "value") VALUES ('burn_vault', '0x00000000000000000000000000000000000b0bb1');
INSERT INTO "sagitta_meta" ("key", "value") VALUES ('registry', '0x00000000000000000000000000000000000e6157');
INSERT INTO "sagitta_meta" ("key", "value") VALUES ('start_block', '1001');
INSERT INTO "trade_event" ("block_number", "log_index", "seq", "tx_hash", "block_hash", "ts", "source", "contract", "event", "kind", "market", "actor", "side", "tokens", "eth", "ticket", "data") VALUES (1003, 1, 0, '0xe2800e13064258d819437daa6516598d12950d50f6d4aa4c2c3e2e1036f828c7', '0x56de940d0efb6e9cb4918d0aa1734492e71848fa43bc5b7d644d94ad5522b518', 1793000003, 'sagitta:registry:0x00000000000000000000000000000000000e6157', '0x00000000000000000000000000000000000e6157', 'MarketRegistered', 'listed', '0x5a9177a00000000000000000000000000000c0de', '0x00000000000000000000000000000000000a11ce', NULL, NULL, NULL, NULL, '{"version":1,"kind":"pool","source":"0x00000000000000000000000000000000000000b1"}');
INSERT INTO "trade_event" ("block_number", "log_index", "seq", "tx_hash", "block_hash", "ts", "source", "contract", "event", "kind", "market", "actor", "side", "tokens", "eth", "ticket", "data") VALUES (1003, 2, 0, '0xe9dff6107f7256e16cf26b57809fbbb1e19159779ec680cb86161d8da5d6e748', '0x56de940d0efb6e9cb4918d0aa1734492e71848fa43bc5b7d644d94ad5522b518', 1793000003, 'sagitta-market:0x5a9177a00000000000000000000000000000c0de', '0x5a9177a00000000000000000000000000000c0de', 'Seeded', 'seed', '0x5a9177a00000000000000000000000000000c0de', NULL, NULL, NULL, NULL, NULL, '{"tickWad":"100000000000000000000","time":1793000001,"obs":1793000002,"dust":"1000000000"}');
INSERT INTO "trade_event" ("block_number", "log_index", "seq", "tx_hash", "block_hash", "ts", "source", "contract", "event", "kind", "market", "actor", "side", "tokens", "eth", "ticket", "data") VALUES (1005, 1, 0, '0x7c38b392fd3bae4994d7c486d3a0fcf9bcccc188216a196aafc1e7cfbe14100e', '0xf99fa597ed0009de167929eec67a49b799abb3f5f59aba7e44faee3d9989a79a', 1793000005, 'sagitta-market:0x5a9177a00000000000000000000000000000c0de', '0x5a9177a00000000000000000000000000000c0de', 'Committed', 'commit', '0x5a9177a00000000000000000000000000000c0de', '0x00000000000000000000000000000000000a11ce', 0, NULL, '100000000000000000', '0', '{"kind":"mint","owner":"0x00000000000000000000000000000000000a11ce","value":"100000000000000000","epoch":0,"commitTime":1793000005,"refundTo":"0x00000000000000000000000000000000000a11ce"}');
INSERT INTO "trade_event" ("block_number", "log_index", "seq", "tx_hash", "block_hash", "ts", "source", "contract", "event", "kind", "market", "actor", "side", "tokens", "eth", "ticket", "data") VALUES (1008, 0, 0, '0x23739d2d6de985cc4ca8d6c8043e5e555934f7f3c3a7edd0221428bc6551f010', '0xdbd5cae2e61385b6a09b87b7929fdbe4346ae30684a7291f71b3cd9aba2eaf0c', 1793000008, 'sagitta-market:0x5a9177a00000000000000000000000000000c0de', '0x5a9177a00000000000000000000000000000c0de', 'Rebalanced', 'reanchor', '0x5a9177a00000000000000000000000000000c0de', NULL, NULL, NULL, '0', NULL, '{"from":1,"to":0,"paid":"0","tickWad":"101000000000000000000","duWad":"1000000000000000000","time":1793000005,"obs":1793000006,"roundId":"0"}');
INSERT INTO "trade_event" ("block_number", "log_index", "seq", "tx_hash", "block_hash", "ts", "source", "contract", "event", "kind", "market", "actor", "side", "tokens", "eth", "ticket", "data") VALUES (1008, 4, 0, '0x2e68e1efe66289be4642b3e294e94a9524d52a8930c683103e1d9f73027e810f', '0xdbd5cae2e61385b6a09b87b7929fdbe4346ae30684a7291f71b3cd9aba2eaf0c', 1793000008, 'sagitta-market:0x5a9177a00000000000000000000000000000c0de', '0x5a9177a00000000000000000000000000000c0de', 'Executed', 'buy', '0x5a9177a00000000000000000000000000000c0de', '0x00000000000000000000000000000000000a11ce', 0, '8000000000000000000', '100000000000000000', '0', '{"gross":"100000000000000000","fee":"4000000000000000","net":"96000000000000000","navE36":"12000000000000000","readingTime":1793000005,"forced":false,"beneficiary":"0x000000000000000000000000000000000000beef","epoch":0}');
INSERT INTO "trade_event" ("block_number", "log_index", "seq", "tx_hash", "block_hash", "ts", "source", "contract", "event", "kind", "market", "actor", "side", "tokens", "eth", "ticket", "data") VALUES (1010, 0, 0, '0x5b6dcebec530677433ae62989f4aa25fc92090457cc48717aafa5adaa6eb5aad', '0x9229de44987f3af40520e1bbc99776ecffb0241181a0225fec1f8804f94d74dd', 1793000010, 'sagitta-market:0x5a9177a00000000000000000000000000000c0de', '0x5a9177a00000000000000000000000000000c0de', 'Committed', 'commit', '0x5a9177a00000000000000000000000000000c0de', '0x0000000000000000000000000000000000000b0b', 1, NULL, '50000000000000000', '1', '{"kind":"mint","owner":"0x0000000000000000000000000000000000000b0b","value":"50000000000000000","epoch":0,"commitTime":1793000010,"refundTo":"0x0000000000000000000000000000000000000b0b"}');
INSERT INTO "trade_event" ("block_number", "log_index", "seq", "tx_hash", "block_hash", "ts", "source", "contract", "event", "kind", "market", "actor", "side", "tokens", "eth", "ticket", "data") VALUES (1012, 2, 0, '0xa815ca7012840fa92de2010ca1c35ce3e255ba1737f3eabba06a2e7539a9c839', '0xd2ce33117d6da1f8e14a1274c4578feb83c7127b84413a97a19a2f7e0314fd19', 1793000012, 'sagitta-market:0x5a9177a00000000000000000000000000000c0de', '0x5a9177a00000000000000000000000000000c0de', 'Executed', 'buy', '0x5a9177a00000000000000000000000000000c0de', '0x0000000000000000000000000000000000000b0b', 1, '5000000000000000000', '50000000000000000', '1', '{"gross":"50000000000000000","fee":"2000000000000000","net":"48000000000000000","navE36":"12000000000000000","readingTime":1793000010,"forced":false,"beneficiary":"0x000000000000000000000000000000000000beef","epoch":0}');
INSERT INTO "trade_event" ("block_number", "log_index", "seq", "tx_hash", "block_hash", "ts", "source", "contract", "event", "kind", "market", "actor", "side", "tokens", "eth", "ticket", "data") VALUES (1015, 0, 0, '0xaea63eb314c4148a8c45c115a564ed0e93373b10d6efd6489690253f80be5693', '0x718cd6308279498bc837c6ccefdbda05b6ed62122e6bd5cf8b62392301a39f84', 1793000015, 'sagitta-market:0x5a9177a00000000000000000000000000000c0de', '0x5a9177a00000000000000000000000000000c0de', 'Rebalanced', 'rebalance', '0x5a9177a00000000000000000000000000000c0de', NULL, NULL, NULL, '10000000000000000', NULL, '{"from":1,"to":0,"paid":"10000000000000000","tickWad":"102000000000000000000","duWad":"1000000000000000000","time":1793000013,"obs":1793000014,"roundId":"0"}');
INSERT INTO "trade_event" ("block_number", "log_index", "seq", "tx_hash", "block_hash", "ts", "source", "contract", "event", "kind", "market", "actor", "side", "tokens", "eth", "ticket", "data") VALUES (1018, 0, 0, '0xa475814fb23f47978eb105a435f604cdf48ec66664162367b88aaceaafabc01f', '0xe5c0bda4283344ecfb94e8dac44cfc1abdcacfe789fc20990f8b576e87222ba4', 1793000018, 'sagitta-market:0x5a9177a00000000000000000000000000000c0de', '0x5a9177a00000000000000000000000000000c0de', 'Committed', 'commit', '0x5a9177a00000000000000000000000000000c0de', '0x00000000000000000000000000000000000a11ce', 0, '2000000000000000000', NULL, '2', '{"kind":"redeem","owner":"0x00000000000000000000000000000000000a11ce","value":"2000000000000000000","epoch":0,"commitTime":1793000018,"refundTo":"0x00000000000000000000000000000000000a11ce"}');
CREATE INDEX market_by_created ON market (created_block);
CREATE INDEX ticket_by_status ON ticket (status, market);
CREATE INDEX ticket_by_owner ON ticket (owner);
CREATE INDEX ticket_by_recipient ON ticket (recipient);
CREATE INDEX ticket_by_settled ON ticket (settled_block);
CREATE INDEX pos_event_by_block ON pos_event (block_number);
CREATE INDEX pos_event_by_kind_ts ON pos_event (kind, ts);
CREATE INDEX position_by_account ON position (account);
CREATE INDEX realized_by_ts ON realized (ts);
CREATE VIEW win AS SELECT * FROM realized WHERE sign > 0;
CREATE VIEW loss AS SELECT * FROM realized WHERE sign < 0;
CREATE INDEX referral_by_referrer ON referral (referrer);
CREATE INDEX referral_hit_by_referrer ON referral_hit (referrer, ts);
CREATE INDEX fee_by_market ON fee (market, ts);
CREATE INDEX side_token_by_market ON side_token (market, side, epoch);
CREATE INDEX realized_by_block ON realized (block_number, log_index, seq);
CREATE INDEX realized_by_account ON realized (account, ts);
CREATE INDEX referral_hit_by_ts ON referral_hit (ts);
CREATE INDEX pos_event_by_ts ON pos_event (ts);
CREATE INDEX trade_event_by_market ON trade_event (market, block_number, log_index);
CREATE INDEX trade_event_by_actor ON trade_event (actor, block_number, log_index);
CREATE INDEX trade_event_by_kind ON trade_event (kind, ts);
CREATE INDEX watch_log_by_block ON watch_log (block_number);
