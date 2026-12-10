/**
 * Exact integer money arithmetic (paise & micros via BigInt).
 *
 * 1 INR = 100 paise = 1,000,000 micros => 1 paise = 10,000 micros.
 * For 1,000 impressions at `cpmMicros`, 1 impression = `cpmMicros / 10_000_000` paise.
 * Zero floating-point arithmetic is permitted anywhere in the money path.
 */

export const MICROS_PER_PAISE = 10_000n;
export const IMPRESSIONS_PER_MILLE = 1_000n;
export const MICROS_PER_CPM_PAISE = MICROS_PER_PAISE * IMPRESSIONS_PER_MILLE; // 10,000,000n

export function assertPositiveInt(value, field = "amount_paise") {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw Object.assign(new Error(`${field} must be a positive safe integer`), {
      status: 400,
      code: "INVALID_INTEGER_AMOUNT",
    });
  }
  return value;
}

export function assertNonNegativeInt(value, field = "amount_paise") {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw Object.assign(new Error(`${field} must be a non-negative safe integer`), {
      status: 400,
      code: "INVALID_INTEGER_AMOUNT",
    });
  }
  return value;
}

export function assertBasisPoints(value, field = "bps", max = 10_000) {
  assertNonNegativeInt(value, field);
  if (value > max) {
    throw Object.assign(new Error(`${field} must be <= ${max}`), {
      status: 400,
      code: "INVALID_BASIS_POINTS",
    });
  }
  return value;
}

export function computeImpressionPaise(cpmMicros) {
  assertPositiveInt(cpmMicros, "clearing_cpm_micros");
  const paise = BigInt(cpmMicros) / MICROS_PER_CPM_PAISE;
  if (paise <= 0n) {
    return 1;
  }
  return Number(paise);
}

export function splitCreatorRevenue(grossPaise, revShareBps) {
  assertPositiveInt(grossPaise, "gross_paise");
  assertBasisPoints(revShareBps, "rev_share_bps", 10_000);
  const gross = BigInt(grossPaise);
  const share = BigInt(revShareBps);
  const creatorEarning = (gross * share) / 10_000n;
  const platformFee = gross - creatorEarning;
  return {
    grossPaise,
    creatorEarningPaise: Number(creatorEarning),
    platformFeePaise: Number(platformFee),
  };
}

export function computeTdsSplit(creatorEarningPaise, tdsBps) {
  assertNonNegativeInt(creatorEarningPaise, "creator_earning_paise");
  assertBasisPoints(tdsBps, "tds_bps", 3_000);
  const gross = BigInt(creatorEarningPaise);
  const tds = (gross * BigInt(tdsBps)) / 10_000n;
  const net = gross - tds;
  return {
    creatorEarningPaise,
    tdsPaise: Number(tds),
    netPayoutPaise: Number(net),
  };
}
