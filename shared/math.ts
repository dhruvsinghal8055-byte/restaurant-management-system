/**
 * Restaurant-OS Standalone Financial Mathematics & Monetary Arithmetic
 *
 * Implements exact integer minor-unit arithmetic (paise / cents) using native BigInt.
 * Enforces strict input validation to avoid floating-point representation loss.
 *
 * All external boundaries (APIs, DB) receive or return exact decimal strings.
 * Internal calculations exclusively use integer minor units.
 */

export type RoundingMode = 'reject' | 'roundHalfUp';

export interface MonetaryParseOptions {
  /** Maximum allowed decimal places (default: 2 for standard currencies like INR and USD) */
  maxDecimals?: number;
  /** Whether negative amounts are allowed (default: false; e.g. set true for refunds/adjustments) */
  allowNegative?: boolean;
  /** Policy when fractional digits exceed maxDecimals: 'reject' (default) or 'roundHalfUp' */
  rounding?: RoundingMode;
}

export interface MonetaryParseResult {
  valid: boolean;
  error?: string;
  minorUnits?: bigint;
  decimalString?: string;
  isNegative?: boolean;
}

export interface GSTSplitResult {
  taxablePaise: bigint;
  cgstPaise: bigint;
  sgstPaise: bigint;
  totalTaxPaise: bigint;
}

export interface GSTInclusiveResult {
  taxablePaise: bigint;
  cgstPaise: bigint;
  sgstPaise: bigint;
  totalTaxPaise: bigint;
  grossPaise: bigint;
}

export const DEFAULT_CURRENCY_DECIMALS = 2;

// BigInt constants (compatible with all TypeScript targets without requiring literal suffix)
const ZERO = BigInt(0);
const ONE = BigInt(1);
const TWO = BigInt(2);
const TEN = BigInt(10);
const BPS_BASE = BigInt(10000);

/**
 * Computes 10^exp as a BigInt.
 */
export function bigIntPow10(exp: number): bigint {
  if (exp < 0 || !Number.isInteger(exp)) {
    throw new Error(`Exponent must be a non-negative integer: received ${exp}`);
  }
  let result = ONE;
  for (let i = 0; i < exp; i++) {
    result = result * TEN;
  }
  return result;
}

/**
 * Validates and parses monetary input into integer minor units and formatted decimal string.
 *
 * Accepts string or number (strings strongly preferred to prevent floating-point inaccuracy).
 * Distinguishes null/undefined, rejects empty strings, scientific notation, and non-numeric characters.
 */
