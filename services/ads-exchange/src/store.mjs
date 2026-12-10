/**
 * SQLite WAL store (node:sqlite) for QuantAds Exchange.
 *
 * Enforces:
 *   - PRAGMA journal_mode = WAL, synchronous = FULL, foreign_keys = ON
 *   - Strictly integer money columns (CHECK typeof(...) = 'integer')
 *   - Append-only immutability triggers on budget_ledger_entries, auction_decisions,
 *     ad_events, creator_earnings_ledger, payout_batches, payout_batch_items, and idempotency_keys.
 */

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS advertiser_campaigns (
  id                    TEXT PRIMARY KEY,
  advertiser_id         TEXT NOT NULL,
  name                  TEXT NOT NULL,
  status                TEXT NOT NULL CHECK (status IN ('ACTIVE', 'PAUSED', 'EXHAUSTED')),
  targeting_mode        TEXT NOT NULL CHECK (targeting_mode IN ('PERSONALIZED', 'CONTEXTUAL')),
  allowed_surfaces_json TEXT NOT NULL DEFAULT '[]',
  context_tags_json     TEXT NOT NULL DEFAULT '[]',
  sensitive_category    TEXT NOT NULL DEFAULT 'NONE',
  bid_cpm_micros        INTEGER NOT NULL CHECK (typeof(bid_cpm_micros) = 'integer' AND bid_cpm_micros > 0),
  bid_cpc_paise         INTEGER NOT NULL DEFAULT 0 CHECK (typeof(bid_cpc_paise) = 'integer' AND bid_cpc_paise >= 0),
  total_budget_paise    INTEGER NOT NULL CHECK (typeof(total_budget_paise) = 'integer' AND total_budget_paise > 0),
  daily_cap_paise       INTEGER NOT NULL CHECK (typeof(daily_cap_paise) = 'integer' AND daily_cap_paise > 0 AND daily_cap_paise <= total_budget_paise),
  spent_total_paise     INTEGER NOT NULL DEFAULT 0 CHECK (typeof(spent_total_paise) = 'integer' AND spent_total_paise >= 0 AND spent_total_paise <= total_budget_paise),
  spent_today_paise     INTEGER NOT NULL DEFAULT 0 CHECK (typeof(spent_today_paise) = 'integer' AND spent_today_paise >= 0 AND spent_today_paise <= daily_cap_paise),
  spend_day             TEXT NOT NULL,
  creative_json         TEXT NOT NULL DEFAULT '{}',
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_campaigns_active_bid
  ON advertiser_campaigns (status, targeting_mode, bid_cpm_micros DESC);

CREATE TABLE IF NOT EXISTS publisher_slots (
  id                      TEXT PRIMARY KEY,
  surface                 TEXT NOT NULL CHECK (surface IN ('QuantWave', 'QuantGram', 'QuanTube', 'QuantChat')),
  slot_key                TEXT NOT NULL,
  creator_id              TEXT NOT NULL,
  format                  TEXT NOT NULL CHECK (format IN ('banner', 'native', 'video_preroll', 'sponsored_card')),
  floor_cpm_micros        INTEGER NOT NULL DEFAULT 0 CHECK (typeof(floor_cpm_micros) = 'integer' AND floor_cpm_micros >= 0),
  rev_share_bps           INTEGER NOT NULL DEFAULT 7000 CHECK (typeof(rev_share_bps) = 'integer' AND rev_share_bps >= 0 AND rev_share_bps <= 10000),
  blocked_categories_json TEXT NOT NULL DEFAULT '[]',
  status                  TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PAUSED')),
  created_at              TEXT NOT NULL,
  UNIQUE (surface, slot_key)
);

CREATE TABLE IF NOT EXISTS budget_ledger_entries (
  seq                 INTEGER PRIMARY KEY AUTOINCREMENT,
  id                  TEXT NOT NULL UNIQUE,
  campaign_id         TEXT NOT NULL REFERENCES advertiser_campaigns(id),
  event_type          TEXT NOT NULL CHECK (event_type IN ('CAMPAIGN_FUND', 'IMPRESSION_DEBIT', 'CLICK_DEBIT', 'FRAUD_REVERSAL')),
  amount_paise        INTEGER NOT NULL CHECK (typeof(amount_paise) = 'integer' AND amount_paise > 0),
  balance_after_paise INTEGER NOT NULL CHECK (typeof(balance_after_paise) = 'integer' AND balance_after_paise >= 0),
  auction_id          TEXT,
  token_id            TEXT,
  created_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_budget_ledger_campaign
  ON budget_ledger_entries (campaign_id, seq);

CREATE TABLE IF NOT EXISTS auction_decisions (
  seq                   INTEGER PRIMARY KEY AUTOINCREMENT,
  id                    TEXT NOT NULL UNIQUE,
  request_id            TEXT NOT NULL,
  slot_id               TEXT NOT NULL REFERENCES publisher_slots(id),
  surface               TEXT NOT NULL CHECK (surface IN ('QuantWave', 'QuantGram', 'QuanTube', 'QuantChat')),
  creator_id            TEXT NOT NULL,
  winning_campaign_id   TEXT REFERENCES advertiser_campaigns(id),
  bid_cpm_micros        INTEGER NOT NULL DEFAULT 0 CHECK (typeof(bid_cpm_micros) = 'integer' AND bid_cpm_micros >= 0),
  clearing_cpm_micros   INTEGER NOT NULL DEFAULT 0 CHECK (typeof(clearing_cpm_micros) = 'integer' AND clearing_cpm_micros >= 0),
  clearing_paise        INTEGER NOT NULL DEFAULT 0 CHECK (typeof(clearing_paise) = 'integer' AND clearing_paise >= 0),
  consent_personalized  INTEGER NOT NULL CHECK (consent_personalized IN (0, 1)),
  fallback_contextual   INTEGER NOT NULL CHECK (fallback_contextual IN (0, 1)),
  consent_reason        TEXT NOT NULL,
  context_tags_json     TEXT NOT NULL DEFAULT '[]',
  impression_token_hash TEXT,
  click_token_hash      TEXT,
  status                TEXT NOT NULL CHECK (status IN ('FILLED', 'NO_BID')),
  created_at            TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ad_events (
  seq                     INTEGER PRIMARY KEY AUTOINCREMENT,
  id                      TEXT NOT NULL UNIQUE,
  auction_id              TEXT NOT NULL REFERENCES auction_decisions(id),
  campaign_id             TEXT NOT NULL REFERENCES advertiser_campaigns(id),
  slot_id                 TEXT NOT NULL REFERENCES publisher_slots(id),
  creator_id              TEXT NOT NULL,
  event_type              TEXT NOT NULL CHECK (event_type IN ('IMPRESSION', 'CLICK')),
  token_hash              TEXT NOT NULL,
  client_fingerprint_hash TEXT NOT NULL,
  ip_hash                 TEXT NOT NULL,
  signature_valid         INTEGER NOT NULL CHECK (signature_valid IN (0, 1)),
  fraud_verdict           TEXT NOT NULL CHECK (fraud_verdict IN (
    'VERIFIED',
    'REJECTED_DUPLICATE_TOKEN',
    'REJECTED_INVALID_SIGNATURE',
    'REJECTED_VELOCITY_BURST',
    'REJECTED_BUDGET_EXHAUSTED'
  )),
  fraud_reason            TEXT NOT NULL DEFAULT '',
  gross_paise             INTEGER NOT NULL DEFAULT 0 CHECK (typeof(gross_paise) = 'integer' AND gross_paise >= 0),
  creator_earning_paise   INTEGER NOT NULL DEFAULT 0 CHECK (typeof(creator_earning_paise) = 'integer' AND creator_earning_paise >= 0),
  platform_fee_paise      INTEGER NOT NULL DEFAULT 0 CHECK (typeof(platform_fee_paise) = 'integer' AND platform_fee_paise >= 0),
  occurred_at_ms          INTEGER NOT NULL CHECK (typeof(occurred_at_ms) = 'integer'),
  created_at              TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ad_events_token
  ON ad_events (event_type, token_hash, fraud_verdict);

CREATE INDEX IF NOT EXISTS idx_ad_events_velocity
  ON ad_events (event_type, client_fingerprint_hash, occurred_at_ms);

CREATE TABLE IF NOT EXISTS creator_earnings_ledger (
  seq                   INTEGER PRIMARY KEY AUTOINCREMENT,
  id                    TEXT NOT NULL UNIQUE,
  creator_id            TEXT NOT NULL,
  ad_event_id           TEXT NOT NULL UNIQUE REFERENCES ad_events(id),
  campaign_id           TEXT NOT NULL REFERENCES advertiser_campaigns(id),
  surface               TEXT NOT NULL CHECK (surface IN ('QuantWave', 'QuantGram', 'QuanTube', 'QuantChat')),
  gross_paise           INTEGER NOT NULL CHECK (typeof(gross_paise) = 'integer' AND gross_paise > 0),
  creator_earning_paise INTEGER NOT NULL CHECK (typeof(creator_earning_paise) = 'integer' AND creator_earning_paise >= 0),
  platform_fee_paise    INTEGER NOT NULL CHECK (typeof(platform_fee_paise) = 'integer' AND platform_fee_paise >= 0),
  created_at            TEXT NOT NULL,
  CHECK (creator_earning_paise + platform_fee_paise = gross_paise)
);

CREATE INDEX IF NOT EXISTS idx_creator_earnings_creator
  ON creator_earnings_ledger (creator_id, created_at);

CREATE TABLE IF NOT EXISTS payout_batches (
  seq                        INTEGER PRIMARY KEY AUTOINCREMENT,
  id                         TEXT NOT NULL UNIQUE,
  idempotency_key            TEXT NOT NULL UNIQUE,
  request_hash               TEXT NOT NULL,
  period_start               TEXT NOT NULL,
  period_end                 TEXT NOT NULL,
  currency                   TEXT NOT NULL CHECK (currency = 'INR'),
  tds_bps                    INTEGER NOT NULL DEFAULT 1000 CHECK (typeof(tds_bps) = 'integer' AND tds_bps >= 0 AND tds_bps <= 3000),
  total_gross_paise          INTEGER NOT NULL CHECK (typeof(total_gross_paise) = 'integer' AND total_gross_paise >= 0),
  total_creator_payout_paise INTEGER NOT NULL CHECK (typeof(total_creator_payout_paise) = 'integer' AND total_creator_payout_paise >= 0),
  total_tds_paise            INTEGER NOT NULL CHECK (typeof(total_tds_paise) = 'integer' AND total_tds_paise >= 0),
  total_net_paise            INTEGER NOT NULL CHECK (typeof(total_net_paise) = 'integer' AND total_net_paise >= 0),
  total_platform_fee_paise   INTEGER NOT NULL CHECK (typeof(total_platform_fee_paise) = 'integer' AND total_platform_fee_paise >= 0),
  item_count                 INTEGER NOT NULL CHECK (typeof(item_count) = 'integer' AND item_count >= 0),
  target_rail                TEXT NOT NULL CHECK (target_rail = 'QuantPay'),
  payload_sha256             TEXT NOT NULL,
  payload_json               TEXT NOT NULL,
  status                     TEXT NOT NULL CHECK (status IN ('READY_FOR_QUANTPAY')),
  created_at                 TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS payout_batch_items (
  seq                   INTEGER PRIMARY KEY AUTOINCREMENT,
  id                    TEXT NOT NULL UNIQUE,
  batch_id              TEXT NOT NULL REFERENCES payout_batches(id),
  earning_id            TEXT NOT NULL UNIQUE REFERENCES creator_earnings_ledger(id),
  creator_id            TEXT NOT NULL,
  gross_paise           INTEGER NOT NULL CHECK (typeof(gross_paise) = 'integer' AND gross_paise > 0),
  creator_earning_paise INTEGER NOT NULL CHECK (typeof(creator_earning_paise) = 'integer' AND creator_earning_paise >= 0),
  tds_paise             INTEGER NOT NULL CHECK (typeof(tds_paise) = 'integer' AND tds_paise >= 0),
  net_payout_paise      INTEGER NOT NULL CHECK (typeof(net_payout_paise) = 'integer' AND net_payout_paise >= 0),
  created_at            TEXT NOT NULL,
  CHECK (tds_paise + net_payout_paise = creator_earning_paise)
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT NOT NULL,
  method          TEXT NOT NULL,
  path            TEXT NOT NULL,
  request_hash    TEXT NOT NULL,
  status_code     INTEGER NOT NULL,
  response_json   TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  UNIQUE (idempotency_key, method, path)
);

-- Enforce append-only immutability across financial, auction, fraud, earning, and payout tables.
CREATE TRIGGER IF NOT EXISTS tr_budget_ledger_no_update BEFORE UPDATE ON budget_ledger_entries BEGIN SELECT RAISE(ABORT, 'budget_ledger_entries is append-only'); END;
CREATE TRIGGER IF NOT EXISTS tr_budget_ledger_no_delete BEFORE DELETE ON budget_ledger_entries BEGIN SELECT RAISE(ABORT, 'budget_ledger_entries is append-only'); END;

CREATE TRIGGER IF NOT EXISTS tr_auction_decisions_no_update BEFORE UPDATE ON auction_decisions BEGIN SELECT RAISE(ABORT, 'auction_decisions is append-only'); END;
CREATE TRIGGER IF NOT EXISTS tr_auction_decisions_no_delete BEFORE DELETE ON auction_decisions BEGIN SELECT RAISE(ABORT, 'auction_decisions is append-only'); END;

CREATE TRIGGER IF NOT EXISTS tr_ad_events_no_update BEFORE UPDATE ON ad_events BEGIN SELECT RAISE(ABORT, 'ad_events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS tr_ad_events_no_delete BEFORE DELETE ON ad_events BEGIN SELECT RAISE(ABORT, 'ad_events is append-only'); END;

CREATE TRIGGER IF NOT EXISTS tr_creator_earnings_no_update BEFORE UPDATE ON creator_earnings_ledger BEGIN SELECT RAISE(ABORT, 'creator_earnings_ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS tr_creator_earnings_no_delete BEFORE DELETE ON creator_earnings_ledger BEGIN SELECT RAISE(ABORT, 'creator_earnings_ledger is append-only'); END;

CREATE TRIGGER IF NOT EXISTS tr_payout_batches_no_update BEFORE UPDATE ON payout_batches BEGIN SELECT RAISE(ABORT, 'payout_batches is append-only'); END;
CREATE TRIGGER IF NOT EXISTS tr_payout_batches_no_delete BEFORE DELETE ON payout_batches BEGIN SELECT RAISE(ABORT, 'payout_batches is append-only'); END;

CREATE TRIGGER IF NOT EXISTS tr_payout_batch_items_no_update BEFORE UPDATE ON payout_batch_items BEGIN SELECT RAISE(ABORT, 'payout_batch_items is append-only'); END;
CREATE TRIGGER IF NOT EXISTS tr_payout_batch_items_no_delete BEFORE DELETE ON payout_batch_items BEGIN SELECT RAISE(ABORT, 'payout_batch_items is append-only'); END;

CREATE TRIGGER IF NOT EXISTS tr_idempotency_keys_no_update BEFORE UPDATE ON idempotency_keys BEGIN SELECT RAISE(ABORT, 'idempotency_keys is append-only'); END;
CREATE TRIGGER IF NOT EXISTS tr_idempotency_keys_no_delete BEFORE DELETE ON idempotency_keys BEGIN SELECT RAISE(ABORT, 'idempotency_keys is append-only'); END;
`;

export function openStore(dbPath) {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = FULL;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(SCHEMA);
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore
    }
    throw err;
  }
  return db;
}

export function withTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const result = fn();
    db.exec("COMMIT;");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // ignore if transaction already closed
    }
    throw err;
  }
}

export function nowIso() {
  return new Date().toISOString();
}

export function utcDay(isoTs = nowIso()) {
  return isoTs.slice(0, 10);
}
