import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseMonetaryInput,
  toMinorUnits,
  fromMinorUnits,
  roundHalfUp,
  basisPointsFromPercent,
  calculateGSTSplit,
  calculateGSTInclusive,
  bigIntPow10,
} from '../shared/math';
import {
  formatCurrency,
  getCurrencyConfig,
  getCurrencySymbol,
  isExactStringFormattingSupported,
} from '../shared/currency';

describe('Financial Math - Monetary Parsing & Conversion', () => {
  it('converts exact decimal strings to minor units (paise/cents)', () => {
    assert.equal(toMinorUnits('0'), BigInt(0));
    assert.equal(toMinorUnits('0.00'), BigInt(0));
    assert.equal(toMinorUnits('1'), BigInt(100));
    assert.equal(toMinorUnits('1.5'), BigInt(150));
    assert.equal(toMinorUnits('1.05'), BigInt(105));
    assert.equal(toMinorUnits('99.00'), BigInt(9900));
    assert.equal(toMinorUnits('105.00'), BigInt(10500));
    assert.equal(toMinorUnits('1250.00'), BigInt(125000));
    assert.equal(toMinorUnits('125000.00'), BigInt(12500000));
    assert.equal(toMinorUnits('.75'), BigInt(75));
    assert.equal(toMinorUnits('   105.00   '), BigInt(10500));
  });

  it('converts number inputs safely when finite', () => {
    assert.equal(toMinorUnits(105), BigInt(10500));
    assert.equal(toMinorUnits(99.5), BigInt(9950));
    assert.equal(toMinorUnits(0), BigInt(0));
  });

  it('accepts BigInt directly as already in minor units', () => {
    assert.equal(toMinorUnits(BigInt(10500)), BigInt(10500));
    assert.equal(toMinorUnits(BigInt(0)), BigInt(0));
  });

  it('converts minor units back to exact decimal strings', () => {
    assert.equal(fromMinorUnits(BigInt(0)), '0.00');
    assert.equal(fromMinorUnits(BigInt(105)), '1.05');
    assert.equal(fromMinorUnits(BigInt(9900)), '99.00');
    assert.equal(fromMinorUnits(BigInt(10500)), '105.00');
    assert.equal(fromMinorUnits(BigInt(125000)), '1250.00');
    assert.equal(fromMinorUnits(BigInt(12500000)), '125000.00');
    assert.equal(fromMinorUnits(BigInt(23)), '0.23');
    assert.equal(fromMinorUnits(BigInt(-23)), '-0.23');
    assert.equal(fromMinorUnits(10500, 2), '105.00');
    assert.equal(fromMinorUnits(BigInt(500), 0), '500');
    assert.equal(fromMinorUnits(BigInt(12345), 3), '12.345');
  });

  it('validates decimals argument in fromMinorUnits', () => {
    assert.throws(() => fromMinorUnits(BigInt(100), -1), /non-negative integer/);
    assert.throws(() => fromMinorUnits(BigInt(100), 1.5), /non-negative integer/);
    assert.throws(() => fromMinorUnits(NaN as any, 2), /safe integer/);
    assert.throws(() => fromMinorUnits(Infinity as any, 2), /safe integer/);
  });

  it('strictly rejects excess decimal precision by default', () => {
    assert.throws(
      () => toMinorUnits('10.123'),
      /Excess decimal precision: expected at most 2 decimal places, received 3/
    );
    assert.throws(
      () => toMinorUnits('0.001'),
      /Excess decimal precision: expected at most 2 decimal places, received 3/
    );
    assert.throws(
      () => toMinorUnits('99.9999'),
      /Excess decimal precision: expected at most 2 decimal places, received 4/
    );
  });

  it('performs consistent half-up rounding when explicitly requested across any maxDecimals', () => {
    // maxDecimals = 2
    assert.equal(toMinorUnits('10.125', { rounding: 'roundHalfUp', maxDecimals: 2 }), BigInt(1013));
    assert.equal(toMinorUnits('10.124', { rounding: 'roundHalfUp', maxDecimals: 2 }), BigInt(1012));
    assert.equal(toMinorUnits('10.129', { rounding: 'roundHalfUp', maxDecimals: 2 }), BigInt(1013));
    assert.equal(toMinorUnits('10.120', { rounding: 'roundHalfUp', maxDecimals: 2 }), BigInt(1012));

    // maxDecimals = 3
    assert.equal(toMinorUnits('10.1235', { rounding: 'roundHalfUp', maxDecimals: 3 }), BigInt(10124));
    assert.equal(toMinorUnits('10.1234', { rounding: 'roundHalfUp', maxDecimals: 3 }), BigInt(10123));

    // maxDecimals = 4 (for tax fraction rates like 0.0875)
    assert.equal(toMinorUnits('0.0875', { maxDecimals: 4 }), BigInt(875));
  });

  it('rejects scientific notation for monetary amounts', () => {
    const parse1 = parseMonetaryInput('1e-5');
    assert.equal(parse1.valid, false);
    assert.match(parse1.error!, /Scientific notation is not supported/);

    const parse2 = parseMonetaryInput('2.5E3');
    assert.equal(parse2.valid, false);
    assert.match(parse2.error!, /Scientific notation is not supported/);

    assert.throws(() => toMinorUnits('1e-5'), /Scientific notation is not supported/);
    assert.throws(() => toMinorUnits('2.5E3'), /Scientific notation is not supported/);
    assert.throws(() => toMinorUnits(1e21), /Scientific notation is not supported/);
  });

  it('rejects empty strings, whitespace, and null/undefined values', () => {
    const pNull = parseMonetaryInput(null);
    assert.equal(pNull.valid, false);
    assert.match(pNull.error!, /Amount is required/);

    const pUndef = parseMonetaryInput(undefined);
    assert.equal(pUndef.valid, false);
    assert.match(pUndef.error!, /Amount is required/);

    const pEmpty = parseMonetaryInput('');
    assert.equal(pEmpty.valid, false);
    assert.match(pEmpty.error!, /Amount cannot be empty/);

    const pSpaces = parseMonetaryInput('   ');
    assert.equal(pSpaces.valid, false);
    assert.match(pSpaces.error!, /Amount cannot be empty/);

    assert.throws(() => toMinorUnits(''), /Amount cannot be empty/);
    assert.throws(() => toMinorUnits(null as any), /Amount is required/);
    assert.throws(() => toMinorUnits(undefined as any), /Amount is required/);
  });

  it('rejects invalid types like boolean, array, object', () => {
    assert.equal(parseMonetaryInput(true as any).valid, false);
    assert.equal(parseMonetaryInput(false as any).valid, false);
    assert.equal(parseMonetaryInput({} as any).valid, false);
    assert.equal(parseMonetaryInput([] as any).valid, false);
    assert.throws(() => toMinorUnits(true as any), /Invalid amount type/);
    assert.throws(() => toMinorUnits({} as any), /Invalid amount type/);
  });

  it('rejects non-numeric characters and malformed formats', () => {
    assert.throws(() => toMinorUnits('abc'), /Invalid monetary string format/);
    assert.throws(() => toMinorUnits('$10.00'), /Invalid monetary string format/);
    assert.throws(() => toMinorUnits('₹100'), /Invalid monetary string format/);
    assert.throws(() => toMinorUnits('10.0.0'), /Invalid monetary string format/);
    assert.throws(() => toMinorUnits('.'), /Invalid monetary string format/);
    assert.throws(() => toMinorUnits('+'), /Amount contains only a sign character/);
    assert.throws(() => toMinorUnits('-'), /Negative monetary amounts are not permitted/);
  });

  it('handles negative numbers correctly with explicit allowNegative option', () => {
    // Default: negative rejected
    assert.throws(
      () => toMinorUnits('-10.00'),
      /Negative monetary amounts are not permitted/
    );

    const parseDef = parseMonetaryInput('-10.00');
    assert.equal(parseDef.valid, false);
    assert.match(parseDef.error!, /Negative monetary amounts are not permitted/);

    // With allowNegative: true
    const parsedNeg = parseMonetaryInput('-10.50', { allowNegative: true });
    assert.equal(parsedNeg.valid, true);
    assert.equal(parsedNeg.minorUnits, BigInt(-1050));
    assert.equal(parsedNeg.decimalString, '-10.50');
    assert.equal(parsedNeg.isNegative, true);

    assert.equal(toMinorUnits('-0.23', { allowNegative: true }), BigInt(-23));
    assert.equal(toMinorUnits('-0.00', { allowNegative: true }), BigInt(0));
    assert.equal(fromMinorUnits(BigInt(-23), 2), '-0.23');
    assert.equal(fromMinorUnits(BigInt(0), 2), '0.00');
  });

  it('tests bigIntPow10 helper', () => {
    assert.equal(bigIntPow10(0), BigInt(1));
    assert.equal(bigIntPow10(1), BigInt(10));
    assert.equal(bigIntPow10(2), BigInt(100));
    assert.equal(bigIntPow10(4), BigInt(10000));
    assert.throws(() => bigIntPow10(-1), /non-negative integer/);
    assert.throws(() => bigIntPow10(1.5), /non-negative integer/);
  });
});