export function parseMonetaryInput(
  value: unknown,
  options: MonetaryParseOptions = {}
): MonetaryParseResult {
  const {
    maxDecimals = DEFAULT_CURRENCY_DECIMALS,
    allowNegative = false,
    rounding = 'reject',
  } = options;

  if (value === null || value === undefined) {
    return { valid: false, error: 'Amount is required (received null or undefined)' };
  }

  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') {
    return {
      valid: false,
      error: `Invalid amount type: expected string, number, or bigint, received ${typeof value}`,
    };
  }

  let str: string;
  if (typeof value === 'bigint') {
    // Already in minor units
    if (value < ZERO && !allowNegative) {
      return { valid: false, error: 'Negative monetary amounts are not permitted' };
    }
    return {
      valid: true,
      minorUnits: value,
      decimalString: fromMinorUnits(value, maxDecimals),
      isNegative: value < ZERO,
    };
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return { valid: false, error: 'Amount must be a finite number' };
    }
    str = value.toString();
  } else {
    str = value.trim();
  }

  if (str.length === 0) {
    return { valid: false, error: 'Amount cannot be empty' };
  }

  // Reject scientific notation
  if (/[eE]/.test(str)) {
    return { valid: false, error: 'Scientific notation is not supported for monetary amounts' };
  }

  let isNegative = false;
  if (str.startsWith('-')) {
    if (!allowNegative) {
      return { valid: false, error: 'Negative monetary amounts are not permitted' };
    }
    isNegative = true;
    str = str.slice(1).trim();
  } else if (str.startsWith('+')) {
    str = str.slice(1).trim();
  }

  if (str.length === 0) {
    return { valid: false, error: 'Amount contains only a sign character' };
  }

  // Must match integer or decimal format (e.g., "100", "100.5", ".5")
  if (!/^(?:\d+|\d*\.\d+)$/.test(str)) {
    return { valid: false, error: `Invalid monetary string format: "${str}"` };
  }

  const parts = str.split('.');
  let intPartStr = parts[0] || '0';
  const fracPartStr = parts[1] || '';

  // Remove leading zeros from integer part, but preserve single '0'
  intPartStr = intPartStr.replace(/^0+(?=\d)/, '');

  let baseUnits: bigint;

  if (fracPartStr.length > maxDecimals) {
    if (rounding === 'reject') {
      return {
        valid: false,
        error: `Excess decimal precision: expected at most ${maxDecimals} decimal places, received ${fracPartStr.length}`,
      };
    }

    // roundHalfUp: examine the digit right after maxDecimals
    const keptFrac = fracPartStr.slice(0, maxDecimals);
    const roundDigit = parseInt(fracPartStr[maxDecimals], 10);
    const intBig = BigInt(intPartStr);
    const fracBig = keptFrac.length > 0 ? BigInt(keptFrac) : ZERO;
    const multiplier = bigIntPow10(maxDecimals);

    baseUnits = intBig * multiplier + fracBig;
    if (roundDigit >= 5) {
      baseUnits = baseUnits + ONE;
    }
  } else {
    // Pad fraction to maxDecimals
    const paddedFrac = fracPartStr.padEnd(maxDecimals, '0');
    const intBig = BigInt(intPartStr);
    const fracBig = paddedFrac.length > 0 ? BigInt(paddedFrac) : ZERO;
    const multiplier = bigIntPow10(maxDecimals);

    baseUnits = intBig * multiplier + fracBig;
  }

  const finalUnits = isNegative && baseUnits !== ZERO ? -baseUnits : baseUnits;
  const decimalString = fromMinorUnits(finalUnits, maxDecimals);

  return {
    valid: true,
    minorUnits: finalUnits,
    decimalString,
    isNegative: finalUnits < ZERO,
  };
}

/**
 * Converts a decimal monetary string or number to integer minor units (paise/cents).
 * Throws an Error if validation fails or excess precision is rejected.
 */
export function toMinorUnits(
  value: string | number | bigint,
  options: MonetaryParseOptions = {}
): bigint {
  const result = parseMonetaryInput(value, options);
  if (!result.valid || result.minorUnits === undefined) {
    throw new Error(result.error || 'Failed to convert amount to minor units');
  }
  return result.minorUnits;
}

/**
 * Converts integer minor units (paise/cents) into an exact formatted decimal string.
 * Example: 10500 with 2 decimals -> "105.00"
 * Example: -23 with 2 decimals -> "-0.23"
 */
export function fromMinorUnits(
  minorUnits: bigint | number,
  decimals: number = DEFAULT_CURRENCY_DECIMALS
): string {
  if (typeof minorUnits === 'number') {
    if (!Number.isSafeInteger(minorUnits)) {
      throw new Error(`Minor units must be a safe integer: received ${minorUnits}`);
    }
    minorUnits = BigInt(minorUnits);
  }

  if (decimals < 0 || !Number.isInteger(decimals)) {
    throw new Error(`Decimals must be a non-negative integer: received ${decimals}`);
  }

  const isNegative = minorUnits < ZERO;
  const abs = isNegative ? -minorUnits : minorUnits;

  if (decimals === 0) {
    return `${isNegative ? '-' : ''}${abs.toString()}`;
  }

  const divisor = bigIntPow10(decimals);
  const intPart = abs / divisor;
  const fracPart = abs % divisor;
  const paddedFrac = fracPart.toString().padStart(decimals, '0');

  return `${isNegative ? '-' : ''}${intPart.toString()}.${paddedFrac}`;
}

