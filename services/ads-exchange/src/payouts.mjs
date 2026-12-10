/**
 * Audited Creator Payout Batch Generator for QuantPay.
 *
 * - Compiles unsettled creator_earnings_ledger entries into idempotent
 *   `quant.pay.payout.batch.v1` payloads for QuantPay Core.
 * - Enforces mandatory Idempotency-Key + canonical request hash comparison.
 * - Protected by UNIQUE(earning_id) in payout_batch_items so an earning row
 *   can never be settled in two batches.
 */

import { randomUUID } from "node:crypto";
import { assertBasisPoints, computeTdsSplit } from "./money.mjs";
import { nowIso, withTransaction } from "./store.mjs";
import { canonicalJson, sha256Hex } from "./tokens.mjs";

function hydrateBatch(row) {
  if (!row) return null;
  return {
    id: row.id,
    idempotency_key: row.idempotency_key,
    period_start: row.period_start,
    period_end: row.period_end,
    currency: row.currency,
    tds_bps: row.tds_bps,
    total_gross_paise: row.total_gross_paise,
    total_creator_payout_paise: row.total_creator_payout_paise,
    total_tds_paise: row.total_tds_paise,
    total_net_paise: row.total_net_paise,
    total_platform_fee_paise: row.total_platform_fee_paise,
    item_count: row.item_count,
    target_rail: row.target_rail,
    payload_sha256: row.payload_sha256,
    payload: JSON.parse(row.payload_json),
    status: row.status,
    created_at: row.created_at,
  };
}