describe('Financial Math - Basis Points & Half-Up Rounding', () => {
  it('converts standard percentage rates to basis points (bps)', () => {
    assert.equal(basisPointsFromPercent('5'), BigInt(500));
    assert.equal(basisPointsFromPercent('5.00'), BigInt(500));
    assert.equal(basisPointsFromPercent('8.75'), BigInt(875));
    assert.equal(basisPointsFromPercent('18'), BigInt(1800));
    assert.equal(basisPointsFromPercent('18.00'), BigInt(1800));
    assert.equal(basisPointsFromPercent('28'), BigInt(2800));
  });

  it('converts legacy fractional rate (0.0875) to basis points with isFraction flag', () => {
    assert.equal(basisPointsFromPercent('0.0875', true), BigInt(875));
    assert.equal(basisPointsFromPercent(0.0875, true), BigInt(875));
  });

  it('executes exact half-up integer rounding', () => {
    // Exact division
    assert.equal(roundHalfUp(BigInt(100), BigInt(10)), BigInt(10));
    // Round down (< 0.5)
    assert.equal(roundHalfUp(BigInt(14), BigInt(10)), BigInt(1));
    // Round up (>= 0.5)
    assert.equal(roundHalfUp(BigInt(15), BigInt(10)), BigInt(2));
    assert.equal(roundHalfUp(BigInt(16), BigInt(10)), BigInt(2));

    // Negative rounding
    assert.equal(roundHalfUp(BigInt(-14), BigInt(10)), BigInt(-1));
    assert.equal(roundHalfUp(BigInt(-15), BigInt(10)), BigInt(-2));
    assert.equal(roundHalfUp(BigInt(-16), BigInt(10)), BigInt(-2));

    // Invalid denominator
    assert.throws(() => roundHalfUp(BigInt(10), BigInt(0)), /positive/);
    assert.throws(() => roundHalfUp(BigInt(10), BigInt(-5)), /positive/);
  });
});

