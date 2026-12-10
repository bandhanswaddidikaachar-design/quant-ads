/**
 * QuantAds Exchange — Zero-Dependency Node 24 ESM HTTP Server (ADR-011, ADR-031).
 */

import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { URL } from "node:url";

import { runOpenRtbAuction } from "./auction.mjs";
import { listFraudEvents, recordAdEvent } from "./fraud.mjs";
import { generatePayoutBatch, getPayoutBatch, listPayoutBatches } from "./payouts.mjs";
import {
  createCampaign,
  fundCampaign,
  getCampaign,
  listCampaigns,
  listSlots,
  registerSlot,
} from "./registry.mjs";
import { openStore } from "./store.mjs";

const MAX_BODY_BYTES = 1024 * 1024;

function applySecurityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-QuantAds-Currency", "INR_PAISE_INTEGER");
}

function sendJson(res, status, body, extraHeaders = {}) {
  applySecurityHeaders(res);
  for (const [k, v] of Object.entries(extraHeaders)) {
    res.setHeader(k, v);
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function readJson(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        rejectPromise(
          Object.assign(new Error("Request payload too large"), {
            status: 413,
            code: "PAYLOAD_TOO_LARGE",
          }),
        );
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolvePromise({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return rejectPromise(
            Object.assign(new Error("JSON body must be an object"), {
              status: 400,
              code: "INVALID_JSON",
            }),
          );
        }
        return resolvePromise(parsed);
      } catch {
        return rejectPromise(
          Object.assign(new Error("Malformed JSON body"), {
            status: 400,
            code: "INVALID_JSON",
          }),
        );
      }
    });
    req.on("error", rejectPromise);
  });
}

function sendError(res, err) {
  const status = Number.isInteger(err?.status) ? err.status : 500;
  const code = err?.code || "INTERNAL_ERROR";
  sendJson(res, status, {
    error: code,
    code,
    message: err?.message || "Unexpected error",
  });
}

