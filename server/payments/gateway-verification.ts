import crypto from "node:crypto";
import {
  parseMonetaryInput,
  fromMinorUnits,
  DEFAULT_CURRENCY_DECIMALS,
} from "../../shared/math";
import { getCurrencyConfig, SUPPORTED_CURRENCIES } from "../../shared/currency";

export interface StripePaymentIntentDetails {
  id: string;
  amount: number; // in minor units (cents)
  currency: string;
  status: string; // 'succeeded', 'requires_payment_method', etc.
  livemode?: boolean;
  metadata?: Record<string, string>;
  charges?: {
    data?: Array<{
      payment_method_details?: {
        card?: {
          brand?: string;
          last4?: string;
        };
      };
    }>;
  };
}

export interface PayPalCaptureDetails {
  id: string;
  status: string; // 'COMPLETED', 'DECLINED', etc.
  amount: {
    value: string;
    currency_code: string;
  };
  custom_id?: string;
  invoice_id?: string;
  restaurantId?: string;
  metadata?: Record<string, string>;
}

// In-memory test registry for mock gateway responses during automated testing
const mockPaymentIntents = new Map<string, StripePaymentIntentDetails>();
const mockPayPalCaptures = new Map<string, PayPalCaptureDetails>();

let mockStripeCredentials: { secretKey: string; publishableKey?: string; webhookSecret?: string; mode?: "live" | "test" } | null = null;
let mockPayPalCredentials: { clientId: string; clientSecret: string; mode?: string } | null = null;
let mockRazorpayCredentials: { keyId: string; keySecret: string } | null = null;

const FLYING_FORK_TEST_RESTAURANT_ID = "c83e373f-c04c-49ec-b3f7-bb96466bbe5a";

export function setMockStripeCredentials(creds: { secretKey: string; publishableKey?: string; webhookSecret?: string; mode?: "live" | "test" } | null) {
  mockStripeCredentials = creds;
}

export function getMockStripeCredentials(restaurantId?: string) {
  if (restaurantId && restaurantId !== FLYING_FORK_TEST_RESTAURANT_ID) {
    return null;
  }
  return mockStripeCredentials;
}

export function setMockPayPalCredentials(creds: { clientId: string; clientSecret: string; mode?: string } | null) {
  mockPayPalCredentials = creds;
}

export function getMockPayPalCredentials(restaurantId?: string) {
  if (restaurantId && restaurantId !== FLYING_FORK_TEST_RESTAURANT_ID) {
    return null;
  }
  return mockPayPalCredentials;
}

export function setMockRazorpayCredentials(creds: { keyId: string; keySecret: string } | null) {
  mockRazorpayCredentials = creds;
}

export function getMockRazorpayCredentials(restaurantId?: string) {
  if (restaurantId && restaurantId !== FLYING_FORK_TEST_RESTAURANT_ID) {
    return null;
  }
  return mockRazorpayCredentials;
}

export function registerMockPaymentIntent(intent: StripePaymentIntentDetails) {
  mockPaymentIntents.set(intent.id, intent);
}

export function registerMockPayPalCapture(capture: PayPalCaptureDetails) {
  mockPayPalCaptures.set(capture.id, capture);
}

export function clearMockGateways() {
  mockPaymentIntents.clear();
  mockPayPalCaptures.clear();
  mockStripeCredentials = null;
  mockPayPalCredentials = null;
  mockRazorpayCredentials = null;
}

/**
 * Authoritatively verifies a Stripe webhook signature against the raw body buffer.
 * Stripe signature format: t=<timestamp>,v1=<signature>[,v1=<signature2>...]
 */
