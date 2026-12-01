/**
 * Restaurant-OS Shared Currency & Localization Formatting Utilities
 *
 * Provides locale-aware and currency-aware formatting using native Intl.NumberFormat.
 * Supports Indian numbering system (Lakhs / Crores) for INR (en-IN) and international currencies.
 */

import {
  fromMinorUnits,
  toMinorUnits,
  DEFAULT_CURRENCY_DECIMALS,
} from './math';

export interface CurrencyConfig {
  code: string;
  symbol: string;
  name: string;
  defaultLocale: string;
  minorUnitDecimals: number;
}

export const SUPPORTED_CURRENCIES: Record<string, CurrencyConfig> = {
  INR: {
    code: 'INR',
    symbol: '₹',
    name: 'Indian Rupee',
    defaultLocale: 'en-IN',
    minorUnitDecimals: 2,
  },
  USD: {
    code: 'USD',
    symbol: '$',
    name: 'US Dollar',
    defaultLocale: 'en-US',
    minorUnitDecimals: 2,
  },
  EUR: {
    code: 'EUR',
    symbol: '€',
    name: 'Euro',
    defaultLocale: 'en-IE',
    minorUnitDecimals: 2,
  },
  GBP: {
    code: 'GBP',
    symbol: '£',
    name: 'British Pound',
    defaultLocale: 'en-GB',
    minorUnitDecimals: 2,
  },
};

export const DEFAULT_CURRENCY_CODE = 'INR';

const ZERO = BigInt(0);

/**
 * Returns configuration for a given currency code.
 * Falls back to sensible defaults for unrecognized currencies.
 */
export function getCurrencyConfig(code?: string): CurrencyConfig {
  const normalized = (code || DEFAULT_CURRENCY_CODE).toUpperCase().trim();
  if (SUPPORTED_CURRENCIES[normalized]) {
    return SUPPORTED_CURRENCIES[normalized];
  }
  return {
    code: normalized,
    symbol: normalized,
    name: normalized,
    defaultLocale: 'en-US',
    minorUnitDecimals: DEFAULT_CURRENCY_DECIMALS,
  };
}

export interface FormatCurrencyOptions {
  /** ISO 4217 Currency Code, e.g. 'INR', 'USD' (default: 'INR') */
  currency?: string;
  /** BCP 47 Language Tag, e.g. 'en-IN', 'en-US' (default: resolved from currency config) */
  locale?: string;
  /** Number of decimal places (default: resolved from currency config, normally 2) */
  decimals?: number;
  /** Whether to render the currency symbol (default: true) */
  showSymbol?: boolean;
  /**
   * Whether the amount passed is already in minor units (paise/cents).
   * Default: true for bigint, false for number and string.
   */
  useMinorUnits?: boolean;
  /** Whether negative amounts should be accepted without throwing */
  allowNegative?: boolean;
}

let cachedStringFormatSupport: boolean | null = null;

/**
 * Verifies whether the runtime environment supports arbitrary-precision decimal string
 * formatting in Intl.NumberFormat (ECMAScript Intl v3).
 */
export function isExactStringFormattingSupported(): boolean {
  if (cachedStringFormatSupport === null) {
    try {
      const probe = new Intl.NumberFormat('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
      // '9007199254740993.50' exceeds Number.MAX_SAFE_INTEGER (9007199254740991).
      // If the runtime coerced it to a 64-bit float, .50 would be truncated to .00.
      const result = probe.format('9007199254740993.50' as any);
      cachedStringFormatSupport = result.includes('.50');
    } catch {
      cachedStringFormatSupport = false;
    }
  }
  return cachedStringFormatSupport;
}

/**
 * Formats a monetary amount into a localized string with proper grouping and symbol.
 *
 * Examples (INR with en-IN):
 *   formatCurrency(9900n, { currency: 'INR' }) => "₹99.00"
 *   formatCurrency(125000n, { currency: 'INR' }) => "₹1,250.00"
 *   formatCurrency(12500000n, { currency: 'INR' }) => "₹1,25,000.00"
 *
 * Examples (USD with en-US):
 *   formatCurrency(12500000n, { currency: 'USD' }) => "$125,000.00"
 */
export function formatCurrency(
  amount: bigint | number | string,
  options: FormatCurrencyOptions = {}
): string {
  const currencyCode = (options.currency || DEFAULT_CURRENCY_CODE).toUpperCase().trim();
  const config = getCurrencyConfig(currencyCode);
  const locale = options.locale || config.defaultLocale;
  const decimals = options.decimals ?? config.minorUnitDecimals;
  const showSymbol = options.showSymbol ?? true;
  const allowNegative = options.allowNegative ?? true;

  // Determine whether amount is in minor units
  const isMinorUnits =
    options.useMinorUnits !== undefined ? options.useMinorUnits : typeof amount === 'bigint';

  let minorUnits: bigint;
  if (isMinorUnits) {
    if (typeof amount === 'bigint') {
      minorUnits = amount;
    } else if (typeof amount === 'number') {
      if (!Number.isSafeInteger(amount)) {
        throw new Error(`Amount in minor units must be a safe integer: received ${amount}`);
      }
      minorUnits = BigInt(amount);
    } else {
      minorUnits = toMinorUnits(amount, {
        maxDecimals: 0,
        allowNegative,
      });
    }
  } else {
    minorUnits = toMinorUnits(amount, {
      maxDecimals: decimals,
      allowNegative,
    });
  }

  if (!isExactStringFormattingSupported()) {
    throw new Error(
      'Runtime Intl.NumberFormat does not support arbitrary-precision decimal string formatting'
    );
  }

  // Exact decimal string formatting: eliminates floating-point precision loss
  const exactDecimalStr = fromMinorUnits(minorUnits, decimals);

  const formatter = new Intl.NumberFormat(locale, {
    style: showSymbol ? 'currency' : 'decimal',
    currency: currencyCode,
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });

  return formatter.format(exactDecimalStr as any);
}

/**
 * Returns the currency symbol for a given currency code.
 */
export function getCurrencySymbol(currencyCode: string = DEFAULT_CURRENCY_CODE): string {
  return getCurrencyConfig(currencyCode).symbol;
}

/**
 * Returns the minor unit decimal places (scale) for a given currency code.
 */
export function getCurrencyMinorUnitDecimals(currencyCode: string = DEFAULT_CURRENCY_CODE): number {
  return getCurrencyConfig(currencyCode).minorUnitDecimals;
}

