# QuantAds (`quant-ads`)

Standalone Consent-Aware Ad Exchange, Click-Fraud & Impression Velocity Guard, and Audited Creator Monetization Payout Engine for Quantrinity.

Built strictly outside `quant-platform` per **ADR-031**, licensed under **Apache-2.0**, and composed with 100% permissive sidecars (**Prebid Server** Apache-2.0, **Apache Superset** Apache-2.0, **Umami** MIT).

> **ZERO FUND CUSTODY:** `quant-ads` never holds, pools, or moves live money. Verified creator earnings are compiled into audited, idempotent payout batch payloads (`quant.pay.payout.batch.v1`) for settlement by **QuantPay**.

## Core Capabilities (`services/ads-exchange`)

1. **Zero-Dependency Node 24 ESM + `node:sqlite` WAL + Isolated Postgres DDL (`db/001_ads_schema.sql`)**:
   - Uses Node.js 24 built-ins only (`node:http`, `node:crypto`, `node:sqlite`, `node:fs`, `node:path`, `node:url`) per **ADR-011**.
   - SQLite runs with `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = FULL`, `PRAGMA foreign_keys = ON`, and `BEFORE UPDATE` / `BEFORE DELETE` immutability triggers on ledger, event, earning, payout, and idempotency tables.
   - Isolated PostgreSQL schema `quant_ads` with zero cross-schema foreign keys.

2. **Integer Money & Pacing Cap Enforcement**:
   - All campaign budgets, daily caps, clearing prices, click charges, creator earnings, platform fees, and TDS splits use exact safe integers (`paise` and `micros`, `BigInt` arithmetic) — never floating point.
   - Atomic `BEGIN IMMEDIATE` spend checks enforce both `total_budget_paise` and `daily_cap_paise` before recording verified impressions/clicks.

3. **Publisher Slot Registry (`QuantWave`, `QuantGram`, `QuanTube`, `QuantChat`)**:
   - Strict surface allowlist, floor CPM enforcement (`floor_cpm_micros`), creator revenue-share basis points (`rev_share_bps`), and sensitive-category blocklists.

4. **OpenRTB-Compatible Consent-Aware Auction Engine**:
   - Evaluates GDPR / TCFv2.2 / India DPDP / COPPA / `personalized_ads_consent` signals per bid request.
   - Automatically falls back to **contextual-only** cookieless mode (`fallback_contextual: true`) when personalized ads consent is `false`, excluding personalized-only campaigns and stripping user identifiers.
   - Clears eligible bids cleanly via second-price + floor clearing and issues HMAC-SHA256 signed impression & click tokens.

5. **Click-Fraud & Impression Velocity Guard**:
   - Cryptographic HMAC-SHA256 signature verification (`timingSafeEqual`) + expiration checks.
   - Duplicate token replay rejection (`409 REJECTED_DUPLICATE_TOKEN`).
   - Sliding-window velocity burst & bot-signature detection (`429 REJECTED_VELOCITY_BURST`).
   - Rejected events never debit advertiser budgets and never credit creator earnings.

6. **Idempotent QuantPay Creator Payout Batch Generator**:
   - Compiles unsettled `creator_earnings_ledger` rows into `quant.pay.payout.batch.v1` payloads with mandatory `Idempotency-Key` enforcement, TDS split, SHA-256 integrity digest, and `requires_dual_approval: true`.
   - Protected by `UNIQUE(earning_id)` in `payout_batch_items` so an earning row can never be settled twice.

## Quickstart

```bash
# Run test suite (node --test)
npm test

# Start ads-exchange server (default http://127.0.0.1:4320)
npm start
```

## Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `QUANT_ADS_PORT` | `4320` | HTTP server port |
| `QUANT_ADS_BIND` | `127.0.0.1` | Bind address |
| `QUANT_ADS_DB_PATH` | `./data/quant-ads-exchange.sqlite` | SQLite WAL database path |
| `QUANT_ADS_TOKEN_SECRET` | Ephemeral dev CSPRNG secret | HMAC-SHA256 signing key for impression/click tokens |

## Permissive Sidecars (`infra/ads-compose.yml`)

- `prebid/prebid-server:v2.36.0` (Apache-2.0) — Header bidding / OpenRTB sidecar
- `apache/superset:4.1.1` (Apache-2.0) — Read-only BI reporting sidecar
- `ghcr.io/umami-software/umami:postgresql-v2.15.1` (MIT) — Privacy-first analytics sidecar
- `postgres:17.2-alpine` (PostgreSQL License) & `valkey/valkey:8.0.2-alpine` (BSD-3-Clause)
