/**
 * Publisher Slot Registry & Advertiser Campaign / Integer Budget Ledger.
 *
 * Supported Publisher Surfaces:
 *   - QuantWave
 *   - QuantGram
 *   - QuanTube
 *   - QuantChat
 */

import { randomUUID } from "node:crypto";
import {
  assertBasisPoints,
  assertNonNegativeInt,
  assertPositiveInt,
} from "./money.mjs";
import { nowIso, utcDay, withTransaction } from "./store.mjs";

export const VALID_SURFACES = new Set(["QuantWave", "QuantGram", "QuanTube", "QuantChat"]);
export const VALID_FORMATS = new Set(["banner", "native", "video_preroll", "sponsored_card"]);
export const VALID_TARGETING_MODES = new Set(["PERSONALIZED", "CONTEXTUAL"]);

function parseJsonArray(raw, fallback = []) {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function hydrateSlot(row) {
  if (!row) return null;
  return {
    id: row.id,
    surface: row.surface,
    slot_key: row.slot_key,
    creator_id: row.creator_id,
    format: row.format,
    floor_cpm_micros: row.floor_cpm_micros,
    rev_share_bps: row.rev_share_bps,
    blocked_categories: parseJsonArray(row.blocked_categories_json),
    status: row.status,
    created_at: row.created_at,
  };
}

function hydrateCampaign(row) {
  if (!row) return null;
  return {
    id: row.id,
    advertiser_id: row.advertiser_id,
    name: row.name,
    status: row.status,
    targeting_mode: row.targeting_mode,
    allowed_surfaces: parseJsonArray(row.allowed_surfaces_json),
    context_tags: parseJsonArray(row.context_tags_json),
    sensitive_category: row.sensitive_category,
    bid_cpm_micros: row.bid_cpm_micros,
    bid_cpc_paise: row.bid_cpc_paise,
    total_budget_paise: row.total_budget_paise,
    daily_cap_paise: row.daily_cap_paise,
    spent_total_paise: row.spent_total_paise,
    spent_today_paise: row.spent_today_paise,
    remaining_total_paise: row.total_budget_paise - row.spent_total_paise,
    remaining_today_paise: row.daily_cap_paise - row.spent_today_paise,
    spend_day: row.spend_day,
    creative: JSON.parse(row.creative_json || "{}"),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function registerSlot(db, input) {
  const surface = String(input?.surface || "").trim();
  if (!VALID_SURFACES.has(surface)) {
    throw Object.assign(
      new Error(`Invalid surface "${surface}". Allowed: ${[...VALID_SURFACES].join(", ")}`),
      { status: 400, code: "INVALID_SURFACE" },
    );
  }

  const slotKey = String(input?.slot_key || "").trim();
  const creatorId = String(input?.creator_id || "").trim();
  if (!slotKey || !creatorId) {
    throw Object.assign(new Error("slot_key and creator_id are required"), {
      status: 400,
      code: "INVALID_SLOT",
    });
  }

  const format = String(input?.format || "native").trim();
  if (!VALID_FORMATS.has(format)) {
    throw Object.assign(new Error(`Invalid slot format "${format}"`), {
      status: 400,
      code: "INVALID_SLOT_FORMAT",
    });
  }

  const floorCpmMicros =
    input?.floor_cpm_micros === undefined
      ? 0
      : assertNonNegativeInt(input.floor_cpm_micros, "floor_cpm_micros");
  const revShareBps =
    input?.rev_share_bps === undefined
      ? 7000
      : assertBasisPoints(input.rev_share_bps, "rev_share_bps", 10_000);

  const blockedCategories = Array.isArray(input?.blocked_categories)
    ? input.blocked_categories.map((c) => String(c).toUpperCase())
    : [];

  const id = input?.id ? String(input.id) : `slot_${randomUUID()}`;
  const createdAt = nowIso();

  try {
    db.prepare(
      `INSERT INTO publisher_slots (
        id, surface, slot_key, creator_id, format, floor_cpm_micros, rev_share_bps,
        blocked_categories_json, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`,
    ).run(
      id,
      surface,
      slotKey,
      creatorId,
      format,
      floorCpmMicros,
      revShareBps,
      JSON.stringify(blockedCategories),
      createdAt,
    );
  } catch (err) {
    if (String(err.message).includes("UNIQUE constraint failed")) {
      throw Object.assign(new Error(`Slot ${surface}:${slotKey} already registered`), {
        status: 409,
        code: "SLOT_EXISTS",
      });
    }
    throw err;
  }

  return getSlot(db, id);
}

export function getSlot(db, slotId) {
  const row = db.prepare("SELECT * FROM publisher_slots WHERE id = ?").get(slotId);
  return hydrateSlot(row);
}

export function listSlots(db, { surface } = {}) {
  const rows = surface
    ? db.prepare("SELECT * FROM publisher_slots WHERE surface = ? ORDER BY created_at ASC").all(surface)
    : db.prepare("SELECT * FROM publisher_slots ORDER BY created_at ASC").all();
  return rows.map(hydrateSlot);
}

export function createCampaign(db, input) {
  const advertiserId = String(input?.advertiser_id || "").trim();
  const name = String(input?.name || "").trim();
  if (!advertiserId || !name) {
    throw Object.assign(new Error("advertiser_id and name are required"), {
      status: 400,
      code: "INVALID_CAMPAIGN",
    });
  }

  const targetingMode = String(input?.targeting_mode || "CONTEXTUAL").toUpperCase();
  if (!VALID_TARGETING_MODES.has(targetingMode)) {
    throw Object.assign(new Error(`Invalid targeting_mode "${targetingMode}"`), {
      status: 400,
      code: "INVALID_TARGETING_MODE",
    });
  }

  const allowedSurfaces = Array.isArray(input?.allowed_surfaces) && input.allowed_surfaces.length > 0
    ? input.allowed_surfaces.map((s) => String(s).trim())
    : [...VALID_SURFACES];
  for (const s of allowedSurfaces) {
    if (!VALID_SURFACES.has(s)) {
      throw Object.assign(new Error(`Invalid allowed surface "${s}"`), {
        status: 400,
        code: "INVALID_SURFACE",
      });
    }
  }

  const bidCpmMicros = assertPositiveInt(input?.bid_cpm_micros, "bid_cpm_micros");
  const bidCpcPaise =
    input?.bid_cpc_paise === undefined
      ? 0
      : assertNonNegativeInt(input.bid_cpc_paise, "bid_cpc_paise");
  const totalBudgetPaise = assertPositiveInt(input?.total_budget_paise, "total_budget_paise");
  const dailyCapPaise =
    input?.daily_cap_paise === undefined
      ? totalBudgetPaise
      : assertPositiveInt(input.daily_cap_paise, "daily_cap_paise");

  if (dailyCapPaise > totalBudgetPaise) {
    throw Object.assign(new Error("daily_cap_paise cannot exceed total_budget_paise"), {
      status: 400,
      code: "INVALID_PACING_CAP",
    });
  }

  const contextTags = Array.isArray(input?.context_tags)
    ? input.context_tags.map((t) => String(t).toLowerCase().trim()).filter(Boolean)
    : [];
  const sensitiveCategory = String(input?.sensitive_category || "NONE").toUpperCase();
  const creative = input?.creative && typeof input.creative === "object" ? input.creative : {};

  const id = input?.id ? String(input.id) : `cmp_${randomUUID()}`;
  const createdAt = nowIso();
  const spendDay = input?.spend_day ? String(input.spend_day) : utcDay(createdAt);

  return withTransaction(db, () => {
    db.prepare(
      `INSERT INTO advertiser_campaigns (
        id, advertiser_id, name, status, targeting_mode, allowed_surfaces_json, context_tags_json,
        sensitive_category, bid_cpm_micros, bid_cpc_paise, total_budget_paise, daily_cap_paise,
        spent_total_paise, spent_today_paise, spend_day, creative_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`,
    ).run(
      id,
      advertiserId,
      name,
      targetingMode,
      JSON.stringify(allowedSurfaces),
      JSON.stringify(contextTags),
      sensitiveCategory,
      bidCpmMicros,
      bidCpcPaise,
      totalBudgetPaise,
      dailyCapPaise,
      spendDay,
      JSON.stringify(creative),
      createdAt,
      createdAt,
    );

    db.prepare(
      `INSERT INTO budget_ledger_entries (
        id, campaign_id, event_type, amount_paise, balance_after_paise, created_at
      ) VALUES (?, ?, 'CAMPAIGN_FUND', ?, ?, ?)`,
    ).run(`ble_${randomUUID()}`, id, totalBudgetPaise, totalBudgetPaise, createdAt);

    return hydrateCampaign(db.prepare("SELECT * FROM advertiser_campaigns WHERE id = ?").get(id));
  });
}

export function fundCampaign(db, campaignId, amountPaise) {
  assertPositiveInt(amountPaise, "amount_paise");
  return withTransaction(db, () => {
    const row = db.prepare("SELECT * FROM advertiser_campaigns WHERE id = ?").get(campaignId);
    if (!row) {
      throw Object.assign(new Error(`Campaign ${campaignId} not found`), {
        status: 404,
        code: "CAMPAIGN_NOT_FOUND",
      });
    }
    const newTotal = row.total_budget_paise + amountPaise;
    const balanceAfter = newTotal - row.spent_total_paise;
    const nextStatus = row.status === "EXHAUSTED" ? "ACTIVE" : row.status;
    const updatedAt = nowIso();

    db.prepare(
      `UPDATE advertiser_campaigns
       SET total_budget_paise = ?, status = ?, updated_at = ?
       WHERE id = ?`,
    ).run(newTotal, nextStatus, updatedAt, campaignId);

    db.prepare(
      `INSERT INTO budget_ledger_entries (
        id, campaign_id, event_type, amount_paise, balance_after_paise, created_at
      ) VALUES (?, ?, 'CAMPAIGN_FUND', ?, ?, ?)`,
    ).run(`ble_${randomUUID()}`, campaignId, amountPaise, balanceAfter, updatedAt);

    return hydrateCampaign(db.prepare("SELECT * FROM advertiser_campaigns WHERE id = ?").get(campaignId));
  });
}

export function getCampaign(db, campaignId) {
  return hydrateCampaign(db.prepare("SELECT * FROM advertiser_campaigns WHERE id = ?").get(campaignId));
}

export function listCampaigns(db, { advertiser_id, status } = {}) {
  let sql = "SELECT * FROM advertiser_campaigns WHERE 1=1";
  const params = [];
  if (advertiser_id) {
    sql += " AND advertiser_id = ?";
    params.push(advertiser_id);
  }
  if (status) {
    sql += " AND status = ?";
    params.push(status);
  }
  sql += " ORDER BY created_at ASC";
  return db.prepare(sql).all(...params).map(hydrateCampaign);
}

/**
 * Checks if campaign has remaining total budget and daily pacing capacity for `requiredPaise`.
 * Does NOT mutate state (read-only helper for auction eligibility).
 */
export function hasRemainingPacingCapacity(campaign, requiredPaise, currentDay = utcDay()) {
  if (campaign.status !== "ACTIVE") return false;
  const remainingTotal = campaign.total_budget_paise - campaign.spent_total_paise;
  if (remainingTotal < requiredPaise) return false;
  const spentToday = campaign.spend_day === currentDay ? campaign.spent_today_paise : 0;
  const remainingToday = campaign.daily_cap_paise - spentToday;
  return remainingToday >= requiredPaise;
}

/**
 * Atomically debit `debitPaise` inside an already-open `BEGIN IMMEDIATE` transaction.
 * Enforces both total_budget_paise and daily_cap_paise, resetting daily spend on UTC day rollover.
 */
export function debitCampaignBudgetInTx(
  db,
  { campaignId, debitPaise, eventType, auctionId, tokenId, currentDay = utcDay(), now = nowIso() },
) {
  assertPositiveInt(debitPaise, "debit_paise");
  const row = db.prepare("SELECT * FROM advertiser_campaigns WHERE id = ?").get(campaignId);
  if (!row) {
    return { ok: false, reason: "CAMPAIGN_NOT_FOUND" };
  }
  if (row.status !== "ACTIVE") {
    return { ok: false, reason: `CAMPAIGN_STATUS_${row.status}` };
  }

  const spentToday = row.spend_day === currentDay ? row.spent_today_paise : 0;
  const remainingTotal = row.total_budget_paise - row.spent_total_paise;
  const remainingToday = row.daily_cap_paise - spentToday;

  if (remainingTotal < debitPaise) {
    db.prepare("UPDATE advertiser_campaigns SET status = 'EXHAUSTED', updated_at = ? WHERE id = ?").run(
      now,
      campaignId,
    );
    return { ok: false, reason: "TOTAL_BUDGET_EXCEEDED" };
  }

  if (remainingToday < debitPaise) {
    return { ok: false, reason: "DAILY_PACING_CAP_EXCEEDED" };
  }

  const nextSpentTotal = row.spent_total_paise + debitPaise;
  const nextSpentToday = spentToday + debitPaise;
  const balanceAfter = row.total_budget_paise - nextSpentTotal;
  const nextStatus = balanceAfter === 0 ? "EXHAUSTED" : "ACTIVE";

  db.prepare(
    `UPDATE advertiser_campaigns
     SET spent_total_paise = ?, spent_today_paise = ?, spend_day = ?, status = ?, updated_at = ?
     WHERE id = ?`,
  ).run(nextSpentTotal, nextSpentToday, currentDay, nextStatus, now, campaignId);

  db.prepare(
    `INSERT INTO budget_ledger_entries (
      id, campaign_id, event_type, amount_paise, balance_after_paise, auction_id, token_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(`ble_${randomUUID()}`, campaignId, eventType, debitPaise, balanceAfter, auctionId, tokenId, now);

  return { ok: true, balanceAfterPaise: balanceAfter, campaignStatus: nextStatus };
}