/**
 * Safe half-up integer rounding for division: numerator / denominator.
 * Formula for positive: (numerator + denominator / 2) / denominator
 * Formula for negative: (numerator - denominator / 2) / denominator
 */
export function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= ZERO) {
    throw new Error(`Denominator must be positive: received ${denominator}`);
  }

  const half = denominator / TWO;
  if (numerator >= ZERO) {
    return (numerator + half) / denominator;
  } else {
    return (numerator - half) / denominator;
  }
}

/**
 * Converts percentage rate to basis points (bps). 1% = 100 bps, 0.01% = 1 bps.
 * E.g. "5" -> 500 bps (5%)
 * E.g. "8.75" -> 875 bps (8.75%)
 * E.g. "18" -> 1800 bps (18%)
 * If isFraction = true (for legacy records stored as 0.0875):
 * E.g. 0.0875 with isFraction: true -> 875 bps
 */
export function basisPointsFromPercent(
  percent: string | number,
  isFraction: boolean = false
): bigint {
  if (isFraction) {
    // 0.0875 fraction means 8.75% = 875 bps
    // Multiply fraction by 10000:
    return toMinorUnits(percent, { maxDecimals: 4, allowNegative: false });
  }

  // Standard percentage: e.g. "5.0000" (PostgreSQL numeric(7,4)), "5.00", "5", "18.0000"
  // Normalize string if it has trailing zeroes beyond 2 decimals
  let str = typeof percent === "number" ? percent.toString() : percent.trim();
  if (str.includes(".")) {
    const [intPart, decPart] = str.split(".");
    if (decPart.length > 2) {
      const strippedDec = decPart.replace(/0+$/, "");
      const normalizedDec = strippedDec.length <= 2 ? strippedDec.padEnd(2, "0") : strippedDec;
      str = `${intPart}.${normalizedDec}`;
    }
  }

  // 1% = 100 bps. Up to 4 decimal places with half-up rounding:
  const units = toMinorUnits(str, { maxDecimals: 4, rounding: "roundHalfUp", allowNegative: false });
  return roundHalfUp(units, BigInt(100));
}

/**
 * Calculates intra-state GST split (CGST + SGST) from taxable base paise.
 *
 * Total tax is computed at full basis points first to prevent fractional-bps loss.
 * In case of odd total tax paise, the 1 paisa remainder is allocated to SGST.
 * Guarantee: cgstPaise + sgstPaise === totalTaxPaise exactly.
 */
export function calculateGSTSplit(taxablePaise: bigint, totalRateBps: bigint): GSTSplitResult {
  if (taxablePaise < ZERO) {
    throw new Error(`Taxable base paise cannot be negative: received ${taxablePaise}`);
  }
  if (totalRateBps < ZERO) {
    throw new Error(`Tax rate bps cannot be negative: received ${totalRateBps}`);
  }

  // Total tax = roundHalfUp(taxablePaise * totalRateBps, 10000)
  const totalTaxPaise = roundHalfUp(taxablePaise * totalRateBps, BPS_BASE);

  // Equal half-split, remainder to SGST
  const cgstPaise = totalTaxPaise / TWO;
  const sgstPaise = totalTaxPaise - cgstPaise;

  return {
    taxablePaise,
    cgstPaise,
    sgstPaise,
    totalTaxPaise,
  };
}

/**
 * Calculates GST components from a gross price inclusive of GST.
 *
 * Formula: TaxableBase = roundHalfUp(GrossPaise * 10000, 10000 + TotalRateBps)
 * TotalTax = GrossPaise - TaxableBase
 * CGST = TotalTax / 2
 * SGST = TotalTax - CGST
 *
 * Acceptance Verification Test Case:
 * Gross = ₹105.00 (10500 paise), Rate = 5% (500 bps)
 * TaxableBase = roundHalfUp(105000000, 10500) = 10000 (₹100.00)
 * TotalTax = 10500 - 10000 = 500 (₹5.00)
 * CGST = 250 (₹2.50)
 * SGST = 250 (₹2.50)
 * Verification: 10000 + 250 + 250 === 10500 (₹105.00)
 */
