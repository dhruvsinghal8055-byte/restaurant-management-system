import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  computeCustomerMetrics,
  normalizeEmail,
  normalizePhone,
  validateBirthday,
} from "../server/crm-routes";
import { resolveEffectivePermissions } from "../server/auth/roles";
import { hasPermission } from "../client/src/components/protected-route";

test("CRM Customer Foundation - normalization and birthday validation", () => {
  assert.equal(normalizePhone(" +1 (555) 123-4567 "), "+15551234567");
  assert.equal(normalizePhone("555-0100"), "5550100");
  assert.equal(normalizePhone("   "), null);
  assert.equal(normalizePhone(null), null);

  assert.equal(normalizeEmail("  Guest@Example.COM "), "guest@example.com");
  assert.equal(normalizeEmail(""), null);
  assert.equal(normalizeEmail(undefined), null);

  assert.deepEqual(validateBirthday("1995-04-12"), { valid: true, value: "1995-04-12" });
  assert.deepEqual(validateBirthday(""), { valid: true, value: null });
  assert.equal(validateBirthday("1995-02-30").valid, false);
  assert.equal(validateBirthday("2999-01-01").valid, false);
  assert.equal(validateBirthday("04/12/1995").valid, false);
});

test("CRM Customer Foundation - visit history & lifetime spend count only completed orders", () => {
  const metrics = computeCustomerMetrics([
    { status: "completed", total: "25.50", completedAt: "2026-12-01T12:00:00Z", createdAt: "2026-12-01T11:30:00Z" },
    { status: "completed", total: "14.50", completedAt: "2026-12-05T18:00:00Z", createdAt: "2026-12-05T17:30:00Z" },
    { status: "pending", total: "99.00", createdAt: "2026-12-06T10:00:00Z" },
    { status: "cancelled", total: "40.00", createdAt: "2026-12-07T10:00:00Z" },
    { status: "preparing", total: "15.00", createdAt: "2026-12-08T10:00:00Z" },
  ]);

  assert.equal(metrics.visitCount, 2);
  assert.equal(metrics.lifetimeSpend, "40.00");
  assert.equal(metrics.lastVisitAt, "2026-12-05T18:00:00.000Z");

  const empty = computeCustomerMetrics([{ status: "cancelled", total: "50.00" }]);
  assert.equal(empty.visitCount, 0);
  assert.equal(empty.lifetimeSpend, "0.00");
  assert.equal(empty.lastVisitAt, null);
});

test("CRM Customer Foundation - RBAC permissions enforce role boundaries", () => {
  const managerPerms = resolveEffectivePermissions("manager", []);
  const serverPerms = resolveEffectivePermissions("server", []);
  const cashierPerms = resolveEffectivePermissions("cashier", []);
  const kitchenPerms = resolveEffectivePermissions("kitchen", []);

  assert.equal(hasPermission(managerPerms, "customers:read"), true);
  assert.equal(hasPermission(managerPerms, "customers:create"), true);
  assert.equal(hasPermission(managerPerms, "customers:update"), true);

  assert.equal(hasPermission(serverPerms, "customers:read"), true);
  assert.equal(hasPermission(serverPerms, "customers:create"), true);
  assert.equal(hasPermission(serverPerms, "customers:update"), false);

  assert.equal(hasPermission(cashierPerms, "customers:read"), true);
  assert.equal(hasPermission(cashierPerms, "customers:create"), true);
  assert.equal(hasPermission(cashierPerms, "customers:update"), false);

  assert.equal(hasPermission(kitchenPerms, "customers:read"), false);
  assert.equal(hasPermission(kitchenPerms, "customers:create"), false);
});

test("CRM Customer Foundation - migration 0010, journal, and order-linking wiring", () => {
  const journal = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), "migrations/meta/_journal.json"), "utf8")
  );
  assert.ok(
    journal.entries.some((e: { idx: number; tag: string }) => e.idx === 7 && e.tag === "0010_customers")
  );

  const migSql = fs.readFileSync(
    path.resolve(process.cwd(), "migrations/0010_customers.sql"),
    "utf8"
  );
  assert.match(migSql, /customers_restaurant_phone_uq/);
  assert.match(migSql, /customers_restaurant_email_uq/);
  assert.match(migSql, /orders_customer_tenant_fk/);

  const routesSrc = fs.readFileSync(path.resolve(process.cwd(), "server/routes.ts"), "utf8");
  assert.match(routesSrc, /registerCrmRoutes\(app\)/);
  assert.match(routesSrc, /resolveOrderCustomerLink\(/);

  const customersPageSrc = fs.readFileSync(
    path.resolve(process.cwd(), "client/src/pages/dashboard/customers.tsx"),
    "utf8"
  );
  assert.match(customersPageSrc, /\/api\/restaurants\/\$\{restaurantId\}\/customers/);
});