describe('Financial Math - Intra-State GST Calculation', () => {
  it('calculates 5% GST split (CGST 2.5% + SGST 2.5%) for ₹100.00 taxable base', () => {
    const taxablePaise = BigInt(10000); // ₹100.00
    const rateBps = BigInt(500); // 5.00%
    const split = calculateGSTSplit(taxablePaise, rateBps);

    assert.equal(split.taxablePaise, BigInt(10000));
    assert.equal(split.cgstPaise, BigInt(250)); // ₹2.50
    assert.equal(split.sgstPaise, BigInt(250)); // ₹2.50
    assert.equal(split.totalTaxPaise, BigInt(500)); // ₹5.00
    assert.equal(split.cgstPaise + split.sgstPaise, split.totalTaxPaise);
  });

  it('calculates 18% GST split (CGST 9% + SGST 9%) for ₹100.00 taxable base', () => {
    const taxablePaise = BigInt(10000); // ₹100.00
    const rateBps = BigInt(1800); // 18.00%
    const split = calculateGSTSplit(taxablePaise, rateBps);

    assert.equal(split.cgstPaise, BigInt(900)); // ₹9.00
    assert.equal(split.sgstPaise, BigInt(900)); // ₹9.00
    assert.equal(split.totalTaxPaise, BigInt(1800)); // ₹18.00
    assert.equal(split.cgstPaise + split.sgstPaise, split.totalTaxPaise);
  });

  it('allocates odd total tax paise remainder to SGST ensuring exact sum', () => {
    // ₹1.00 taxable base at 5% GST:
    // Total Tax = roundHalfUp(100 * 500, 10000) = roundHalfUp(50000, 10000) = 5 paise
    // CGST = 5 / 2 = 2 paise (₹0.02)
    // SGST = 5 - 2 = 3 paise (₹0.03)
    const taxablePaise = BigInt(100);
    const rateBps = BigInt(500);
    const split = calculateGSTSplit(taxablePaise, rateBps);

    assert.equal(split.totalTaxPaise, BigInt(5));
    assert.equal(split.cgstPaise, BigInt(2));
    assert.equal(split.sgstPaise, BigInt(3));
    assert.equal(split.cgstPaise + split.sgstPaise, split.totalTaxPaise);
  });

  it('handles large taxable amounts without precision loss', () => {
    // ₹1,00,000.00 taxable (10,000,000 paise) @ 18% GST:
    const taxablePaise = BigInt(10000000);
    const rateBps = BigInt(1800);
    const split = calculateGSTSplit(taxablePaise, rateBps);

    assert.equal(split.cgstPaise, BigInt(900000)); // ₹9,000.00
    assert.equal(split.sgstPaise, BigInt(900000)); // ₹9,000.00
    assert.equal(split.totalTaxPaise, BigInt(1800000)); // ₹18,000.00
    assert.equal(split.cgstPaise + split.sgstPaise, split.totalTaxPaise);
  });

  it('validates negative taxable paise or rate bps in calculateGSTSplit', () => {
    assert.throws(() => calculateGSTSplit(BigInt(-100), BigInt(500)), /Taxable base paise cannot be negative/);
    assert.throws(() => calculateGSTSplit(BigInt(100), BigInt(-500)), /Tax rate bps cannot be negative/);
  });
});

