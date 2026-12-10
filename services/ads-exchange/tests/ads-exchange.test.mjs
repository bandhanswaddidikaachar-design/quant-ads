import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { openStore } from "../src/store.mjs";
import { createCampaign, getCampaign, listSlots, registerSlot } from "../src/registry.mjs";
import { runOpenRtbAuction } from "../src/auction.mjs";
import { recordAdEvent } from "../src/fraud.mjs";
import { generatePayoutBatch } from "../src/payouts.mjs";
import { createAdsExchangeServer } from "../src/server.mjs";

const TEST_SECRET = "quant-ads-test-hmac-secret-2026";
const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

function makeTempDbPath() {
  const dir = mkdtempSync(join(tmpdir(), "quant-ads-test-"));
  return { dir, dbPath: join(dir, "ads-exchange.sqlite") };
}

test("1. SQLite WAL persistence across close and reopen + append-only triggers", () => {
  const { dir, dbPath } = makeTempDbPath();
  try {
    const db1 = openStore(dbPath);
    const journalMode = db1.prepare("PRAGMA journal_mode;").get().journal_mode;
    assert.equal(journalMode.toLowerCase(), "wal");

    const slot = registerSlot(db1, {
      surface: "QuantWave",
      slot_key: "feed-top-1",
      creator_id: "creator_aria",
      format: "native",
      floor_cpm_micros: 20_000_000,
      rev_share_bps: 7000,
    });

    const campaign = createCampaign(db1, {
      advertiser_id: "adv_acme",
      name: "Acme Launch",
      targeting_mode: "CONTEXTUAL",
      allowed_surfaces: ["QuantWave"],
      context_tags: ["fintech"],
      bid_cpm_micros: 50_000_000,
      bid_cpc_paise: 150,
      total_budget_paise: 1000,
      daily_cap_paise: 500,
    });

    // Append-only triggers must reject mutation on ledger tables
    assert.throws(() => {
      db1.prepare("DELETE FROM budget_ledger_entries").run();
    }, /append-only/);

    db1.close();

    // Reopen and verify full persistence
    const db2 = openStore(dbPath);
    const slots = listSlots(db2);
    assert.equal(slots.length, 1);
    assert.equal(slots[0].id, slot.id);

    const persistedCampaign = getCampaign(db2, campaign.id);
    assert.equal(persistedCampaign.total_budget_paise, 1000);
    assert.equal(persistedCampaign.daily_cap_paise, 500);
    db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("2. Publisher slot registry covers QuantWave, QuantGram, QuanTube, QuantChat and rejects invalid surface", () => {
  const db = openStore(":memory:");
  for (const surface of ["QuantWave", "QuantGram", "QuanTube", "QuantChat"]) {
    const slot = registerSlot(db, {
      surface,
      slot_key: `slot-${surface.toLowerCase()}`,
      creator_id: `creator_${surface.toLowerCase()}`,
      format: surface === "QuanTube" ? "video_preroll" : "native",
    });
    assert.equal(slot.surface, surface);
  }
  assert.equal(listSlots(db).length, 4);

  assert.throws(
    () =>
      registerSlot(db, {
        surface: "ExternalAdNet",
        slot_key: "bad",
        creator_id: "c1",
      }),
    (err) => err.code === "INVALID_SURFACE" && err.status === 400,
  );
  db.close();
});

test("3. Integer-only money validation and atomic total/daily pacing cap enforcement", () => {
  const db = openStore(":memory:");

  // Reject floating-point budgets & bids
  for (const badVal of [10.5, -100, 0, Number.NaN, Infinity]) {
    assert.throws(
      () =>
        createCampaign(db, {
          advertiser_id: "adv_1",
          name: "Bad Float",
          bid_cpm_micros: 10_000_000,
          total_budget_paise: badVal,
        }),
      (err) => err.code === "INVALID_INTEGER_AMOUNT" && err.status === 400,
    );
  }

  const slot = registerSlot(db, {
    surface: "QuantGram",
    slot_key: "reel-mid",
    creator_id: "creator_gram",
    rev_share_bps: 7500,
  });

  // Total budget = 300 paise, daily cap = 200 paise, CPC = 100 paise, CPM = 100_000_000 micros (10 paise/imp)
  const cmp = createCampaign(db, {
    advertiser_id: "adv_cap",
    name: "Pacing Cap Campaign",
    targeting_mode: "CONTEXTUAL",
    allowed_surfaces: ["QuantGram"],
    bid_cpm_micros: 100_000_000,
    bid_cpc_paise: 100,
    total_budget_paise: 300,
    daily_cap_paise: 200,
  });

  const day1 = Date.parse("2026-12-10T10:00:00.000Z");

  // Auction 1 -> 1 click = 100 paise (spent today: 100 / 200)
  const a1 = runOpenRtbAuction(
    db,
    { imp: [{ id: "1", slot_id: slot.id }], user: { personalized_ads_consent: false } },
    { tokenSecret: TEST_SECRET, nowMs: day1 },
  );
  const c1 = recordAdEvent(db, {
    eventType: "CLICK",
    token: a1.ext.click_token,
    tokenSecret: TEST_SECRET,
    clientFingerprint: "fp-1",
    ipAddress: "10.0.0.1",
    nowMs: day1 + 100,
  });
  assert.equal(c1.accepted, true);
  assert.equal(c1.gross_paise, 100);
  assert.equal(c1.creator_earning_paise, 75);
  assert.equal(c1.platform_fee_paise, 25);

  // Auction 2 -> 1 click = 100 paise (spent today: 200 / 200 — hits daily cap)
  const a2 = runOpenRtbAuction(
    db,
    { imp: [{ id: "1", slot_id: slot.id }], user: { personalized_ads_consent: false } },
    { tokenSecret: TEST_SECRET, nowMs: day1 + 20_000 },
  );
  const c2 = recordAdEvent(db, {
    eventType: "CLICK",
    token: a2.ext.click_token,
    tokenSecret: TEST_SECRET,
    clientFingerprint: "fp-2",
    ipAddress: "10.0.0.2",
    nowMs: day1 + 20_100,
  });
  assert.equal(c2.accepted, true);

  // Auction 3 on same day -> NO_BID because daily pacing cap (200) is reached
  const a3 = runOpenRtbAuction(
    db,
    { imp: [{ id: "1", slot_id: slot.id }], user: { personalized_ads_consent: false } },
    { tokenSecret: TEST_SECRET, nowMs: day1 + 30_000 },
  );
  assert.equal(a3.seatbid.length, 0);

  // Even if someone tries to redeem a pre-minted token from day1 on day1, daily cap blocks overdraw
  const overCap = recordAdEvent(db, {
    eventType: "IMPRESSION",
    token: a2.ext.impression_token,
    tokenSecret: TEST_SECRET,
    clientFingerprint: "fp-3",
    ipAddress: "10.0.0.3",
    nowMs: day1 + 30_500,
  });
  assert.equal(overCap.accepted, false);
  assert.equal(overCap.verdict, "REJECTED_BUDGET_EXHAUSTED");

  // Day 2 UTC rollover resets daily spend; remaining total budget is 100 paise
  const day2 = Date.parse("2026-12-11T01:00:00.000Z");
  const a4 = runOpenRtbAuction(
    db,
    { imp: [{ id: "1", slot_id: slot.id }], user: { personalized_ads_consent: false } },
    { tokenSecret: TEST_SECRET, nowMs: day2 },
  );
  assert.equal(a4.seatbid.length, 1);
  const c4 = recordAdEvent(db, {
    eventType: "CLICK",
    token: a4.ext.click_token,
    tokenSecret: TEST_SECRET,
    clientFingerprint: "fp-4",
    ipAddress: "10.0.0.4",
    nowMs: day2 + 100,
  });
  assert.equal(c4.accepted, true);

  const finalCmp = getCampaign(db, cmp.id);
  assert.equal(finalCmp.spent_total_paise, 300);
  assert.equal(finalCmp.status, "EXHAUSTED");
  db.close();
});

test("4. Consent-aware OpenRTB auction: personalized wins with consent=true, contextual fallback with consent=false", () => {
  const db = openStore(":memory:");
  const slot = registerSlot(db, {
    surface: "QuanTube",
    slot_key: "watch-preroll",
    creator_id: "creator_tube",
    format: "video_preroll",
    floor_cpm_micros: 15_000_000,
    blocked_categories: ["GAMBLING"],
  });

  // High-bid PERSONALIZED campaign (excluded when consent is false)
  const personalizedCmp = createCampaign(db, {
    advertiser_id: "adv_pers",
    name: "Retargeting High Bid",
    targeting_mode: "PERSONALIZED",
    allowed_surfaces: ["QuanTube"],
    bid_cpm_micros: 120_000_000,
    total_budget_paise: 100_000,
    daily_cap_paise: 50_000,
  });

  // Contextual campaign matching 'tech'
  const contextualTechCmp = createCampaign(db, {
    advertiser_id: "adv_ctx",
    name: "Contextual Cloud Tools",
    targeting_mode: "CONTEXTUAL",
    allowed_surfaces: ["QuanTube"],
    context_tags: ["tech", "coding"],
    bid_cpm_micros: 60_000_000,
    total_budget_paise: 100_000,
    daily_cap_paise: 50_000,
  });

  // Blocked sensitive category campaign (higher bid, must never win)
  createCampaign(db, {
    advertiser_id: "adv_blocked",
    name: "Blocked Gambling",
    targeting_mode: "CONTEXTUAL",
    allowed_surfaces: ["QuanTube"],
    sensitive_category: "GAMBLING",
    bid_cpm_micros: 500_000_000,
    total_budget_paise: 100_000,
    daily_cap_paise: 50_000,
  });

  // A. With personalized_ads_consent: true -> personalized wins at second-price + 1M micros
  const resPers = runOpenRtbAuction(
    db,
    {
      id: "rtb-pers-1",
      imp: [{ id: "1", slot_id: slot.id }],
      user: { id: "usr_secret_123", personalized_ads_consent: true },
      context_tags: ["tech"],
    },
    { tokenSecret: TEST_SECRET },
  );
  assert.equal(resPers.ext.consent_personalized, true);
  assert.equal(resPers.ext.fallback_contextual, false);
  assert.equal(resPers.ext.mode, "PERSONALIZED");
  assert.equal(resPers.seatbid[0].bid[0].cid, personalizedCmp.id);
  assert.equal(resPers.ext.clearing_cpm_micros, 61_000_000); // second price (60M) + 1M increment

  // B. With personalized_ads_consent: false -> contextual-only fallback, user stripped
  const resCtx = runOpenRtbAuction(
    db,
    {
      id: "rtb-ctx-1",
      imp: [{ id: "1", slot_id: slot.id }],
      user: { id: "usr_secret_123", personalized_ads_consent: false },
      regs: { ext: { dpdp: 1 } },
      context_tags: ["tech"],
    },
    { tokenSecret: TEST_SECRET },
  );
  assert.equal(resCtx.ext.consent_personalized, false);
  assert.equal(resCtx.ext.fallback_contextual, true);
  assert.equal(resCtx.ext.cookieless, true);
  assert.equal(resCtx.ext.user_id_stripped, true);
  assert.equal(resCtx.ext.mode, "CONTEXTUAL_ONLY");
  assert.equal(resCtx.seatbid[0].bid[0].cid, contextualTechCmp.id);
  assert.equal(resCtx.ext.clearing_cpm_micros, 60_000_000);

  // C. Non-matching context tags -> NO_BID in contextual fallback
  const resNoMatch = runOpenRtbAuction(
    db,
    {
      id: "rtb-ctx-nomatch",
      imp: [{ id: "1", slot_id: slot.id }],
      user: { personalized_ads_consent: false },
      context_tags: ["gardening"],
    },
    { tokenSecret: TEST_SECRET },
  );
  assert.equal(resNoMatch.seatbid.length, 0);
  assert.equal(resNoMatch.ext.fallback_contextual, true);
  db.close();
});

test("5. Click-fraud & velocity guard rejects invalid signature, token replay, velocity burst, and bots", () => {
  const db = openStore(":memory:");
  const slot = registerSlot(db, {
    surface: "QuantChat",
    slot_key: "moments-card",
    creator_id: "creator_chat",
    rev_share_bps: 8000,
  });

  const cmp = createCampaign(db, {
    advertiser_id: "adv_fraud",
    name: "Fraud Guard Campaign",
    targeting_mode: "CONTEXTUAL",
    allowed_surfaces: ["QuantChat"],
    bid_cpm_micros: 40_000_000,
    bid_cpc_paise: 250,
    total_budget_paise: 50_000,
    daily_cap_paise: 50_000,
  });

  const t0 = Date.parse("2026-12-10T12:00:00.000Z");
  const velocityConfig = {
    windowMs: 10_000,
    maxClicksPerFingerprintWindow: 2,
    maxClicksPerIpWindow: 5,
  };

  const a1 = runOpenRtbAuction(
    db,
    { imp: [{ id: "1", slot_id: slot.id }], user: { personalized_ads_consent: false } },
    { tokenSecret: TEST_SECRET, nowMs: t0 },
  );

  // 1) Tampered signature rejected
  const tamperedToken = `${a1.ext.click_token.slice(0, -4)}AAAA`;
  const badSig = recordAdEvent(db, {
    eventType: "CLICK",
    token: tamperedToken,
    tokenSecret: TEST_SECRET,
    clientFingerprint: "fp-good",
    ipAddress: "198.51.100.1",
    nowMs: t0 + 10,
    velocityConfig,
  });
  assert.equal(badSig.accepted, false);
  assert.equal(badSig.status, 403);
  assert.equal(badSig.verdict, "REJECTED_INVALID_SIGNATURE");
  assert.equal(badSig.creator_earning_paise, 0);

  // 2) Valid click 1 succeeds
  const ok1 = recordAdEvent(db, {
    eventType: "CLICK",
    token: a1.ext.click_token,
    tokenSecret: TEST_SECRET,
    clientFingerprint: "fp-burst",
    ipAddress: "198.51.100.2",
    nowMs: t0 + 20,
    velocityConfig,
  });
  assert.equal(ok1.accepted, true);
  assert.equal(ok1.creator_earning_paise, 200);

  // 3) Duplicate replay of same click token rejected (409)
  const replay = recordAdEvent(db, {
    eventType: "CLICK",
    token: a1.ext.click_token,
    tokenSecret: TEST_SECRET,
    clientFingerprint: "fp-other",
    ipAddress: "198.51.100.99",
    nowMs: t0 + 30,
    velocityConfig,
  });
  assert.equal(replay.accepted, false);
  assert.equal(replay.status, 409);
  assert.equal(replay.verdict, "REJECTED_DUPLICATE_TOKEN");
  assert.equal(replay.creator_earning_paise, 0);

  // 4) Valid click 2 on same fingerprint succeeds (at threshold = 2)
  const a2 = runOpenRtbAuction(
    db,
    { imp: [{ id: "1", slot_id: slot.id }], user: { personalized_ads_consent: false } },
    { tokenSecret: TEST_SECRET, nowMs: t0 + 40 },
  );
  const ok2 = recordAdEvent(db, {
    eventType: "CLICK",
    token: a2.ext.click_token,
    tokenSecret: TEST_SECRET,
    clientFingerprint: "fp-burst",
    ipAddress: "198.51.100.2",
    nowMs: t0 + 50,
    velocityConfig,
  });
  assert.equal(ok2.accepted, true);

  // 5) 3rd click from same fingerprint inside 10s window rejected as REJECTED_VELOCITY_BURST (429)
  const a3 = runOpenRtbAuction(
    db,
    { imp: [{ id: "1", slot_id: slot.id }], user: { personalized_ads_consent: false } },
    { tokenSecret: TEST_SECRET, nowMs: t0 + 60 },
  );
  const burst = recordAdEvent(db, {
    eventType: "CLICK",
    token: a3.ext.click_token,
    tokenSecret: TEST_SECRET,
    clientFingerprint: "fp-burst",
    ipAddress: "198.51.100.2",
    nowMs: t0 + 70,
    velocityConfig,
  });
  assert.equal(burst.accepted, false);
  assert.equal(burst.status, 429);
  assert.equal(burst.verdict, "REJECTED_VELOCITY_BURST");
  assert.equal(burst.creator_earning_paise, 0);

  // 6) Bot User-Agent signature rejected
  const botClick = recordAdEvent(db, {
    eventType: "CLICK",
    token: a3.ext.click_token,
    tokenSecret: TEST_SECRET,
    clientFingerprint: "fp-bot-unique",
    ipAddress: "198.51.100.77",
    userAgent: "curl/8.5.0",
    nowMs: t0 + 80,
    velocityConfig,
  });
  assert.equal(botClick.accepted, false);
  assert.equal(botClick.status, 429);
  assert.equal(botClick.verdict, "REJECTED_VELOCITY_BURST");

  // Only the 2 legitimate clicks were billed (2 * 250 = 500 paise)
  const afterCmp = getCampaign(db, cmp.id);
  assert.equal(afterCmp.spent_total_paise, 500);
  const earningsSum = db
    .prepare("SELECT COALESCE(SUM(creator_earning_paise), 0) AS total FROM creator_earnings_ledger")
    .get().total;
  assert.equal(earningsSum, 400); // 2 * 200 paise (80% of 500)
  db.close();
});

test("6. Audited idempotent QuantPay payout batches + conflict & double-settlement prevention", () => {
  const db = openStore(":memory:");
  const slot1 = registerSlot(db, {
    surface: "QuantWave",
    slot_key: "w-1",
    creator_id: "creator_alpha",
    rev_share_bps: 7000,
  });
  const slot2 = registerSlot(db, {
    surface: "QuanTube",
    slot_key: "t-1",
    creator_id: "creator_beta",
    rev_share_bps: 7000,
  });

  createCampaign(db, {
    advertiser_id: "adv_pay",
    name: "Payout Test",
    targeting_mode: "CONTEXTUAL",
    allowed_surfaces: ["QuantWave", "QuanTube"],
    bid_cpm_micros: 100_000_000, // 10 paise/imp
    bid_cpc_paise: 1000,
    total_budget_paise: 100_000,
    daily_cap_paise: 100_000,
  });

  const baseMs = Date.parse("2026-12-10T12:00:00.000Z");

  // Creator Alpha: 1 impression (10p) + 1 click (1000p) => gross 1010p, 70% = 7p + 700p = 707p
  const aAlpha = runOpenRtbAuction(
    db,
    { imp: [{ id: "1", slot_id: slot1.id }], user: { personalized_ads_consent: false } },
    { tokenSecret: TEST_SECRET, nowMs: baseMs },
  );
  recordAdEvent(db, {
    eventType: "IMPRESSION",
    token: aAlpha.ext.impression_token,
    tokenSecret: TEST_SECRET,
    clientFingerprint: "fp-a1",
    ipAddress: "203.0.113.1",
    nowMs: baseMs + 10,
  });
  recordAdEvent(db, {
    eventType: "CLICK",
    token: aAlpha.ext.click_token,
    tokenSecret: TEST_SECRET,
    clientFingerprint: "fp-a1",
    ipAddress: "203.0.113.1",
    nowMs: baseMs + 20,
  });

  // Creator Beta: 1 click (1000p) => gross 1000p, 70% = 700p
  const aBeta = runOpenRtbAuction(
    db,
    { imp: [{ id: "1", slot_id: slot2.id }], user: { personalized_ads_consent: false } },
    { tokenSecret: TEST_SECRET, nowMs: baseMs + 30 },
  );
  recordAdEvent(db, {
    eventType: "CLICK",
    token: aBeta.ext.click_token,
    tokenSecret: TEST_SECRET,
    clientFingerprint: "fp-b1",
    ipAddress: "203.0.113.2",
    nowMs: baseMs + 40,
  });

  const periodStart = "2026-12-10T00:00:00.000Z";
  const periodEnd = "2026-12-10T23:59:59.999Z";

  // First payout batch with 10% TDS (1000 bps)
  const first = generatePayoutBatch(db, {
    idempotencyKey: "batch-2026-12-10-run1",
    periodStart,
    periodEnd,
    tdsBps: 1000,
  });
  assert.equal(first.idempotentReplay, false);
  assert.equal(first.batch.payload.quantpay_contract, "quant.pay.payout.batch.v1");
  assert.equal(first.batch.payload.requires_dual_approval, true);
  assert.equal(first.batch.total_gross_paise, 2010);
  assert.equal(first.batch.total_creator_payout_paise, 1407);
  // Alpha: 707 * 10% = 70 tds, 637 net; Beta: 700 * 10% = 70 tds, 630 net => total tds 140, net 1267
  assert.equal(first.batch.total_tds_paise, 140);
  assert.equal(first.batch.total_net_paise, 1267);
  assert.equal(first.batch.item_count, 3);
  assert.match(first.batch.payload_sha256, /^[0-9a-f]{64}$/);

  // Exact Idempotency-Key replay returns identical batch without creating duplicate items
  const replay = generatePayoutBatch(db, {
    idempotencyKey: "batch-2026-12-10-run1",
    periodStart,
    periodEnd,
    tdsBps: 1000,
  });
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.batch.id, first.batch.id);
  assert.equal(replay.batch.payload_sha256, first.batch.payload_sha256);

  // Conflicting payload on same Idempotency-Key throws 409 IDEMPOTENCY_CONFLICT
  assert.throws(
    () =>
      generatePayoutBatch(db, {
        idempotencyKey: "batch-2026-12-10-run1",
        periodStart,
        periodEnd,
        tdsBps: 500,
      }),
    (err) => err.code === "IDEMPOTENCY_CONFLICT" && err.status === 409,
  );

  // New Idempotency-Key for same period has 0 unsettled rows (zero double-payout)
  const second = generatePayoutBatch(db, {
    idempotencyKey: "batch-2026-12-10-run2",
    periodStart,
    periodEnd,
    tdsBps: 1000,
  });
  assert.equal(second.idempotentReplay, false);
  assert.equal(second.batch.item_count, 0);
  assert.equal(second.batch.total_net_paise, 0);
  db.close();
});

test("7. HTTP server end-to-end flow + Postgres DDL integer money verification", async () => {
  const ddl = readFileSync(join(REPO_ROOT, "db/001_ads_schema.sql"), "utf8");
  assert.match(ddl, /CREATE SCHEMA IF NOT EXISTS quant_ads/);
  assert.equal(/\b(FLOAT|DOUBLE|REAL|NUMERIC|DECIMAL)\b/i.test(ddl), false);

  const { dir, dbPath } = makeTempDbPath();
  const app = createAdsExchangeServer({ dbPath, tokenSecret: TEST_SECRET });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${baseUrl}/healthz`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.sqlite_journal_mode.toLowerCase(), "wal");

    const slotRes = await fetch(`${baseUrl}/v1/slots`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        surface: "QuantWave",
        slot_key: "e2e-banner",
        creator_id: "creator_e2e",
        format: "banner",
        rev_share_bps: 7000,
      }),
    }).then((r) => r.json());
    assert.ok(slotRes.slot.id);

    const cmpRes = await fetch(`${baseUrl}/v1/campaigns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        advertiser_id: "adv_e2e",
        name: "E2E Contextual",
        targeting_mode: "CONTEXTUAL",
        allowed_surfaces: ["QuantWave"],
        context_tags: ["ai"],
        bid_cpm_micros: 50_000_000,
        bid_cpc_paise: 200,
        total_budget_paise: 10_000,
        daily_cap_paise: 5_000,
      }),
    }).then((r) => r.json());
    assert.ok(cmpRes.campaign.id);

    const auction = await fetch(`${baseUrl}/v1/openrtb2/auction`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        imp: [{ id: "1", slot_id: slotRes.slot.id }],
        user: { personalized_ads_consent: false },
        context_tags: ["ai"],
      }),
    }).then((r) => r.json());
    assert.equal(auction.ext.fallback_contextual, true);
    assert.equal(auction.seatbid.length, 1);

    const impRes = await fetch(`${baseUrl}/v1/events/impression`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: auction.ext.impression_token,
        client_fingerprint: "e2e-fp-1",
      }),
    });
    assert.equal(impRes.status, 201);

    const clkRes = await fetch(`${baseUrl}/v1/events/click`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: auction.ext.click_token,
        client_fingerprint: "e2e-fp-1",
      }),
    });
    assert.equal(clkRes.status, 201);

    // Replay same click token -> HTTP 409
    const clkReplay = await fetch(`${baseUrl}/v1/events/click`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: auction.ext.click_token,
        client_fingerprint: "e2e-fp-2",
      }),
    });
    assert.equal(clkReplay.status, 409);

    // Generate payout batch via HTTP + Idempotency-Key header
    const payoutRes1 = await fetch(`${baseUrl}/v1/payouts/batches`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": "e2e-batch-1",
      },
      body: JSON.stringify({
        period_start: "2020-01-01T00:00:00.000Z",
        period_end: "2030-01-01T00:00:00.000Z",
        tds_bps: 1000,
      }),
    });
    assert.equal(payoutRes1.status, 201);
    const p1Body = await payoutRes1.json();
    assert.equal(p1Body.idempotent_replay, false);
    assert.equal(p1Body.batch.total_gross_paise, 205); // 5p imp + 200p click

    // Replay same HTTP payout request
    const payoutRes2 = await fetch(`${baseUrl}/v1/payouts/batches`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": "e2e-batch-1",
      },
      body: JSON.stringify({
        period_start: "2020-01-01T00:00:00.000Z",
        period_end: "2030-01-01T00:00:00.000Z",
        tds_bps: 1000,
      }),
    });
    assert.equal(payoutRes2.status, 200);
    assert.equal(payoutRes2.headers.get("idempotency-replayed"), "true");
    const p2Body = await payoutRes2.json();
    assert.equal(p2Body.batch.id, p1Body.batch.id);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
