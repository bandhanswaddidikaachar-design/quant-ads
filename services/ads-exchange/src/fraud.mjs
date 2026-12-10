/**
 * Click-Fraud & Impression Velocity Guard.
 *
 * Validates before crediting publisher/creator earnings or debiting advertiser budget:
 *   1. Cryptographic HMAC-SHA256 token signature + expiration
 *   2. Duplicate token replay protection
 *   3. Bot User-Agent signature & sliding-window velocity burst guard
 *   4. Atomic campaign total & daily pacing budget deduction
 */

import { randomUUID } from "node:crypto";
import { splitCreatorRevenue } from "./money.mjs";
import { debitCampaignBudgetInTx, getCampaign, getSlot } from "./registry.mjs";
import { utcDay, withTransaction } from "./store.mjs";
import { sha256Hex, verifyAdToken } from "./tokens.mjs";

const DEFAULT_VELOCITY = {
  windowMs: 10_000,
  maxClicksPerFingerprintWindow: 2,
  maxImpressionsPerFingerprintWindow: 5,
  maxClicksPerIpWindow: 5,
  maxImpressionsPerIpWindow: 15,
};

const BOT_UA_PATTERN = /(bot|crawler|spider|headless|curl|wget|python-requests|scrapy|phantomjs|selenium)/i;

function recordRejectedAuditIfResolvable(
  db,
  { claims, eventType, tokenHash, fpHash, ipHash, signatureValid, verdict, reason, nowMs, createdAt },
) {
  if (!claims?.auctionId || !claims?.campaignId || !claims?.slotId || !claims?.creatorId) {
    return null;
  }
  const auctionExists = db
    .prepare("SELECT id FROM auction_decisions WHERE id = ?")
    .get(claims.auctionId);
  if (!auctionExists) return null;

  const eventId = `evt_${randomUUID()}`;
  db.prepare(
    `INSERT INTO ad_events (
      id, auction_id, campaign_id, slot_id, creator_id, event_type, token_hash,
      client_fingerprint_hash, ip_hash, signature_valid, fraud_verdict, fraud_reason,
      gross_paise, creator_earning_paise, platform_fee_paise, occurred_at_ms, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)`,
  ).run(
    eventId,
    claims.auctionId,
    claims.campaignId,
    claims.slotId,
    claims.creatorId,
    eventType,
    tokenHash,
    fpHash,
    ipHash,
    signatureValid ? 1 : 0,
    verdict,
    reason,
    nowMs,
    createdAt,
  );
  return eventId;
}

