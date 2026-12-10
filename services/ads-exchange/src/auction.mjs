/**
 * OpenRTB 2.x-Compatible Consent-Aware Auction Engine.
 *
 * - Enforces GDPR / TCFv2.2 / India DPDP / COPPA / personalized_ads_consent signals.
 * - Automatically falls back to cookieless CONTEXTUAL_ONLY mode when personalized
 *   consent is false, missing, or denied.
 * - Cleans winning bid selection via second-price + floor clearing in integer micros/paise.
 */

import { randomUUID } from "node:crypto";
import { computeImpressionPaise } from "./money.mjs";
import { getSlot, hasRemainingPacingCapacity, listCampaigns } from "./registry.mjs";
import { nowIso, utcDay, withTransaction } from "./store.mjs";
import { sha256Hex, signAdToken } from "./tokens.mjs";

export function evaluateConsent(bidRequest) {
  const user = bidRequest?.user || {};
  const regsExt = bidRequest?.regs?.ext || {};

  if (regsExt.coppa === 1) {
    return {
      personalizedAllowed: false,
      fallbackContextual: true,
      mode: "CONTEXTUAL_ONLY",
      reason: "COPPA_CONTEXTUAL_ONLY",
    };
  }

  const rawConsent = typeof user.consent === "string" ? user.consent.toUpperCase().trim() : "";
  if (rawConsent === "DENY" || rawConsent === "REJECT" || rawConsent === "NO") {
    return {
      personalizedAllowed: false,
      fallbackContextual: true,
      mode: "CONTEXTUAL_ONLY",
      reason: "CONSENT_STRING_DENIED",
    };
  }

  if (user.personalized_ads_consent === false) {
    return {
      personalizedAllowed: false,
      fallbackContextual: true,
      mode: "CONTEXTUAL_ONLY",
      reason: "PERSONALIZED_CONSENT_FALSE",
    };
  }

  if (regsExt.dpdp === 1 && user.dpdp_consent !== true && user.personalized_ads_consent !== true) {
    return {
      personalizedAllowed: false,
      fallbackContextual: true,
      mode: "CONTEXTUAL_ONLY",
      reason: "DPDP_CONSENT_DENIED",
    };
  }

  if (regsExt.gdpr === 1 && user.personalized_ads_consent !== true && rawConsent !== "GRANTED") {
    return {
      personalizedAllowed: false,
      fallbackContextual: true,
      mode: "CONTEXTUAL_ONLY",
      reason: "GDPR_CONSENT_MISSING",
    };
  }

  if (user.personalized_ads_consent === true || rawConsent === "GRANTED") {
    return {
      personalizedAllowed: true,
      fallbackContextual: false,
      mode: "PERSONALIZED",
      reason: "PERSONALIZED_CONSENT_GRANTED",
    };
  }

  // Fail-closed privacy default: contextual-only when consent is unspecified.
  return {
    personalizedAllowed: false,
    fallbackContextual: true,
    mode: "CONTEXTUAL_ONLY",
    reason: "CONSENT_UNSPECIFIED_CONTEXTUAL_FALLBACK",
  };
}

function extractContextTags(bidRequest) {
  const tags = new Set();
  const candidates = [
    ...(Array.isArray(bidRequest?.context_tags) ? bidRequest.context_tags : []),
    ...(Array.isArray(bidRequest?.site?.content?.keywords) ? bidRequest.site.content.keywords : []),
    ...(Array.isArray(bidRequest?.app?.content?.keywords) ? bidRequest.app.content.keywords : []),
  ];
  for (const tag of candidates) {
    const norm = String(tag).toLowerCase().trim();
    if (norm) tags.add(norm);
  }
  return [...tags];
}

function matchesContextTags(campaignTags, requestTags) {
  if (!Array.isArray(campaignTags) || campaignTags.length === 0) {
    return true;
  }
  if (!Array.isArray(requestTags) || requestTags.length === 0) {
    return false;
  }
  const reqSet = new Set(requestTags);
  return campaignTags.some((tag) => reqSet.has(tag));
}