export function verifyStripeWebhookSignature(
  rawBody: Buffer | string | undefined,
  signatureHeader: string | undefined,
  webhookSecret: string | undefined,
  toleranceSeconds = 300
): { valid: boolean; error?: string } {
  if (!rawBody) {
    return { valid: false, error: "Raw body is missing for webhook signature verification" };
  }
  if (!signatureHeader) {
    return { valid: false, error: "Missing stripe-signature header" };
  }
  if (!webhookSecret) {
    return { valid: false, error: "Stripe webhook secret is not configured" };
  }

  const parts = signatureHeader.split(",");
  let timestamp: string | undefined;
  const signatures: string[] = [];

  for (const part of parts) {
    const [key, value] = part.trim().split("=");
    if (key === "t") {
      timestamp = value;
    } else if (key === "v1" && value) {
      signatures.push(value);
    }
  }

  if (!timestamp || signatures.length === 0) {
    return { valid: false, error: "Malformed stripe-signature header" };
  }

  const ts = parseInt(timestamp, 10);
  if (isNaN(ts)) {
    return { valid: false, error: "Invalid timestamp in stripe-signature header" };
  }

  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - ts) > toleranceSeconds) {
    return { valid: false, error: "Stripe webhook signature timestamp expired or out of tolerance" };
  }

  const bodyString = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
  const signedPayload = `${timestamp}.${bodyString}`;

  const expectedSignature = crypto
    .createHmac("sha256", webhookSecret)
    .update(signedPayload, "utf8")
    .digest("hex");

  const expectedBuffer = Buffer.from(expectedSignature, "hex");

  let matchFound = false;
  for (const sig of signatures) {
    try {
      const sigBuffer = Buffer.from(sig, "hex");
      if (sigBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(sigBuffer, expectedBuffer)) {
        matchFound = true;
        break;
      }
    } catch {
      // Ignore timing errors on malformed hex strings
    }
  }

  if (!matchFound) {
    return { valid: false, error: "Invalid webhook signature" };
  }

  return { valid: true };
}

/**
 * Authoritatively verifies a Stripe PaymentIntent server-side against provider status,
 * amount, currency, order association and restaurant association.
 */