describe('Financial Math - GST-Inclusive Pricing Acceptance Test Case', () => {
  it('passes required acceptance test: Gross ₹105.00 @ 5% GST yields ₹100 Taxable, ₹2.50 CGST, ₹2.50 SGST', () => {
    const grossPaise = BigInt(10500); // ₹105.00
    const rateBps = BigInt(500); // 5.00%

    const res = calculateGSTInclusive(grossPaise, rateBps);

    // Acceptance criteria:
    // Price inclusive of GST: ₹105.00
    // GST rate: 5%
    // Taxable value: ₹100.00
    // CGST: ₹2.50
    // SGST: ₹2.50
    // Final amount: ₹105.00
    assert.equal(res.grossPaise, BigInt(10500));
    assert.equal(res.taxablePaise, BigInt(10000)); // ₹100.00
    assert.equal(res.cgstPaise, BigInt(250)); // ₹2.50
    assert.equal(res.sgstPaise, BigInt(250)); // ₹2.50
    assert.equal(res.totalTaxPaise, BigInt(500)); // ₹5.00
    assert.equal(res.taxablePaise + res.cgstPaise + res.sgstPaise, res.grossPaise);

    // Format verification in decimal strings
    assert.equal(fromMinorUnits(res.taxablePaise), '100.00');
    assert.equal(fromMinorUnits(res.cgstPaise), '2.50');
    assert.equal(fromMinorUnits(res.sgstPaise), '2.50');
    assert.equal(fromMinorUnits(res.grossPaise), '105.00');
  });

  it('calculates 18% GST inclusive for ₹118.00 gross', () => {
    const grossPaise = BigInt(11800); // ₹118.00
    const rateBps = BigInt(1800); // 18.00%

    const res = calculateGSTInclusive(grossPaise, rateBps);

    assert.equal(res.taxablePaise, BigInt(10000)); // ₹100.00
    assert.equal(res.cgstPaise, BigInt(900)); // ₹9.00
    assert.equal(res.sgstPaise, BigInt(900)); // ₹9.00
    assert.equal(res.totalTaxPaise, BigInt(1800)); // ₹18.00
    assert.equal(res.taxablePaise + res.cgstPaise + res.sgstPaise, res.grossPaise);
  });

  it('validates negative gross paise or rate bps in calculateGSTInclusive', () => {
    assert.throws(() => calculateGSTInclusive(BigInt(-10500), BigInt(500)), /Gross paise cannot be negative/);
    assert.throws(() => calculateGSTInclusive(BigInt(10500), BigInt(-500)), /Tax rate bps cannot be negative/);
  });
});

