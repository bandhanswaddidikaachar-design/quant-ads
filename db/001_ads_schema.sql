-- QuantAds PostgreSQL Schema (db/001_ads_schema.sql)
-- Standalone isolated schema `quant_ads` (ADR-031, zero cross-schema FKs).
-- Strictly integer minor units (paise / micros via BIGINT) — zero floating-point money columns.
-- Mirrors the runtime SQLite WAL contract in services/ads-exchange/src/store.mjs.

CREATE SCHEMA IF NOT EXISTS quant_ads;

CREATE TABLE IF NOT EXISTS quant_ads.advertiser_campaigns (
  id                    TEXT PRIMARY KEY,
  advertiser_id         TEXT NOT NULL,
  name                  TEXT NOT NULL,
  status                TEXT NOT NULL CHECK (status IN ('ACTIVE', 'PAUSED', 'EXHAUSTED')),
  targeting_mode        TEXT NOT NULL CHECK (targeting_mode IN ('PERSONALIZED', 'CONTEXTUAL')),
  allowed_surfaces_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  context_tags_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
  sensitive_category    TEXT NOT NULL DEFAULT 'NONE',
  bid_cpm_micros        BIGINT NOT NULL CHECK (bid_cpm_micros > 0),
  bid_cpc_paise         BIGINT NOT NULL DEFAULT 0 CHECK (bid_cpc_paise >= 0),
  total_budget_paise    BIGINT NOT NULL CHECK (total_budget_paise > 0),
  daily_cap_paise       BIGINT NOT NULL CHECK (daily_cap_paise > 0 AND daily_cap_paise <= total_budget_paise),
  spent_total_paise     BIGINT NOT NULL DEFAULT 0 CHECK (spent_total_paise >= 0 AND spent_total_paise <= total_budget_paise),
  spent_today_paise     BIGINT NOT NULL DEFAULT 0 CHECK (spent_today_paise >= 0 AND spent_today_paise <= daily_cap_paise),
  spend_day             DATE NOT NULL DEFAULT CURRENT_DATE,
  creative_json         JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_quant_ads_campaigns_status
  ON quant_ads.advertiser_campaigns (status, targeting_mode, bid_cpm_micros DESC);

CREATE TABLE IF NOT EXISTS quant_ads.publisher_slots (
  id                      TEXT PRIMARY KEY,
  surface                 TEXT NOT NULL CHECK (surface IN ('QuantWave', 'QuantGram', 'QuanTube', 'QuantChat')),
  slot_key                TEXT NOT NULL,
  creator_id              TEXT NOT NULL,
  format                  TEXT NOT NULL CHECK (format IN ('banner', 'native', 'video_preroll', 'sponsored_card')),
  floor_cpm_micros        BIGINT NOT NULL DEFAULT 0 CHECK (floor_cpm_micros >= 0),
  rev_share_bps           INTEGER NOT NULL DEFAULT 7000 CHECK (rev_share_bps >= 0 AND rev_share_bps <= 10000),
  blocked_categories_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  status                  TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PAUSED')),
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (surface, slot_key)
);

CREATE TABLE IF NOT EXISTS quant_ads.budget_ledger_entries (
  seq                BIGSERIAL PRIMARY KEY,
  id                 TEXT NOT NULL UNIQUE,
  campaign_id        TEXT NOT NULL REFERENCES quant_ads.advertiser_campaigns(id),
  event_type         TEXT NOT NULL CHECK (event_type IN ('CAMPAIGN_FUND', 'IMPRESSION_DEBIT', 'CLICK_DEBIT', 'FRAUD_REVERSAL')),
  amount_paise       BIGINT NOT NULL CHECK (amount_paise > 0),
  balance_after_paise BIGINT NOT NULL CHECK (balance_after_paise >= 0),
  auction_id         TEXT,
  token_id           TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_quant_ads_budget_ledger_campaign
  ON quant_ads.budget_ledger_entries (campaign_id, seq);

CREATE TABLE IF NOT EXISTS quant_ads.auction_decisions (
  seq                   BIGSERIAL PRIMARY KEY,
  id                    TEXT NOT NULL UNIQUE,
  request_id            TEXT NOT NULL,
  slot_id               TEXT NOT NULL REFERENCES quant_ads.publisher_slots(id),
  surface               TEXT NOT NULL CHECK (surface IN ('QuantWave', 'QuantGram', 'QuanTube', 'QuantChat')),
  creator_id            TEXT NOT NULL,
  winning_campaign_id   TEXT REFERENCES quant_ads.advertiser_campaigns(id),
  bid_cpm_micros        BIGINT NOT NULL DEFAULT 0 CHECK (bid_cpm_micros >= 0),
  clearing_cpm_micros   BIGINT NOT NULL DEFAULT 0 CHECK (clearing_cpm_micros >= 0),
  clearing_paise        BIGINT NOT NULL DEFAULT 0 CHECK (clearing_paise >= 0),
  consent_personalized  BOOLEAN NOT NULL,
  fallback_contextual   BOOLEAN NOT NULL,
  consent_reason        TEXT NOT NULL,
  context_tags_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
  impression_token_hash TEXT,
  click_token_hash      TEXT,
  status                TEXT NOT NULL CHECK (status IN ('FILLED', 'NO_BID')),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS quant_ads.ad_events (
  seq                     BIGSERIAL PRIMARY KEY,
  id                      TEXT NOT NULL UNIQUE,
  auction_id              TEXT NOT NULL REFERENCES quant_ads.auction_decisions(id),
  campaign_id             TEXT NOT NULL REFERENCES quant_ads.advertiser_campaigns(id),
  slot_id                 TEXT NOT NULL REFERENCES quant_ads.publisher_slots(id),
  creator_id              TEXT NOT NULL,
  event_type              TEXT NOT NULL CHECK (event_type IN ('IMPRESSION', 'CLICK')),
  token_hash              TEXT NOT NULL,
  client_fingerprint_hash TEXT NOT NULL,
  ip_hash                 TEXT NOT NULL,
  signature_valid         BOOLEAN NOT NULL,
  fraud_verdict           TEXT NOT NULL CHECK (fraud_verdict IN (
    'VERIFIED',
    'REJECTED_DUPLICATE_TOKEN',
    'REJECTED_INVALID_SIGNATURE',
    'REJECTED_VELOCITY_BURST',
    'REJECTED_BUDGET_EXHAUSTED'
  )),
  fraud_reason            TEXT NOT NULL DEFAULT '',
  gross_paise             BIGINT NOT NULL DEFAULT 0 CHECK (gross_paise >= 0),
  creator_earning_paise   BIGINT NOT NULL DEFAULT 0 CHECK (creator_earning_paise >= 0),
  platform_fee_paise      BIGINT NOT NULL DEFAULT 0 CHECK (platform_fee_paise >= 0),
  occurred_at_ms          BIGINT NOT NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_quant_ads_events_token
  ON quant_ads.ad_events (event_type, token_hash, fraud_verdict);

CREATE INDEX IF NOT EXISTS idx_quant_ads_events_velocity
  ON quant_ads.ad_events (event_type, client_fingerprint_hash, occurred_at_ms DESC);

CREATE TABLE IF NOT EXISTS quant_ads.creator_earnings_ledger (
  seq                   BIGSERIAL PRIMARY KEY,
  id                    TEXT NOT NULL UNIQUE,
  creator_id            TEXT NOT NULL,
  ad_event_id           TEXT NOT NULL UNIQUE REFERENCES quant_ads.ad_events(id),
  campaign_id           TEXT NOT NULL REFERENCES quant_ads.advertiser_campaigns(id),
  surface               TEXT NOT NULL CHECK (surface IN ('QuantWave', 'QuantGram', 'QuanTube', 'QuantChat')),
  gross_paise           BIGINT NOT NULL CHECK (gross_paise > 0),
  creator_earning_paise BIGINT NOT NULL CHECK (creator_earning_paise >= 0),
  platform_fee_paise    BIGINT NOT NULL CHECK (platform_fee_paise >= 0),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (creator_earning_paise + platform_fee_paise = gross_paise)
);

CREATE TABLE IF NOT EXISTS quant_ads.payout_batches (
  seq                        BIGSERIAL PRIMARY KEY,
  id                         TEXT NOT NULL UNIQUE,
  idempotency_key            TEXT NOT NULL UNIQUE,
  request_hash               TEXT NOT NULL,
  period_start               TIMESTAMPTZ NOT NULL,
  period_end                 TIMESTAMPTZ NOT NULL,
  currency                   TEXT NOT NULL CHECK (currency = 'INR'),
  tds_bps                    INTEGER NOT NULL DEFAULT 1000 CHECK (tds_bps >= 0 AND tds_bps <= 3000),
  total_gross_paise          BIGINT NOT NULL CHECK (total_gross_paise >= 0),
  total_creator_payout_paise BIGINT NOT NULL CHECK (total_creator_payout_paise >= 0),
  total_tds_paise            BIGINT NOT NULL CHECK (total_tds_paise >= 0),
  total_net_paise            BIGINT NOT NULL CHECK (total_net_paise >= 0),
  total_platform_fee_paise   BIGINT NOT NULL CHECK (total_platform_fee_paise >= 0),
  item_count                 INTEGER NOT NULL CHECK (item_count >= 0),
  target_rail                TEXT NOT NULL CHECK (target_rail = 'QuantPay'),
  payload_sha256             TEXT NOT NULL,
  payload_json               JSONB NOT NULL,
  status                     TEXT NOT NULL CHECK (status IN ('READY_FOR_QUANTPAY')),
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS quant_ads.payout_batch_items (
  seq                   BIGSERIAL PRIMARY KEY,
  id                    TEXT NOT NULL UNIQUE,
  batch_id              TEXT NOT NULL REFERENCES quant_ads.payout_batches(id),
  earning_id            TEXT NOT NULL UNIQUE REFERENCES quant_ads.creator_earnings_ledger(id),
  creator_id            TEXT NOT NULL,
  gross_paise           BIGINT NOT NULL CHECK (gross_paise > 0),
  creator_earning_paise BIGINT NOT NULL CHECK (creator_earning_paise >= 0),
  tds_paise             BIGINT NOT NULL CHECK (tds_paise >= 0),
  net_payout_paise      BIGINT NOT NULL CHECK (net_payout_paise >= 0),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (tds_paise + net_payout_paise = creator_earning_paise)
);

-- Fail-closed tenant/creator Row-Level Security scaffolding (ADR-025)
ALTER TABLE quant_ads.advertiser_campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_ads.creator_earnings_ledger ENABLE ROW LEVEL SECURITY;

CREATE POLICY quant_ads_advertiser_isolation ON quant_ads.advertiser_campaigns
  USING (advertiser_id = current_setting('app.current_advertiser_id', true));

CREATE POLICY quant_ads_creator_isolation ON quant_ads.creator_earnings_ledger
  USING (creator_id = current_setting('app.current_creator_id', true));