export function createAdsExchangeServer(options = {}) {
  const dbPath =
    options.dbPath ??
    process.env.QUANT_ADS_DB_PATH ??
    resolve(process.cwd(), "data/quant-ads-exchange.sqlite");
  const db = openStore(dbPath);
  const tokenSecret =
    options.tokenSecret ??
    process.env.QUANT_ADS_TOKEN_SECRET ??
    randomBytes(32).toString("hex");
  const velocityConfig = options.velocityConfig ?? {};

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const method = req.method || "GET";
      const path = url.pathname;

      if (method === "GET" && path === "/healthz") {
        const modeRow = db.prepare("PRAGMA journal_mode;").get();
        return sendJson(res, 200, {
          ok: true,
          service: "quant-ads/ads-exchange",
          sqlite_journal_mode: modeRow?.journal_mode || "unknown",
          surfaces: ["QuantWave", "QuantGram", "QuanTube", "QuantChat"],
        });
      }

      if (method === "GET" && path === "/v1/slots") {
        const surface = url.searchParams.get("surface") || undefined;
        return sendJson(res, 200, { slots: listSlots(db, { surface }) });
      }

      if (method === "POST" && path === "/v1/slots") {
        const body = await readJson(req);
        const slot = registerSlot(db, body);
        return sendJson(res, 201, { slot });
      }

      if (method === "GET" && path === "/v1/campaigns") {
        const advertiser_id = url.searchParams.get("advertiser_id") || undefined;
        const status = url.searchParams.get("status") || undefined;
        return sendJson(res, 200, { campaigns: listCampaigns(db, { advertiser_id, status }) });
      }

      if (method === "POST" && path === "/v1/campaigns") {
        const body = await readJson(req);
        const campaign = createCampaign(db, body);
        return sendJson(res, 201, { campaign });
      }

      const fundMatch = /^\/v1\/campaigns\/([^/]+)\/fund$/.exec(path);
      if (method === "POST" && fundMatch) {
        const body = await readJson(req);
        const campaign = fundCampaign(db, decodeURIComponent(fundMatch[1]), body.amount_paise);
        return sendJson(res, 200, { campaign });
      }

      const campaignLedgerMatch = /^\/v1\/ledger\/campaigns\/([^/]+)$/.exec(path);
      if (method === "GET" && campaignLedgerMatch) {
        const campaignId = decodeURIComponent(campaignLedgerMatch[1]);
        const campaign = getCampaign(db, campaignId);
        if (!campaign) {
          return sendJson(res, 404, { error: "CAMPAIGN_NOT_FOUND", code: "CAMPAIGN_NOT_FOUND" });
        }
        const entries = db
          .prepare("SELECT * FROM budget_ledger_entries WHERE campaign_id = ? ORDER BY seq ASC")
          .all(campaignId);
        return sendJson(res, 200, { campaign, entries });
      }

      const creatorLedgerMatch = /^\/v1\/ledger\/creators\/([^/]+)$/.exec(path);
      if (method === "GET" && creatorLedgerMatch) {
        const creatorId = decodeURIComponent(creatorLedgerMatch[1]);
        const earnings = db
          .prepare("SELECT * FROM creator_earnings_ledger WHERE creator_id = ? ORDER BY seq ASC")
          .all(creatorId);
        const totalCreatorPaise = earnings.reduce((acc, r) => acc + r.creator_earning_paise, 0);
        return sendJson(res, 200, {
          creator_id: creatorId,
          total_creator_earning_paise: totalCreatorPaise,
          earnings,
        });
      }

      if (method === "POST" && path === "/v1/openrtb2/auction") {
        const body = await readJson(req);
        const response = runOpenRtbAuction(db, body, { tokenSecret });
        return sendJson(res, 200, response);
      }

      if (method === "POST" && (path === "/v1/events/impression" || path === "/v1/events/click")) {
        const body = await readJson(req);
        const eventType = path.endsWith("/click") ? "CLICK" : "IMPRESSION";
        const result = recordAdEvent(db, {
          eventType,
          token: body.token,
          tokenSecret,
          clientFingerprint: body.client_fingerprint || req.headers["x-client-fingerprint"] || "anon-fp",
          ipAddress: body.ip_address || req.socket?.remoteAddress || "127.0.0.1",
          userAgent: body.user_agent || req.headers["user-agent"] || "QuantApp/1.0",
          nowMs: typeof body.now_ms === "number" ? body.now_ms : Date.now(),
          velocityConfig,
        });
        return sendJson(res, result.status, result);
      }

      if (method === "GET" && path === "/v1/fraud/events") {
        const verdict = url.searchParams.get("verdict") || undefined;
        return sendJson(res, 200, { events: listFraudEvents(db, { verdict }) });
      }

      if (method === "POST" && path === "/v1/payouts/batches") {
        const body = await readJson(req);
        const headerKey = req.headers["idempotency-key"];
        const idempotencyKey =
          typeof headerKey === "string" && headerKey.trim() ? headerKey.trim() : body.idempotency_key;
        const result = generatePayoutBatch(db, {
          idempotencyKey,
          periodStart: body.period_start,
          periodEnd: body.period_end,
          tdsBps: body.tds_bps,
        });
        return sendJson(
          res,
          result.idempotentReplay ? 200 : 201,
          { idempotent_replay: result.idempotentReplay, batch: result.batch },
          result.idempotentReplay ? { "Idempotency-Replayed": "true" } : {},
        );
      }

      if (method === "GET" && path === "/v1/payouts/batches") {
        return sendJson(res, 200, { batches: listPayoutBatches(db) });
      }

      const batchGetMatch = /^\/v1\/payouts\/batches\/([^/]+)$/.exec(path);
      if (method === "GET" && batchGetMatch) {
        const batch = getPayoutBatch(db, decodeURIComponent(batchGetMatch[1]));
        if (!batch) {
          return sendJson(res, 404, { error: "BATCH_NOT_FOUND", code: "BATCH_NOT_FOUND" });
        }
        return sendJson(res, 200, { batch });
      }

      return sendJson(res, 404, { error: "NOT_FOUND", code: "NOT_FOUND", path });
    } catch (err) {
      return sendError(res, err);
    }
  });

  return {
    server,
    db,
    tokenSecret,
    close() {
      return new Promise((resolveClose) => {
        server.close(() => {
          try {
            db.close();
          } catch {
            // ignore
          }
          resolveClose();
        });
      });
    },
  };
}