export function generatePayoutBatch(
  db,
  { idempotencyKey, periodStart = "1970-01-01T00:00:00.000Z", periodEnd = nowIso(), tdsBps = 1000 } = {},
) {
  if (typeof idempotencyKey !== "string" || idempotencyKey.trim().length === 0) {
    throw Object.assign(new Error("Idempotency-Key is required for payout batch generation"), {
      status: 400,
      code: "MISSING_IDEMPOTENCY_KEY",
    });
  }
  assertBasisPoints(tdsBps, "tds_bps", 3_000);

  const key = idempotencyKey.trim();
  const normalizedParams = {
    periodStart: String(periodStart),
    periodEnd: String(periodEnd),
    tdsBps,
  };
  const requestHash = sha256Hex(canonicalJson(normalizedParams));

  return withTransaction(db, () => {
    const existing = db
      .prepare("SELECT * FROM payout_batches WHERE idempotency_key = ?")
      .get(key);

    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw Object.assign(
          new Error(`Idempotency-Key "${key}" already used with different payout parameters`),
          { status: 409, code: "IDEMPOTENCY_CONFLICT" },
        );
      }
      return {
        idempotentReplay: true,
        batch: hydrateBatch(existing),
      };
    }

    const unsettledRows = db
      .prepare(
        `SELECT cel.*
         FROM creator_earnings_ledger cel
         WHERE cel.created_at >= ? AND cel.created_at <= ?
           AND NOT EXISTS (
             SELECT 1 FROM payout_batch_items pbi WHERE pbi.earning_id = cel.id
           )
         ORDER BY cel.seq ASC`,
      )
      .all(normalizedParams.periodStart, normalizedParams.periodEnd);

    const byCreator = new Map();
    for (const row of unsettledRows) {
      let bucket = byCreator.get(row.creator_id);
      if (!bucket) {
        bucket = {
          creator_id: row.creator_id,
          gross_paise: 0n,
          creator_earning_paise: 0n,
          platform_fee_paise: 0n,
          earning_ids: [],
          surfaces: new Set(),
        };
        byCreator.set(row.creator_id, bucket);
      }
      bucket.gross_paise += BigInt(row.gross_paise);
      bucket.creator_earning_paise += BigInt(row.creator_earning_paise);
      bucket.platform_fee_paise += BigInt(row.platform_fee_paise);
      bucket.earning_ids.push(row.id);
      bucket.surfaces.add(row.surface);
    }

    const items = [];
    let totalGross = 0n;
    let totalCreatorPayout = 0n;
    let totalTds = 0n;
    let totalNet = 0n;
    let totalPlatformFee = 0n;

    for (const creatorId of [...byCreator.keys()].sort()) {
      const bucket = byCreator.get(creatorId);
      const creatorEarningPaise = Number(bucket.creator_earning_paise);
      const { tdsPaise, netPayoutPaise } = computeTdsSplit(creatorEarningPaise, tdsBps);
      const grossPaise = Number(bucket.gross_paise);
      const platformFeePaise = Number(bucket.platform_fee_paise);

      totalGross += bucket.gross_paise;
      totalCreatorPayout += bucket.creator_earning_paise;
      totalTds += BigInt(tdsPaise);
      totalNet += BigInt(netPayoutPaise);
      totalPlatformFee += bucket.platform_fee_paise;

      items.push({
        creator_id: creatorId,
        gross_paise: grossPaise,
        creator_earning_paise: creatorEarningPaise,
        tds_paise: tdsPaise,
        net_payout_paise: netPayoutPaise,
        platform_fee_paise: platformFeePaise,
        earning_count: bucket.earning_ids.length,
        earning_ids: bucket.earning_ids,
        surfaces: [...bucket.surfaces].sort(),
      });
    }

    const batchId = `pbat_${randomUUID()}`;
    const createdAt = nowIso();

    const quantPayPayload = {
      quantpay_contract: "quant.pay.payout.batch.v1",
      source_service: "quant-ads/ads-exchange",
      batch_id: batchId,
      idempotency_key: key,
      target_rail: "QuantPay",
      mode: "SANDBOX_SETTLEMENT",
      requires_dual_approval: true,
      currency: "INR",
      tds_bps: tdsBps,
      period_start: normalizedParams.periodStart,
      period_end: normalizedParams.periodEnd,
      totals: {
        gross_paise: Number(totalGross),
        creator_earning_paise: Number(totalCreatorPayout),
        tds_paise: Number(totalTds),
        net_payout_paise: Number(totalNet),
        platform_fee_paise: Number(totalPlatformFee),
        creator_count: items.length,
        earning_row_count: unsettledRows.length,
      },
      items,
      generated_at: createdAt,
    };

    const payloadJson = canonicalJson(quantPayPayload);
    const payloadSha256 = sha256Hex(payloadJson);

    db.prepare(
      `INSERT INTO payout_batches (
        id, idempotency_key, request_hash, period_start, period_end, currency, tds_bps,
        total_gross_paise, total_creator_payout_paise, total_tds_paise, total_net_paise,
        total_platform_fee_paise, item_count, target_rail, payload_sha256, payload_json,
        status, created_at
      ) VALUES (?, ?, ?, ?, ?, 'INR', ?, ?, ?, ?, ?, ?, ?, 'QuantPay', ?, ?, 'READY_FOR_QUANTPAY', ?)`,
    ).run(
      batchId,
      key,
      requestHash,
      normalizedParams.periodStart,
      normalizedParams.periodEnd,
      tdsBps,
      Number(totalGross),
      Number(totalCreatorPayout),
      Number(totalTds),
      Number(totalNet),
      Number(totalPlatformFee),
      unsettledRows.length,
      payloadSha256,
      payloadJson,
      createdAt,
    );

    const insertItem = db.prepare(
      `INSERT INTO payout_batch_items (
        id, batch_id, earning_id, creator_id, gross_paise,
        creator_earning_paise, tds_paise, net_payout_paise, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // Allocate per-earning TDS proportionally in exact integers with remainder on last earning per creator
    // so SUM(net_payout_paise) + SUM(tds_paise) === creator_earning_paise holds row-by-row as well.
    for (const creatorItem of items) {
      const rowsForCreator = unsettledRows.filter((r) => r.creator_id === creatorItem.creator_id);
      let remainingTds = creatorItem.tds_paise;
      for (let i = 0; i < rowsForCreator.length; i += 1) {
        const er = rowsForCreator[i];
        const isLast = i === rowsForCreator.length - 1;
        const rowTds = isLast
          ? remainingTds
          : Math.min(remainingTds, computeTdsSplit(er.creator_earning_paise, tdsBps).tdsPaise);
        remainingTds -= rowTds;
        const rowNet = er.creator_earning_paise - rowTds;
        insertItem.run(
          `pbi_${randomUUID()}`,
          batchId,
          er.id,
          er.creator_id,
          er.gross_paise,
          er.creator_earning_paise,
          rowTds,
          rowNet,
          createdAt,
        );
      }
    }

    const stored = db.prepare("SELECT * FROM payout_batches WHERE id = ?").get(batchId);
    return {
      idempotentReplay: false,
      batch: hydrateBatch(stored),
    };
  });
}

export function getPayoutBatch(db, batchId) {
  return hydrateBatch(db.prepare("SELECT * FROM payout_batches WHERE id = ?").get(batchId));
}

export function listPayoutBatches(db) {
  return db.prepare("SELECT * FROM payout_batches ORDER BY seq ASC").all().map(hydrateBatch);
}