export function runOpenRtbAuction(
  db,
  bidRequest,
  { tokenSecret, nowMs = Date.now(), tokenTtlMs = 15 * 60 * 1000 } = {},
) {
  if (!tokenSecret) {
    throw Object.assign(new Error("tokenSecret is required for auction token signing"), {
      status: 500,
      code: "MISSING_TOKEN_SECRET",
    });
  }

  const imp = Array.isArray(bidRequest?.imp) && bidRequest.imp.length > 0 ? bidRequest.imp[0] : null;
  const slotId = imp?.slot_id || imp?.tagid || bidRequest?.slot_id;
  if (!slotId) {
    throw Object.assign(new Error("OpenRTB imp[0].slot_id (or slot_id) is required"), {
      status: 400,
      code: "MISSING_SLOT_ID",
    });
  }

  const slot = getSlot(db, slotId);
  if (!slot) {
    throw Object.assign(new Error(`Publisher slot ${slotId} not found`), {
      status: 404,
      code: "SLOT_NOT_FOUND",
    });
  }
  if (slot.status !== "ACTIVE") {
    throw Object.assign(new Error(`Publisher slot ${slotId} is ${slot.status}`), {
      status: 409,
      code: "SLOT_INACTIVE",
    });
  }

  const requestId = String(bidRequest?.id || `req_${randomUUID()}`);
  const impId = String(imp?.id || "1");
  const impFloor =
    typeof imp?.bidfloor_cpm_micros === "number" && Number.isSafeInteger(imp.bidfloor_cpm_micros)
      ? Math.max(0, imp.bidfloor_cpm_micros)
      : 0;
  const effectiveFloorMicros = Math.max(slot.floor_cpm_micros, impFloor);

  const consent = evaluateConsent(bidRequest);
  const requestTags = extractContextTags(bidRequest);
  const createdAt = new Date(nowMs).toISOString();
  const currentDay = utcDay(createdAt);

  const activeCampaigns = listCampaigns(db, { status: "ACTIVE" });
  const blockedSet = new Set(slot.blocked_categories);

  const eligible = activeCampaigns.filter((campaign) => {
    if (!campaign.allowed_surfaces.includes(slot.surface)) return false;
    if (campaign.sensitive_category !== "NONE" && blockedSet.has(campaign.sensitive_category)) {
      return false;
    }
    if (!consent.personalizedAllowed && campaign.targeting_mode !== "CONTEXTUAL") {
      return false;
    }
    if (campaign.targeting_mode === "CONTEXTUAL" && !matchesContextTags(campaign.context_tags, requestTags)) {
      return false;
    }
    if (campaign.bid_cpm_micros < effectiveFloorMicros) {
      return false;
    }
    const minImpPaise = computeImpressionPaise(Math.max(effectiveFloorMicros, campaign.bid_cpm_micros));
    if (!hasRemainingPacingCapacity(campaign, minImpPaise, currentDay)) {
      return false;
    }
    return true;
  });

  eligible.sort((a, b) => {
    if (b.bid_cpm_micros !== a.bid_cpm_micros) {
      return b.bid_cpm_micros - a.bid_cpm_micros;
    }
    if (a.created_at !== b.created_at) {
      return a.created_at < b.created_at ? -1 : 1;
    }
    return a.id < b.id ? -1 : 1;
  });

  const auctionId = `auc_${randomUUID()}`;

  if (eligible.length === 0) {
    withTransaction(db, () => {
      db.prepare(
        `INSERT INTO auction_decisions (
          id, request_id, slot_id, surface, creator_id, winning_campaign_id,
          bid_cpm_micros, clearing_cpm_micros, clearing_paise, consent_personalized,
          fallback_contextual, consent_reason, context_tags_json,
          impression_token_hash, click_token_hash, status, created_at
        ) VALUES (?, ?, ?, ?, ?, NULL, 0, 0, 0, ?, ?, ?, ?, NULL, NULL, 'NO_BID', ?)`,
      ).run(
        auctionId,
        requestId,
        slot.id,
        slot.surface,
        slot.creator_id,
        consent.personalizedAllowed ? 1 : 0,
        consent.fallbackContextual ? 1 : 0,
        consent.reason,
        JSON.stringify(requestTags),
        createdAt,
      );
    });

    return {
      id: requestId,
      bidid: auctionId,
      cur: "INR",
      nbr: 0,
      seatbid: [],
      ext: {
        auction_id: auctionId,
        surface: slot.surface,
        slot_id: slot.id,
        mode: consent.mode,
        consent_personalized: consent.personalizedAllowed,
        fallback_contextual: consent.fallbackContextual,
        consent_reason: consent.reason,
        cookieless: !consent.personalizedAllowed,
        user_id_stripped: !consent.personalizedAllowed,
      },
    };
  }

  const winner = eligible[0];
  const second = eligible[1] || null;
  const clearingCpmMicros = second
    ? Math.min(winner.bid_cpm_micros, Math.max(effectiveFloorMicros, second.bid_cpm_micros + 1_000_000))
    : Math.max(effectiveFloorMicros, winner.bid_cpm_micros);

  const clearingPaise = computeImpressionPaise(clearingCpmMicros);
  const expiresAtMs = nowMs + tokenTtlMs;

  const impressionToken = signAdToken(
    {
      jti: `imp_${randomUUID()}`,
      eventType: "IMPRESSION",
      auctionId,
      campaignId: winner.id,
      slotId: slot.id,
      creatorId: slot.creator_id,
      surface: slot.surface,
      clearingCpmMicros,
      impressionPaise: clearingPaise,
      issuedAtMs: nowMs,
      expiresAtMs,
    },
    tokenSecret,
  );

  const clickToken = signAdToken(
    {
      jti: `clk_${randomUUID()}`,
      eventType: "CLICK",
      auctionId,
      campaignId: winner.id,
      slotId: slot.id,
      creatorId: slot.creator_id,
      surface: slot.surface,
      clearingCpmMicros,
      clickPaise: winner.bid_cpc_paise,
      issuedAtMs: nowMs,
      expiresAtMs,
    },
    tokenSecret,
  );

  withTransaction(db, () => {
    db.prepare(
      `INSERT INTO auction_decisions (
        id, request_id, slot_id, surface, creator_id, winning_campaign_id,
        bid_cpm_micros, clearing_cpm_micros, clearing_paise, consent_personalized,
        fallback_contextual, consent_reason, context_tags_json,
        impression_token_hash, click_token_hash, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'FILLED', ?)`,
    ).run(
      auctionId,
      requestId,
      slot.id,
      slot.surface,
      slot.creator_id,
      winner.id,
      winner.bid_cpm_micros,
      clearingCpmMicros,
      clearingPaise,
      consent.personalizedAllowed ? 1 : 0,
      consent.fallbackContextual ? 1 : 0,
      consent.reason,
      JSON.stringify(requestTags),
      sha256Hex(impressionToken),
      sha256Hex(clickToken),
      createdAt,
    );
  });

  return {
    id: requestId,
    bidid: auctionId,
    cur: "INR",
    seatbid: [
      {
        seat: "quant-ads-exchange",
        bid: [
          {
            id: `bid_${auctionId}`,
            impid: impId,
            price_micros: clearingCpmMicros,
            price_paise_per_imp: clearingPaise,
            crid: winner.creative?.id || winner.id,
            cid: winner.id,
            adomain: winner.creative?.adomain || ["advertiser.quantrinity.in"],
            cat: winner.sensitive_category === "NONE" ? [] : [winner.sensitive_category],
            adm: winner.creative?.adm || `<div>${winner.name}</div>`,
            ext: {
              targeting_mode: winner.targeting_mode,
              surface: slot.surface,
              slot_id: slot.id,
              creator_id: slot.creator_id,
            },
          },
        ],
      },
    ],
    ext: {
      auction_id: auctionId,
      surface: slot.surface,
      slot_id: slot.id,
      mode: consent.mode,
      consent_personalized: consent.personalizedAllowed,
      fallback_contextual: consent.fallbackContextual,
      consent_reason: consent.reason,
      cookieless: !consent.personalizedAllowed,
      user_id_stripped: !consent.personalizedAllowed,
      clearing_cpm_micros: clearingCpmMicros,
      clearing_paise: clearingPaise,
      impression_token: impressionToken,
      click_token: clickToken,
      eligible_bid_count: eligible.length,
    },
  };
}