export async function verifyStripePaymentIntent(
  paymentIntentId: string,
  expected: {
    orderId: string;
    restaurantId: string;
    amount: number | string | bigint; // In major currency units (e.g. dollars, rupees) or minor BigInt
    currency?: string;
  },
  credentials?: { secretKey: string; mode?: "live" | "test" }
): Promise<{
  verified: boolean;
  error?: string;
  details?: {
    paymentIntentId: string;
    amountReceived: number;
    amountReceivedStr?: string;
    amountReceivedMinor?: bigint;
    currency: string;
    cardBrand?: string;
    cardLastFour?: string;
  };
}> {
  if (!paymentIntentId || typeof paymentIntentId !== "string" || !paymentIntentId.trim()) {
    return { verified: false, error: "Card transaction reference or terminal authorization is required" };
  }

  // Check mock registry first (for automated tests)
  const mock = mockPaymentIntents.get(paymentIntentId);
  let intentData: StripePaymentIntentDetails | null = mock || null;

  if (!intentData) {
    // If not in mock registry, require credentials to query Stripe API
    if (!credentials?.secretKey) {
      return {
        verified: false,
        error: "Card payments via Stripe are unavailable: credentials not configured or unverified transaction reference",
      };
    }

    try {
      const response = await fetch(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(paymentIntentId)}`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${credentials.secretKey}`,
        },
      });

      if (!response.ok) {
        const errorBody = await response.text();
        return {
          verified: false,
          error: `Stripe API verification failed with status ${response.status}: ${errorBody}`,
        };
      }

      intentData = (await response.json()) as StripePaymentIntentDetails;
    } catch (err: any) {
      return {
        verified: false,
        error: `Failed to connect to Stripe API for verification: ${err.message}`,
      };
    }
  }

  // 1. Check provider status
  if (intentData.status !== "succeeded") {
    return {
      verified: false,
      error: `PaymentIntent status is '${intentData.status}', expected 'succeeded'`,
    };
  }

  // 2. Exact integer minor-unit amount verification (strict mandatory currency; no fallback)
  if (!expected.currency || typeof expected.currency !== "string" || !expected.currency.trim()) {
    return {
      verified: false,
      error: "Expected transaction currency is required for Stripe PaymentIntent verification",
    };
  }
  const currencyCode = expected.currency.toUpperCase().trim();
  if (!SUPPORTED_CURRENCIES[currencyCode]) {
    return {
      verified: false,
      error: `Unsupported expected transaction currency '${currencyCode}'`,
    };
  }
  const currencyConfig = getCurrencyConfig(currencyCode);
  const decimals = currencyConfig.minorUnitDecimals;

  const parseExpected = parseMonetaryInput(expected.amount, {
    maxDecimals: decimals,
    allowNegative: false,
    rounding: "reject",
  });

  if (!parseExpected.valid || parseExpected.minorUnits === undefined) {
    return {
      verified: false,
      error: `Invalid expected payment amount: ${parseExpected.error || "failed to parse amount"}`,
    };
  }

  const expectedMinorUnits = parseExpected.minorUnits;
  if (expectedMinorUnits <= BigInt(0)) {
    return {
      verified: false,
      error: "Expected payment amount must be greater than zero",
    };
  }

  const receivedRaw = (intentData as any).amount_received ?? intentData.amount;
  if (receivedRaw === undefined || receivedRaw === null) {
    return {
      verified: false,
      error: "PaymentIntent missing amount in Stripe response",
    };
  }

  let receivedMinorUnits: bigint;
  try {
    if (typeof receivedRaw === "bigint") {
      receivedMinorUnits = receivedRaw;
    } else if (typeof receivedRaw === "number") {
      if (!Number.isSafeInteger(receivedRaw) || receivedRaw < 0) {
        return {
          verified: false,
          error: `PaymentIntent received amount is not a valid non-negative integer: ${receivedRaw}`,
        };
      }
      receivedMinorUnits = BigInt(receivedRaw);
    } else if (typeof receivedRaw === "string") {
      if (!/^\d+$/.test(receivedRaw.trim())) {
        return {
          verified: false,
          error: `PaymentIntent received amount string is not a valid integer: "${receivedRaw}"`,
        };
      }
      receivedMinorUnits = BigInt(receivedRaw.trim());
    } else {
      return {
        verified: false,
        error: `Unexpected type for PaymentIntent amount: ${typeof receivedRaw}`,
      };
    }
  } catch (err: any) {
    return {
      verified: false,
      error: `Failed to parse PaymentIntent received amount: ${err.message}`,
    };
  }

  if (receivedMinorUnits !== expectedMinorUnits) {
    const formattedReceived = fromMinorUnits(receivedMinorUnits, decimals);
    const formattedExpected = fromMinorUnits(expectedMinorUnits, decimals);
    return {
      verified: false,
      error: `PaymentIntent amount (${formattedReceived} ${currencyCode}) does not match expected amount (${formattedExpected} ${currencyCode})`,
    };
  }

  // 3. Verify currency (case-insensitive)
  if (intentData.currency.toUpperCase() !== currencyCode) {
    return {
      verified: false,
      error: `PaymentIntent currency '${intentData.currency.toUpperCase()}' does not match expected '${currencyCode}'`,
    };
  }

  // 4. Verify order ID association if metadata exists
  if (intentData.metadata) {
    if (intentData.metadata.orderId && intentData.metadata.orderId !== expected.orderId) {
      return {
        verified: false,
        error: `PaymentIntent associated with order '${intentData.metadata.orderId}', not current order '${expected.orderId}'`,
      };
    }
    if (intentData.metadata.restaurantId && intentData.metadata.restaurantId !== expected.restaurantId) {
      return {
        verified: false,
        error: `PaymentIntent associated with restaurant '${intentData.metadata.restaurantId}', not current restaurant '${expected.restaurantId}'`,
      };
    }
  }

  // 5. Verify livemode against configured environment
  if (credentials?.mode) {
    const isLive = intentData.livemode ?? false;
    if (credentials.mode === "live" && !isLive) {
      return {
        verified: false,
        error: "Environment mismatch: Received test-mode PaymentIntent for live production configuration",
      };
    }
    if (credentials.mode === "test" && isLive) {
      return {
        verified: false,
        error: "Environment mismatch: Received live-mode PaymentIntent for test configuration",
      };
    }
  }

  const cardDetails = intentData.charges?.data?.[0]?.payment_method_details?.card;

  return {
    verified: true,
    details: {
      paymentIntentId: intentData.id,
      amountReceived: Number(fromMinorUnits(receivedMinorUnits, decimals)),
      amountReceivedStr: fromMinorUnits(receivedMinorUnits, decimals),
      amountReceivedMinor: receivedMinorUnits,
      currency: intentData.currency.toUpperCase(),
      cardBrand: cardDetails?.brand,
      cardLastFour: cardDetails?.last4,
    },
  };
}