export function calculateGSTInclusive(
  grossPaise: bigint,
  totalRateBps: bigint
): GSTInclusiveResult {
  if (grossPaise < ZERO) {
    throw new Error(`Gross paise cannot be negative: received ${grossPaise}`);
  }
  if (totalRateBps < ZERO) {
    throw new Error(`Tax rate bps cannot be negative: received ${totalRateBps}`);
  }

  const denominator = BPS_BASE + totalRateBps;
  const taxablePaise = roundHalfUp(grossPaise * BPS_BASE, denominator);
  const totalTaxPaise = grossPaise - taxablePaise;

  const cgstPaise = totalTaxPaise / TWO;
  const sgstPaise = totalTaxPaise - cgstPaise;

  return {
    taxablePaise,
    cgstPaise,
    sgstPaise,
    totalTaxPaise,
    grossPaise,
  };
}

export type TaxRateBasis = "fraction" | "percentage";

/**
 * Computes tax amount in exact minor units (paise/cents) using an explicit tax-rate basis.
 * 
 * - basis = "fraction": taxRate is a decimal fraction (e.g. "0.0875" for 8.75% = 875 bps).
 *   Example: $100.00 @ 0.0875 fraction produces exact $8.75 tax (875 cents).
 * - basis = "percentage": taxRate is a standard percentage (e.g. "5" or "5.0000" for 5% = 500 bps).
 *   Example: ₹100.00 @ 5% percentage produces exact ₹5.00 tax (500 paise).
 *   Example: ₹100.00 @ 18% percentage produces exact ₹18.00 tax (1800 paise).
 * 
 * Strict safety:
 * - Basis must be explicitly provided. It is NEVER inferred from numeric magnitude.
 * - Missing or invalid basis throws an explicit error rather than silently guessing.
 */
export function computeTaxAmount(
  subtotalMinor: bigint,
  taxRateStr: string | number | null | undefined,
  basis: TaxRateBasis
): bigint {
  if (subtotalMinor <= ZERO || !taxRateStr) {
    return ZERO;
  }
  if (basis !== "fraction" && basis !== "percentage") {
    throw new Error(`Invalid or missing tax rate basis: expected 'fraction' or 'percentage', received '${basis}'`);
  }
  const rateBps = basisPointsFromPercent(taxRateStr, basis === "fraction");
  if (rateBps <= ZERO) {
    return ZERO;
  }
  return roundHalfUp(subtotalMinor * rateBps, BPS_BASE);
}

/**
 * Resolves the explicit tax rate basis for a restaurant record.
 * Flying Fork's legacy ID is explicitly resolved to "fraction".
 * All other configured restaurants default to "percentage".
 */
export function resolveTaxRateBasis(
  restaurant: { id?: string; taxRateBasis?: string | null } | null | undefined
): TaxRateBasis {
  if (restaurant?.taxRateBasis === "fraction" || restaurant?.taxRateBasis === "percentage") {
    return restaurant.taxRateBasis;
  }
  if (restaurant?.id === "c83e373f-c04c-49ec-b3f7-bb96466bbe5a") {
    return "fraction";
  }
  return "percentage";
}

/**
 * Calculates equal split shares in exact minor units, distributing remainder paise/cents
 * to the first share(s) so that the sum of all shares equals the total exactly.
 */
export function calculateEqualSplit(totalMinor: bigint, shareCount: number): bigint[] {
  if (shareCount < 1 || !Number.isInteger(shareCount)) {
    throw new Error(`Share count must be a positive integer: received ${shareCount}`);
  }
  if (totalMinor < ZERO) {
    throw new Error(`Total amount cannot be negative: received ${totalMinor}`);
  }
  const countBig = BigInt(shareCount);
  const baseShare = totalMinor / countBig;
  const remainder = totalMinor % countBig;
  const result: bigint[] = [];
  for (let i = 0; i < shareCount; i++) {
    result.push(baseShare + (BigInt(i) < remainder ? ONE : ZERO));
  }
  return result;
}

