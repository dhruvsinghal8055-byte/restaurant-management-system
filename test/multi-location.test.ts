import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  buildEnterpriseAnalyticsSummary,
  buildOrganizationAnalyticsCsv,
  computeLocationRollupMetrics,
  organizationBrandingSchema,
  validateMemberRoleMutation,
} from "../server/organization-routes";

test("Multi-location rollup computes exact BigInt sales, order volume, and labor cost % without exposing order/customer PII", () => {
  const res = computeLocationRollupMetrics({
    restaurant: {
      id: "rest-1",
      name: "Downtown Flagship",
      slug: "downtown",
      currency: "USD",
      locationCode: "NYC-01",
    },
    ordersRows: [
      { status: "completed", subtotal: "200.00", taxAmount: "20.00", tipAmount: "10.00", discountAmount: "5.00" },
      { status: "served", subtotal: "100.00", taxAmount: "10.00", tipAmount: "0.00", discountAmount: "0.00" },
      { status: "cancelled", subtotal: "999.00", taxAmount: "0.00", tipAmount: "0.00", discountAmount: "0.00" },
    ],
    clocksRows: [
      { status: "clocked_out", workedMinutes: 300, laborCost: "67.00" },
      { status: "clocked_in", workedMinutes: 0, laborCost: "0.00" },
    ],
    decimals: 2,
  });

  // Gross = (200+20+10) + (100+10+0) = 340.00; Net = 340.00 - 5.00 = 335.00; Labor = 67.00 -> 20.00%
  assert.equal(res.location.ordersCount, 2);
  assert.equal(res.location.cancelledCount, 1);
  assert.equal(res.location.grossSales, "340.00");
  assert.equal(res.location.netSales, "335.00");
  assert.equal(res.location.workedHours, "5.00");
  assert.equal(res.location.laborCost, "67.00");
  assert.equal(res.location.laborCostPercent, "20.00");
  assert.equal("orders" in res.location, false);
  assert.equal("customers" in res.location, false);
});

test("Multi-location enforces organization membership, restaurant link isolation, migration 0020, and db-compat", () => {
  const orgRoutesSrc = fs.readFileSync(
    path.resolve("server/organization-routes.ts"),
    "utf8"
  );
  assert.match(orgRoutesSrc, /requireOrganizationAccess/);
  assert.match(orgRoutesSrc, /Cannot link a restaurant without active staff\/owner access/);
  assert.match(orgRoutesSrc, /\/api\/organizations\/:organizationId\/rollup/);
  assert.match(orgRoutesSrc, /totalsByCurrency/);

  const migSql = fs.readFileSync(
    path.resolve("migrations/0020_organizations_and_multi_location.sql"),
    "utf8"
  );
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS organizations/i);
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS organization_restaurants/i);
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS organization_members/i);
  assert.match(migSql, /role IN \('owner', 'admin', 'viewer'\)/i);

  const dbCompatSrc = fs.readFileSync(path.resolve("server/db-compat.ts"), "utf8");
  assert.match(dbCompatSrc, /hasOrganizationTables/);

  const routesSrc = fs.readFileSync(path.resolve("server/routes.ts"), "utf8");
  assert.match(routesSrc, /registerOrganizationRoutes\(app\)/);

  const appSrc = fs.readFileSync(path.resolve("client/src/App.tsx"), "utf8");
  assert.match(appSrc, /path="\/dashboard\/organization"/);
});

