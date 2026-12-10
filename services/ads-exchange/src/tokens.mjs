/**
 * HMAC-SHA256 signed impression & click tokens + deterministic hashing helpers.
 */

import { createHmac, createHash, timingSafeEqual } from "node:crypto";

export function sha256Hex(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

export function signAdToken(claims, secret) {
  const payloadB64 = Buffer.from(canonicalJson(claims), "utf8").toString("base64url");
  const sig = createHmac("sha256", secret).update(payloadB64).digest("base64url");
  return `${payloadB64}.${sig}`;
}

export function verifyAdToken(token, secret, { expectedType, nowMs = Date.now() } = {}) {
  if (typeof token !== "string" || !token.includes(".")) {
    return { valid: false, reason: "MALFORMED_TOKEN" };
  }
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: "MALFORMED_TOKEN" };
  }

  const [payloadB64, providedSig] = parts;
  const expectedSig = createHmac("sha256", secret).update(payloadB64).digest("base64url");

  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    return { valid: false, reason: "SIGNATURE_MISMATCH" };
  }

  let claims;
  try {
    claims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return { valid: false, reason: "CORRUPT_CLAIMS" };
  }

  if (!claims || typeof claims !== "object") {
    return { valid: false, reason: "CORRUPT_CLAIMS" };
  }

  if (expectedType && claims.eventType !== expectedType) {
    return { valid: false, reason: "WRONG_EVENT_TYPE", claims };
  }

  if (typeof claims.expiresAtMs === "number" && nowMs > claims.expiresAtMs) {
    return { valid: false, reason: "TOKEN_EXPIRED", claims };
  }

  return { valid: true, claims, tokenHash: sha256Hex(token) };
}
