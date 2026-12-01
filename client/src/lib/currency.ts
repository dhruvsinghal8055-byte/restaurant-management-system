/**
 * Restaurant-OS Client Currency Formatting Utilities
 *
 * Provides locale-aware and currency-aware formatting for client UI components.
 * Defaults to Indian Rupee (INR / ₹) with en-IN formatting (Lakhs and Crores).
 */

import {
  formatCurrency as sharedFormatCurrency,
  getCurrencySymbol as sharedGetCurrencySymbol,
  getCurrencyConfig as sharedGetCurrencyConfig,
  DEFAULT_CURRENCY_CODE,
  SUPPORTED_CURRENCIES,
  type FormatCurrencyOptions,
} from "@shared/currency";

export {
  sharedFormatCurrency as formatCurrency,
  sharedGetCurrencySymbol as getCurrencySymbol,
  sharedGetCurrencyConfig as getCurrencyConfig,
  DEFAULT_CURRENCY_CODE,
  SUPPORTED_CURRENCIES,
};

export type { FormatCurrencyOptions };

/**
 * Format any number, string, or bigint amount into a localized currency string.
 * Defaults to INR (₹) with proper Indian numbering grouping.
 */
export function formatPrice(
  amount: number | string | bigint | null | undefined,
  currency: string = DEFAULT_CURRENCY_CODE
): string {
  if (amount === null || amount === undefined || amount === "") {
    return `${sharedGetCurrencySymbol(currency)}0.00`;
  }
  try {
    return sharedFormatCurrency(amount, { currency, useMinorUnits: false });
  } catch {
    const num = typeof amount === "number" ? amount : parseFloat(String(amount)) || 0;
    return `${sharedGetCurrencySymbol(currency)}${num.toFixed(2)}`;
  }
}