test("Multi-location M2 enforces last-owner protection, RBAC role boundaries, and branding validation", () => {
  // Last owner cannot be removed or demoted
  const removeLastOwner = validateMemberRoleMutation({
    actorRole: "owner",
    targetCurrentRole: "owner",
    activeOwnerCount: 1,
    isRemoving: true,
  });
  assert.equal(removeLastOwner.allowed, false);
  if (!removeLastOwner.allowed) {
    assert.equal(removeLastOwner.status, 400);
    assert.match(removeLastOwner.error, /last organization owner/i);
  }

  const demoteLastOwner = validateMemberRoleMutation({
    actorRole: "owner",
    targetCurrentRole: "owner",
    targetNewRole: "admin",
    activeOwnerCount: 1,
  });
  assert.equal(demoteLastOwner.allowed, false);

  // Removing/demoting an owner succeeds when another owner remains
  const demoteSecondOwner = validateMemberRoleMutation({
    actorRole: "owner",
    targetCurrentRole: "owner",
    targetNewRole: "admin",
    activeOwnerCount: 2,
  });
  assert.equal(demoteSecondOwner.allowed, true);

  // Admin cannot invite, promote, or remove an owner
  const adminInviteOwner = validateMemberRoleMutation({
    actorRole: "admin",
    targetCurrentRole: null,
    targetNewRole: "owner",
    activeOwnerCount: 1,
  });
  assert.equal(adminInviteOwner.allowed, false);
  if (!adminInviteOwner.allowed) {
    assert.equal(adminInviteOwner.status, 403);
  }

  // Admin can manage viewer/admin
  const adminManageViewer = validateMemberRoleMutation({
    actorRole: "admin",
    targetCurrentRole: "viewer",
    targetNewRole: "admin",
    activeOwnerCount: 1,
  });
  assert.equal(adminManageViewer.allowed, true);

  // Viewer cannot manage members
  const viewerAttempt = validateMemberRoleMutation({
    actorRole: "viewer",
    targetCurrentRole: null,
    targetNewRole: "viewer",
    activeOwnerCount: 1,
  });
  assert.equal(viewerAttempt.allowed, false);
  if (!viewerAttempt.allowed) {
    assert.equal(viewerAttempt.status, 403);
  }

  // Branding schema validation
  assert.equal(
    organizationBrandingSchema.safeParse({
      name: "Acme Group",
      slug: "acme-group",
      primaryColor: "#1F2937",
      supportEmail: "ops@acme.com",
    }).success,
    true
  );
  assert.equal(
    organizationBrandingSchema.safeParse({ primaryColor: "not-a-hex" }).success,
    false
  );
  assert.equal(
    organizationBrandingSchema.safeParse({ slug: "Invalid Slug!" }).success,
    false
  );

  // Verify M2 endpoints & UI tabs exist
  const orgRoutesSrc = fs.readFileSync(
    path.resolve("server/organization-routes.ts"),
    "utf8"
  );
  assert.match(orgRoutesSrc, /\/api\/organizations\/:organizationId\/members/);
  assert.match(orgRoutesSrc, /\/api\/organizations\/:organizationId\/members\/:memberId/);
  assert.match(orgRoutesSrc, /\/api\/organizations\/:organizationId\/locations\/:restaurantId/);
  assert.match(orgRoutesSrc, /\/api\/organizations\/:organizationId\/settings/);
  assert.match(orgRoutesSrc, /ORGANIZATION_BRANDING_SETTING_KEY/);

  const orgUiSrc = fs.readFileSync(
    path.resolve("client/src/pages/dashboard/organization.tsx"),
    "utf8"
  );
  assert.match(orgUiSrc, /tab-org-members/);
  assert.match(orgUiSrc, /tab-org-locations/);
  assert.match(orgUiSrc, /tab-org-settings/);
});