/**
 * Authoritatively verifies a PayPal capture server-side against provider status,
 * amount, currency and order association.
 */
export async function verifyPayPalCapture(
  captureId: string,
  expected: {
    orderId: string;
    restaurantId: string;
    amount: number | string | bigint;
    currency?: string;
  },
  credentials?: { clientId: string; clientSecret: string; mode?: string }
): Promise<{
  verified: boolean;
  error?: string;
  details?: {
    captureId: string;
    amountReceived: number;
    amountReceivedStr?: string;
    amountReceivedMinor?: bigint;
    currency: string;
  };
}> {
  if (!captureId || typeof captureId !== "string" || !captureId.trim()) {
    return { verified: false, error: "PayPal capture ID is required" };
  }

  const mock = mockPayPalCaptures.get(captureId);
  let captureData: PayPalCaptureDetails | null = mock || null;

  if (!captureData) {
    if (!credentials?.clientId || !credentials?.clientSecret) {
      return {
        verified: false,
        error: "PayPal payments are unavailable: credentials not configured or unverified capture reference",
      };
    }

    // Authenticate with PayPal OAuth 2.0 and retrieve capture from REST API
    try {
      const baseUrl = credentials.mode === "live" ? "https://api-m.paypal.com" : "https://api-m.sandbox.paypal.com";
      const auth = Buffer.from(`${credentials.clientId}:${credentials.clientSecret}`).toString("base64");
      const tokenRes = await fetch(`${baseUrl}/v1/oauth2/token`, {
        method: "POST",
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "grant_type=client_credentials",
      });

      if (!tokenRes.ok) {
        return {
          verified: false,
          error: `PayPal OAuth authentication failed with status ${tokenRes.status}`,
        };
      }

      const tokenJson = (await tokenRes.json()) as { access_token?: string };
      if (!tokenJson.access_token) {
        return {
          verified: false,
          error: "PayPal OAuth response did not contain access token",
        };
      }

      const captureRes = await fetch(`${baseUrl}/v2/payments/captures/${encodeURIComponent(captureId)}`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${tokenJson.access_token}`,
          "Content-Type": "application/json",
        },
      });

      if (!captureRes.ok) {
        const errorText = await captureRes.text();
        return {
          verified: false,
          error: `PayPal capture API verification failed with status ${captureRes.status}: ${errorText}`,
        };
      }

      captureData = (await captureRes.json()) as PayPalCaptureDetails;
    } catch (err: any) {
      return {
        verified: false,
        error: `Failed to connect to PayPal API: ${err.message}`,
      };
    }
  }

  if (captureData.status !== "COMPLETED") {
    return {
      verified: false,
      error: `PayPal capture status is '${captureData.status}', expected 'COMPLETED'`,
    };
  }

  // Exact integer minor-unit amount verification (strict mandatory currency; no fallback)
  if (!expected.currency || typeof expected.currency !== "string" || !expected.currency.trim()) {
    return {
      verified: false,
      error: "Expected transaction currency is required for PayPal capture verification",
    };
  }
  const expectedCurrency = expected.currency.toUpperCase().trim();
  if (!SUPPORTED_CURRENCIES[expectedCurrency]) {
    return {
      verified: false,
      error: `Unsupported expected transaction currency '${expectedCurrency}'`,
    };
  }
  const currencyConfig = getCurrencyConfig(expectedCurrency);
  const decimals = currencyConfig.minorUnitDecimals;

  const parseExpected = parseMonetaryInput(expected.amount, {
    maxDecimals: decimals,
    allowNegative: false,
    rounding: "reject",
  });

  if (!parseExpected.valid || parseExpected.minorUnits === undefined) {
    return {
      verified: false,
      error: `Invalid expected payment amount: ${parseExpected.error || "failed to parse amount"}`,
    };
  }

  const parseCaptured = parseMonetaryInput(captureData.amount?.value, {
    maxDecimals: decimals,
    allowNegative: false,
    rounding: "reject",
  });

  if (!parseCaptured.valid || parseCaptured.minorUnits === undefined) {
    return {
      verified: false,
      error: `Invalid captured payment amount from PayPal: ${parseCaptured.error || "failed to parse amount"}`,
    };
  }

  if (parseCaptured.minorUnits !== parseExpected.minorUnits) {
    const formattedCaptured = fromMinorUnits(parseCaptured.minorUnits, decimals);
    const formattedExpected = fromMinorUnits(parseExpected.minorUnits, decimals);
    return {
      verified: false,
      error: `PayPal capture amount (${formattedCaptured} ${expectedCurrency}) does not match expected amount (${formattedExpected} ${expectedCurrency})`,
    };
  }

  if ((captureData.amount?.currency_code || "").toUpperCase() !== expectedCurrency) {
    return {
      verified: false,
      error: `PayPal capture currency '${captureData.amount?.currency_code}' does not match expected '${expectedCurrency}'`,
    };
  }

  // Require custom_id / order association (never optional)
  if (!captureData.custom_id || typeof captureData.custom_id !== "string" || !captureData.custom_id.trim()) {
    return {
      verified: false,
      error: "PayPal capture missing required order association (custom_id)",
    };
  }

  let associatedOrderId = captureData.custom_id.trim();
  let associatedRestaurantId: string | undefined =
    captureData.restaurantId ||
    captureData.metadata?.restaurantId ||
    (captureData.invoice_id?.startsWith("rest:") ? captureData.invoice_id.slice(5) : undefined);

  if (associatedOrderId.startsWith("{")) {
    try {
      const parsedCustom = JSON.parse(associatedOrderId) as { orderId?: string; restaurantId?: string };
      associatedOrderId = parsedCustom.orderId || "";
      if (!associatedRestaurantId && parsedCustom.restaurantId) {
        associatedRestaurantId = parsedCustom.restaurantId;
      }
    } catch {
      return {
        verified: false,
        error: "Malformed JSON in PayPal capture custom_id",
      };
    }
  } else if (associatedOrderId.includes(":")) {
    const parts = associatedOrderId.split(":");
    if (parts.length === 2) {
      if (!associatedRestaurantId) associatedRestaurantId = parts[0];
      associatedOrderId = parts[1];
    }
  }

  if (associatedOrderId !== expected.orderId) {
    return {
      verified: false,
      error: `PayPal capture associated with order '${associatedOrderId}', not '${expected.orderId}'`,
    };
  }

  if (associatedRestaurantId && associatedRestaurantId !== expected.restaurantId) {
    return {
      verified: false,
      error: `PayPal capture associated with restaurant '${associatedRestaurantId}', not '${expected.restaurantId}'`,
    };
  }

  return {
    verified: true,
    details: {
      captureId: captureData.id,
      amountReceived: Number(fromMinorUnits(parseCaptured.minorUnits, decimals)),
      amountReceivedStr: fromMinorUnits(parseCaptured.minorUnits, decimals),
      amountReceivedMinor: parseCaptured.minorUnits,
      currency: captureData.amount.currency_code.toUpperCase(),
    },
  };
}

/**
 * Validates external manual card terminal entries.
 * External terminals MUST be explicitly separate from gateway card transactions.
 */
export function validateManualTerminalPayment(data: {
  terminalId?: string;
  authCode?: string;
}): { valid: boolean; error?: string } {
  if (!data.terminalId || typeof data.terminalId !== "string" || !data.terminalId.trim()) {
    return {
      valid: false,
      error: "External terminal ID is required for manual terminal card payments",
    };
  }
  if (!data.authCode || typeof data.authCode !== "string" || !data.authCode.trim()) {
    return {
      valid: false,
      error: "Authorization code from terminal receipt is required for manual terminal card payments",
    };
  }
  return { valid: true };
}