describe('Currency Formatting - Intl.NumberFormat & Indian Numbering System', () => {
  it('formats INR using Indian numbering grouping (Lakhs and Crores)', () => {
    // ₹99.00
    assert.equal(formatCurrency(BigInt(9900), { currency: 'INR' }), '₹99.00');
    // ₹1,250.00
    assert.equal(formatCurrency(BigInt(125000), { currency: 'INR' }), '₹1,250.00');
    // ₹1,25,000.00 (Indian grouping: 1,25,000 instead of 125,000)
    assert.equal(formatCurrency(BigInt(12500000), { currency: 'INR' }), '₹1,25,000.00');
    // String input in major units
    assert.equal(
      formatCurrency('125000.00', { currency: 'INR', useMinorUnits: false }),
      '₹1,25,000.00'
    );
  });

  it('formats USD using Western numbering grouping', () => {
    // $125,000.00 (Western grouping: 125,000 instead of 1,25,000)
    assert.equal(formatCurrency(BigInt(12500000), { currency: 'USD' }), '$125,000.00');
    // The Flying Fork order total: $16.00
    assert.equal(formatCurrency(BigInt(1600), { currency: 'USD' }), '$16.00');
  });

  it('formats without currency symbol when showSymbol is false', () => {
    assert.equal(
      formatCurrency(BigInt(12500000), { currency: 'INR', showSymbol: false }),
      '1,25,000.00'
    );
    assert.equal(
      formatCurrency(BigInt(12500000), { currency: 'USD', showSymbol: false }),
      '125,000.00'
    );
  });

  it('verifies runtime supports arbitrary-precision string formatting', () => {
    assert.equal(isExactStringFormattingSupported(), true);
  });

  it('formats large values exceeding Number.MAX_SAFE_INTEGER with exact cents without precision loss', () => {
    // 900719925474099350n paise -> ₹9,00,71,99,25,47,40,993.50
    const hugePaise = BigInt('900719925474099350');
    assert.equal(
      formatCurrency(hugePaise, { currency: 'INR' }),
      '₹9,00,71,99,25,47,40,993.50'
    );

    // Large USD values with exact cents
    const hugeCents = BigInt('900719925474099350');
    assert.equal(
      formatCurrency(hugeCents, { currency: 'USD' }),
      '$9,007,199,254,740,993.50'
    );
  });

  it('formats zero and single-paisa amounts with exact precision', () => {
    // Zero
    assert.equal(formatCurrency(BigInt(0), { currency: 'INR' }), '₹0.00');
    assert.equal(formatCurrency(BigInt(0), { currency: 'USD' }), '$0.00');

    // Single paisa / cent
    assert.equal(formatCurrency(BigInt(1), { currency: 'INR' }), '₹0.01');
    assert.equal(formatCurrency(BigInt(1), { currency: 'USD' }), '$0.01');

    // Negative single paisa / cent
    assert.equal(
      formatCurrency(BigInt(-1), { currency: 'INR', allowNegative: true }),
      '-₹0.01'
    );
    assert.equal(
      formatCurrency(BigInt(-1), { currency: 'USD', allowNegative: true }),
      '-$0.01'
    );
  });

  it('formats negative INR and USD amounts accurately', () => {
    assert.equal(
      formatCurrency(BigInt(-10500), { currency: 'INR', allowNegative: true }),
      '-₹105.00'
    );
    assert.equal(
      formatCurrency(BigInt(-1600), { currency: 'USD', allowNegative: true }),
      '-$16.00'
    );
    assert.equal(
      formatCurrency(BigInt(-12500000), { currency: 'INR', allowNegative: true }),
      '-₹1,25,000.00'
    );
    assert.equal(
      formatCurrency(BigInt(-12500000), { currency: 'USD', allowNegative: true }),
      '-$125,000.00'
    );
  });

  it('formats existing lakh and crore grouping correctly', () => {
    // Lakh grouping: 1,25,000
    assert.equal(formatCurrency(BigInt(12500000), { currency: 'INR' }), '₹1,25,000.00');
    // Crore grouping: 1,25,00,000
    assert.equal(formatCurrency(BigInt(1250000000), { currency: 'INR' }), '₹1,25,00,000.00');
  });

  it('formats existing historical USD order ($16.00) accurately', () => {
    assert.equal(formatCurrency(BigInt(1600), { currency: 'USD' }), '$16.00');
    assert.equal(formatCurrency('16.00', { currency: 'USD', useMinorUnits: false }), '$16.00');
  });

  it('handles negative formatting correctly', () => {
    assert.equal(formatCurrency(BigInt(-10500), { currency: 'INR', allowNegative: true }), '-₹105.00');
    assert.equal(formatCurrency(BigInt(-1600), { currency: 'USD', allowNegative: true }), '-$16.00');
  });

  it('provides currency configuration and symbol helpers', () => {
    assert.equal(getCurrencySymbol('INR'), '₹');
    assert.equal(getCurrencySymbol('USD'), '$');
    assert.equal(getCurrencySymbol('EUR'), '€');
    assert.equal(getCurrencySymbol('GBP'), '£');

    const inrConfig = getCurrencyConfig('INR');
    assert.equal(inrConfig.code, 'INR');
    assert.equal(inrConfig.defaultLocale, 'en-IN');
    assert.equal(inrConfig.minorUnitDecimals, 2);

    const fallbackConfig = getCurrencyConfig('XYZ');
    assert.equal(fallbackConfig.code, 'XYZ');
    assert.equal(fallbackConfig.defaultLocale, 'en-US');
  });
});