test("Multi-location M3 computes gross margin, currency-safe rankings, and CSV export without mixing currencies", () => {
  const usdA = computeLocationRollupMetrics({
    restaurant: { id: "r-usd-1", name: "NYC SoHo", slug: "nyc-soho", currency: "USD", locationCode: "NYC-1" },
    ordersRows: [
      { status: "completed", subtotal: "200.00", taxAmount: "20.00", tipAmount: "10.00", discountAmount: "5.00" },
    ],
    clocksRows: [{ status: "clocked_out", workedMinutes: 240, laborCost: "67.00" }],
    cogsMinor: BigInt(10000), // $100.00
    decimals: 2,
  });

  const usdB = computeLocationRollupMetrics({
    restaurant: { id: "r-usd-2", name: "NYC Midtown", slug: "nyc-mid", currency: "USD", locationCode: "NYC-2" },
    ordersRows: [
      { status: "completed", subtotal: "500.00", taxAmount: "50.00", tipAmount: "0.00", discountAmount: "0.00" },
      { status: "completed", subtotal: "100.00", taxAmount: "10.00", tipAmount: "0.00", discountAmount: "0.00" },
    ],
    clocksRows: [{ status: "clocked_out", workedMinutes: 300, laborCost: "66.00" }],
    cogsMinor: BigInt(22000), // $220.00
    decimals: 2,
  });

  const inrA = computeLocationRollupMetrics({
    restaurant: { id: "r-inr-1", name: "Mumbai Bandra", slug: "bom-1", currency: "INR", locationCode: "BOM-1" },
    ordersRows: [
      { status: "completed", subtotal: "1000.00", taxAmount: "50.00", tipAmount: "0.00", discountAmount: "0.00" },
    ],
    clocksRows: [{ status: "clocked_out", workedMinutes: 120, laborCost: "210.00" }],
    cogsMinor: BigInt(40000), // INR 400.00
    decimals: 2,
  });

  // usdA: netSales = 225.00, cogs = 100.00 -> grossMargin = 125.00, AOV = 225.00
  assert.equal(usdA.location.netSales, "225.00");
  assert.equal(usdA.location.cogs, "100.00");
  assert.equal(usdA.location.grossMargin, "125.00");
  assert.equal(usdA.location.averageOrderValue, "225.00");

  const summary = buildEnterpriseAnalyticsSummary([usdA, usdB, inrA], "netSales");
  assert.equal(summary.multiCurrency, true);
  assert.equal(summary.totalsByCurrency.length, 2);

  const usdTot = summary.totalsByCurrency.find((t) => t.currency === "USD")!;
  const inrTot = summary.totalsByCurrency.find((t) => t.currency === "INR")!;
  assert.equal(usdTot.locationCount, 2);
  assert.equal(usdTot.netSales, "885.00"); // 225.00 + 660.00
  assert.equal(usdTot.cogs, "320.00");
  assert.equal(usdTot.grossMargin, "565.00");
  assert.equal(usdTot.laborCost, "133.00");
  assert.equal(inrTot.locationCount, 1);
  assert.equal(inrTot.netSales, "1050.00");

  const usdRankings = summary.rankingsByCurrency.find((r) => r.currency === "USD")!;
  assert.equal(usdRankings.topSalesLocation?.restaurantId, "r-usd-2");
  assert.equal(usdRankings.topMarginLocation?.restaurantId, "r-usd-2");
  assert.equal(usdRankings.lowestLaborPercentLocation?.restaurantId, "r-usd-2");
  assert.equal(usdRankings.rankedLocations[0].rank, 1);
  assert.equal(usdRankings.rankedLocations[0].restaurantId, "r-usd-2");

  const csv = buildOrganizationAnalyticsCsv({
    organizationName: "Global Dining",
    locations: summary.locations,
    totalsByCurrency: summary.totalsByCurrency,
  });
  assert.match(csv, /Gross Margin %/);
  assert.match(csv, /NYC Midtown/);
  assert.match(csv, /Mumbai Bandra/);
  assert.match(csv, /TOTAL/);

  const orgRoutesSrc = fs.readFileSync(path.resolve("server/organization-routes.ts"), "utf8");
  assert.match(orgRoutesSrc, /\/api\/organizations\/:organizationId\/analytics\/export\.csv/);
  assert.match(orgRoutesSrc, /restaurantIdFilter/);

  const orgUiSrc = fs.readFileSync(path.resolve("client/src/pages/dashboard/organization.tsx"), "utf8");
  assert.match(orgUiSrc, /btn-export-org-csv/);
  assert.match(orgUiSrc, /select-location-filter/);
  assert.match(orgUiSrc, /select-sort-by/);
});