export function recordAdEvent(
  db,
  {
    eventType,
    token,
    tokenSecret,
    clientFingerprint = "anon-fp",
    ipAddress = "127.0.0.1",
    userAgent = "QuantApp/1.0",
    nowMs = Date.now(),
    velocityConfig = {},
  },
) {
  if (eventType !== "IMPRESSION" && eventType !== "CLICK") {
    throw Object.assign(new Error(`Invalid ad eventType "${eventType}"`), {
      status: 400,
      code: "INVALID_EVENT_TYPE",
    });
  }

  const cfg = { ...DEFAULT_VELOCITY, ...velocityConfig };
  const createdAt = new Date(nowMs).toISOString();
  const currentDay = utcDay(createdAt);
  const fpHash = sha256Hex(clientFingerprint);
  const ipHash = sha256Hex(ipAddress);
  const tokenHash = sha256Hex(token || "");

  const verified = verifyAdToken(token, tokenSecret, { expectedType: eventType, nowMs });
  if (!verified.valid) {
    let auditEventId = null;
    if (verified.claims) {
      withTransaction(db, () => {
        auditEventId = recordRejectedAuditIfResolvable(db, {
          claims: verified.claims,
          eventType,
          tokenHash,
          fpHash,
          ipHash,
          signatureValid: false,
          verdict: "REJECTED_INVALID_SIGNATURE",
          reason: verified.reason,
          nowMs,
          createdAt,
        });
      });
    }
    return {
      accepted: false,
      status: 403,
      verdict: "REJECTED_INVALID_SIGNATURE",
      reason: verified.reason,
      event_id: auditEventId,
      gross_paise: 0,
      creator_earning_paise: 0,
    };
  }

  const { claims } = verified;

  return withTransaction(db, () => {
    // 1. Duplicate token replay guard
    const dup = db
      .prepare(
        `SELECT id FROM ad_events
         WHERE event_type = ? AND token_hash = ? AND fraud_verdict = 'VERIFIED'
         LIMIT 1`,
      )
      .get(eventType, tokenHash);

    if (dup) {
      const eventId = recordRejectedAuditIfResolvable(db, {
        claims,
        eventType,
        tokenHash,
        fpHash,
        ipHash,
        signatureValid: true,
        verdict: "REJECTED_DUPLICATE_TOKEN",
        reason: `DUPLICATE_TOKEN_OF_${dup.id}`,
        nowMs,
        createdAt,
      });
      return {
        accepted: false,
        status: 409,
        verdict: "REJECTED_DUPLICATE_TOKEN",
        reason: "Duplicate token replay rejected",
        event_id: eventId,
        gross_paise: 0,
        creator_earning_paise: 0,
      };
    }

    // 2. Bot User-Agent signature check
    if (BOT_UA_PATTERN.test(String(userAgent || ""))) {
      const eventId = recordRejectedAuditIfResolvable(db, {
        claims,
        eventType,
        tokenHash,
        fpHash,
        ipHash,
        signatureValid: true,
        verdict: "REJECTED_VELOCITY_BURST",
        reason: "BOT_USER_AGENT_SIGNATURE",
        nowMs,
        createdAt,
      });
      return {
        accepted: false,
        status: 429,
        verdict: "REJECTED_VELOCITY_BURST",
        reason: "Automated bot user-agent rejected",
        event_id: eventId,
        gross_paise: 0,
        creator_earning_paise: 0,
      };
    }

    // 3. Sliding-window fingerprint & IP velocity check
    const windowStartMs = nowMs - cfg.windowMs;
    const fpCount = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM ad_events
         WHERE event_type = ? AND client_fingerprint_hash = ? AND occurred_at_ms >= ? AND fraud_verdict = 'VERIFIED'`,
      )
      .get(eventType, fpHash, windowStartMs).cnt;

    const ipCount = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM ad_events
         WHERE event_type = ? AND ip_hash = ? AND occurred_at_ms >= ? AND fraud_verdict = 'VERIFIED'`,
      )
      .get(eventType, ipHash, windowStartMs).cnt;

    const maxFp =
      eventType === "CLICK"
        ? cfg.maxClicksPerFingerprintWindow
        : cfg.maxImpressionsPerFingerprintWindow;
    const maxIp =
      eventType === "CLICK" ? cfg.maxClicksPerIpWindow : cfg.maxImpressionsPerIpWindow;

    if (fpCount >= maxFp || ipCount >= maxIp) {
      const eventId = recordRejectedAuditIfResolvable(db, {
        claims,
        eventType,
        tokenHash,
        fpHash,
        ipHash,
        signatureValid: true,
        verdict: "REJECTED_VELOCITY_BURST",
        reason: fpCount >= maxFp ? "FINGERPRINT_VELOCITY_BURST" : "IP_VELOCITY_BURST",
        nowMs,
        createdAt,
      });
      return {
        accepted: false,
        status: 429,
        verdict: "REJECTED_VELOCITY_BURST",
        reason: "Velocity burst threshold exceeded",
        event_id: eventId,
        gross_paise: 0,
        creator_earning_paise: 0,
      };
    }

    const campaign = getCampaign(db, claims.campaignId);
    const slot = getSlot(db, claims.slotId);
    if (!campaign || !slot) {
      throw Object.assign(new Error("Auction references missing campaign or slot"), {
        status: 404,
        code: "AUCTION_TARGET_MISSING",
      });
    }

    const grossPaise =
      eventType === "IMPRESSION"
        ? claims.impressionPaise
        : claims.clickPaise > 0
          ? claims.clickPaise
          : campaign.bid_cpc_paise;

    if (grossPaise > 0) {
      const debit = debitCampaignBudgetInTx(db, {
        campaignId: campaign.id,
        debitPaise: grossPaise,
        eventType: eventType === "IMPRESSION" ? "IMPRESSION_DEBIT" : "CLICK_DEBIT",
        auctionId: claims.auctionId,
        tokenId: claims.jti,
        currentDay,
        now: createdAt,
      });

      if (!debit.ok) {
        const eventId = recordRejectedAuditIfResolvable(db, {
          claims,
          eventType,
          tokenHash,
          fpHash,
          ipHash,
          signatureValid: true,
          verdict: "REJECTED_BUDGET_EXHAUSTED",
          reason: debit.reason,
          nowMs,
          createdAt,
        });
        return {
          accepted: false,
          status: 402,
          verdict: "REJECTED_BUDGET_EXHAUSTED",
          reason: debit.reason,
          event_id: eventId,
          gross_paise: 0,
          creator_earning_paise: 0,
        };
      }
    }

    const split =
      grossPaise > 0
        ? splitCreatorRevenue(grossPaise, slot.rev_share_bps)
        : { grossPaise: 0, creatorEarningPaise: 0, platformFeePaise: 0 };

    const eventId = `evt_${randomUUID()}`;
    db.prepare(
      `INSERT INTO ad_events (
        id, auction_id, campaign_id, slot_id, creator_id, event_type, token_hash,
        client_fingerprint_hash, ip_hash, signature_valid, fraud_verdict, fraud_reason,
        gross_paise, creator_earning_paise, platform_fee_paise, occurred_at_ms, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'VERIFIED', '', ?, ?, ?, ?, ?)`,
    ).run(
      eventId,
      claims.auctionId,
      campaign.id,
      slot.id,
      slot.creator_id,
      eventType,
      tokenHash,
      fpHash,
      ipHash,
      split.grossPaise,
      split.creatorEarningPaise,
      split.platformFeePaise,
      nowMs,
      createdAt,
    );

    let earningId = null;
    if (split.grossPaise > 0) {
      earningId = `ern_${randomUUID()}`;
      db.prepare(
        `INSERT INTO creator_earnings_ledger (
          id, creator_id, ad_event_id, campaign_id, surface,
          gross_paise, creator_earning_paise, platform_fee_paise, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        earningId,
        slot.creator_id,
        eventId,
        campaign.id,
        slot.surface,
        split.grossPaise,
        split.creatorEarningPaise,
        split.platformFeePaise,
        createdAt,
      );
    }

    return {
      accepted: true,
      status: 201,
      verdict: "VERIFIED",
      event_id: eventId,
      earning_id: earningId,
      campaign_id: campaign.id,
      slot_id: slot.id,
      creator_id: slot.creator_id,
      surface: slot.surface,
      gross_paise: split.grossPaise,
      creator_earning_paise: split.creatorEarningPaise,
      platform_fee_paise: split.platformFeePaise,
    };
  });
}

export function listFraudEvents(db, { verdict } = {}) {
  if (verdict) {
    return db
      .prepare("SELECT * FROM ad_events WHERE fraud_verdict = ? ORDER BY seq ASC")
      .all(verdict);
  }
  return db.prepare("SELECT * FROM ad_events ORDER BY seq ASC").all();
}
