import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import { formatCurrency, getCurrencySymbol, DEFAULT_CURRENCY_CODE } from "../shared/currency";
import { formatPrice } from "../client/src/lib/currency";

const BASE_URL = process.env.TEST_API_URL || "http://localhost:5005";
const RESTAURANT_ID = "c83e373f-c04c-49ec-b3f7-bb96466bbe5a"; // The Flying Fork

async function makeRequest(
  urlPath: string,
  method = "GET",
  data?: any,
  token?: string
): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = {
    "x-test-client": "true",
  };
  if (data) headers["Content-Type"] = "application/json";
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const res = await fetch(`${BASE_URL}${urlPath}`, {
    method,
    headers,
    body: data ? JSON.stringify(data) : undefined,
  });

  let parsed: any = null;
  try {
    parsed = await res.json();
  } catch {}
  return { status: res.status, data: parsed };
}

describe("Indian Currency & Regional Localization Audit", () => {
  let superAdminToken: string;
  let managerToken: string;

  before(async () => {
    // Login as Super Admin
    const superAdminRes = await makeRequest("/api/auth/login", "POST", {
      email: "admin@restaurantos.dev",
      password: "adminpassword123",
    });
    if (superAdminRes.status === 200) {
      superAdminToken = superAdminRes.data.accessToken;
    }

    // Login as John Manager
    const managerRes = await makeRequest("/api/auth/login", "POST", {
      email: "john@flyingfork.com",
      password: "staff123",
    });
    if (managerRes.status === 200) {
      managerToken = managerRes.data.accessToken;
    }
  });

  test("1. DEFAULT_CURRENCY_CODE is INR and currency symbol is ₹", () => {
    assert.equal(DEFAULT_CURRENCY_CODE, "INR");
    assert.equal(getCurrencySymbol("INR"), "₹");
    assert.equal(getCurrencySymbol(), "₹");
  });

  test("2. formatPrice client helper formats numbers in Indian numbering grouping (Lakhs & Crores)", () => {
    // 500 Rupees
    assert.equal(formatPrice(500, "INR"), "₹500.00");
    // 1,250 Rupees
    assert.equal(formatPrice("1250", "INR"), "₹1,250.00");
    // 1.5 Lakh Rupees (1,50,000)
    assert.equal(formatPrice(150000, "INR"), "₹1,50,000.00");
    // 1 Crore Rupees (1,00,00,000)
    assert.equal(formatPrice("10000000.00", "INR"), "₹1,00,00,000.00");
    // Zero
    assert.equal(formatPrice(0, "INR"), "₹0.00");
    // Default when currency is omitted
    assert.equal(formatPrice(250), "₹250.00");
  });

  test("3. /api/auth/me returns restaurant currency dynamically", async () => {
    assert.ok(managerToken, "Manager token must be available");
    const meRes = await makeRequest("/api/auth/me", "GET", null, managerToken);
    assert.equal(meRes.status, 200);
    assert.ok(meRes.data.currentRestaurant);
    assert.ok(meRes.data.currentRestaurant.currency, "Current restaurant must have a currency property");
    // Flying Fork was originally USD, verifying currency field is faithfully returned
    assert.equal(meRes.data.currentRestaurant.currency, "USD");
  });

  test("4. Newly created restaurant defaults to INR currency and Asia/Kolkata timezone", async () => {
    if (!superAdminToken) return;

    const slug = `indian-dhaba-${Date.now()}`;
    const adminEmail = `dhaba-admin-${Date.now()}@example.in`;

    const createRes = await makeRequest(
      "/api/admin/restaurants",
      "POST",
      {
        name: "Punjab Da Dhaba",
        slug,
        adminEmail,
        adminFirstName: "Rajesh",
        adminLastName: "Kumar",
        adminPassword: "Password123!",
        subscriptionDuration: "12",
      },
      superAdminToken
    );

    assert.equal(createRes.status, 201);
    const createdRestaurant = createRes.data.restaurant;
    assert.ok(createdRestaurant);
    assert.equal(createdRestaurant.currency, "INR", "Default currency must be INR");
    assert.equal(createdRestaurant.timezone, "Asia/Kolkata", "Default timezone must be Asia/Kolkata");
    assert.equal(createdRestaurant.country, "IN", "Default country must be IN");
  });

  test("5. Historical order POS-20261120-0001 remains completely unchanged", async () => {
    assert.ok(managerToken, "Manager token must be available");
    const histRes = await makeRequest(
      `/api/restaurants/${RESTAURANT_ID}/orders/2c2d8b20-e0af-4f0e-a5f0-928ab3d183b9`,
      "GET",
      null,
      managerToken
    );

    assert.equal(histRes.status, 200);
    const histOrder = histRes.data.order || histRes.data;
    assert.equal(histOrder.orderNumber, "POS-20261120-0001");
    assert.equal(histOrder.total, "16.00");
    assert.equal(histOrder.status, "completed");
  });
});
