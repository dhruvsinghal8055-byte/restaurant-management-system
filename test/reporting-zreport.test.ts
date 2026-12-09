import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  buildCsvDocument,
  computeCogsMarginReport,
  computeExceptionsAudit,
  computeStaffPerformanceReport,
  computeWasteAdjustedFoodCost,
  computeZReportSummary,
  escapeCsvCell,
} from "../server/reporting-routes";
import { requirePermission, requireRestaurantAccess } from "../server/auth/middleware";
import { resolveEffectivePermissions } from "../server/auth/roles";

test("Z-Report exact BigInt arithmetic across POS, QR, and Online channels + cash drawer variance", () => {
  const result = computeZReportSummary({
    ordersRows: [
      {
        source: "pos",
        status: "completed",
        subtotal: "100.00",
        taxAmount: "10.00",
        tipAmount: "5.00",
        discountAmount: "5.00",
        loyaltyDiscountAmount: "2.00",
        total: "108.00",
      },
      {
        source: "qr",
        status: "served",
        subtotal: "50.00",
        taxAmount: "5.00",
        tipAmount: "0.00",
        discountAmount: "0.00",
        loyaltyDiscountAmount: "0.00",
        total: "55.00",
      },
      {
        source: "online",
        status: "completed",
        subtotal: "40.00",
        taxAmount: "4.00",
        tipAmount: "2.00",
        discountAmount: "0.00",
        loyaltyDiscountAmount: "0.00",
        total: "46.00",
      },
      {
        source: "pos",
        status: "cancelled",
        subtotal: "999.00",
        taxAmount: "0.00",
        tipAmount: "0.00",
        discountAmount: "0.00",
        loyaltyDiscountAmount: "0.00",
        total: "999.00",
      },
    ],
    paymentsRows: [
      { method: "cash", amount: "108.00", tipAmount: "0.00", status: "completed" },
      { method: "card", amount: "55.00", tipAmount: "0.00", status: "completed" },
      { method: "cash", amount: "46.00", tipAmount: "0.00", status: "completed" },
      { method: "cash", amount: "999.00", tipAmount: "0.00", status: "pending" },
    ],
    refundsRows: [
      { amount: "8.00", status: "completed", method: "cash" },
    ],
    decimals: 2,
    openingCashMinor: BigInt(10000), // 100.00
    countedCashMinor: BigInt(24500), // 245.00 (expected: 100 + 154 - 8 = 246.00 -> variance -1.00)
  });

  assert.equal(result.summary.totalOrders, 3);
  assert.equal(result.summary.cancelledOrders, 1);
  assert.equal(result.summary.subtotal, "190.00");
  assert.equal(result.summary.taxes, "19.00");
  assert.equal(result.summary.tips, "7.00");
  assert.equal(result.summary.discounts, "7.00");
  assert.equal(result.summary.refunds, "8.00");
  assert.equal(result.summary.grossSales, "216.00");
  assert.equal(result.summary.netSales, "201.00");
  assert.equal(result.summary.totalCollected, "209.00");

  assert.deepEqual(
    result.channels.map((c) => ({ channel: c.channel, ordersCount: c.ordersCount, netSales: c.netSales })),
    [
      { channel: "pos", ordersCount: 1, netSales: "108.00" },
      { channel: "qr", ordersCount: 1, netSales: "55.00" },
      { channel: "online", ordersCount: 1, netSales: "46.00" },
    ]
  );

  assert.deepEqual(result.paymentMethods, [
    { method: "card", count: 1, amount: "55.00" },
    { method: "cash", count: 2, amount: "154.00" },
  ]);

  assert.equal(result.cashDrawer.openingCash, "100.00");
  assert.equal(result.cashDrawer.cashCollected, "154.00");
  assert.equal(result.cashDrawer.cashRefunds, "8.00");
  assert.equal(result.cashDrawer.expectedCash, "246.00");
  assert.equal(result.cashDrawer.countedCash, "245.00");
  assert.equal(result.cashDrawer.variance, "-1.00");
});

test("Z-Report enforces reports:read RBAC, tenant isolation, and UI/route wiring", async () => {
  const cashierPerms = resolveEffectivePermissions("cashier", []);
  const managerPerms = resolveEffectivePermissions("manager", []);
  assert.equal(cashierPerms.includes("reports:read"), false);
  assert.equal(managerPerms.includes("reports:read"), true);

  const runGuard = (
    mw: any,
    perms: string[],
    restaurantIdParam: string
  ): Promise<{ statusCode: number; calledNext: boolean }> =>
    new Promise((resolve) => {
      const req: any = {
        params: { restaurantId: restaurantIdParam },
        user: {
          userId: "u1",
          restaurantId: "rest-a",
          roleId: "r1",
          roleName: "staff",
          permissions: perms,
          isSuperAdmin: false,
        },
      };
      let statusCode = 200;
      const res: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json() {
          resolve({ statusCode, calledNext: false });
          return this;
        },
      };
      mw(req, res, () => resolve({ statusCode, calledNext: true }));
    });

  const cashierDenied = await runGuard(requirePermission("reports:read"), cashierPerms, "rest-a");
  assert.equal(cashierDenied.calledNext, false);
  assert.equal(cashierDenied.statusCode, 403);

  const managerOk = await runGuard(requirePermission("reports:read"), managerPerms, "rest-a");
  assert.equal(managerOk.calledNext, true);

  const crossTenantDenied = await runGuard(requireRestaurantAccess, managerPerms, "rest-b");
  assert.equal(crossTenantDenied.calledNext, false);
  assert.equal(crossTenantDenied.statusCode, 403);

  const routesSrc = fs.readFileSync(path.resolve("server/reporting-routes.ts"), "utf8");
  assert.match(routesSrc, /\/reports\/z-report/);
  assert.match(routesSrc, /\/reports\/shift-close/);
  assert.match(routesSrc, /\/reports\/shift-closes/);
  assert.match(routesSrc, /action:\s*"shift\.close"/);

  const reportsUiSrc = fs.readFileSync(
    path.resolve("client/src/pages/dashboard/reports.tsx"),
    "utf8"
  );
  assert.match(reportsUiSrc, /ZReportShiftClosePanel/);
  assert.match(reportsUiSrc, /tab-reports-zreport/);
});

test("Reporting M2 itemized COGS, gross margin, refunds, and CSV export escaping", () => {
  const cogsReport = computeCogsMarginReport({
    items: [
      {
        menuItemId: "m1",
        name: "Steak",
        categoryName: "Grill",
        quantity: 2,
        totalPrice: "60.00",
        menuCost: "12.50",
      },
      {
        menuItemId: "m2",
        name: "House Salad",
        categoryName: "Salads",
        quantity: 3,
        totalPrice: "30.00",
        menuCost: null,
        recipeUnitCostMinor: BigInt(250), // 2.50 from recipe BOM fallback
      },
    ],
    refundsRows: [{ amount: "10.00", status: "completed" }],
    decimals: 2,
  });

  // Sales: 60 + 30 = 90.00; COGS: (2 * 12.50) + (3 * 2.50) = 25.00 + 7.50 = 32.50
  // Gross Margin: 57.50 (63.88%); Net Margin after 10.00 refund: 47.50
  assert.equal(cogsReport.summary.totalUnits, 5);
  assert.equal(cogsReport.summary.totalSales, "90.00");
  assert.equal(cogsReport.summary.totalCogs, "32.50");
  assert.equal(cogsReport.summary.refunds, "10.00");
  assert.equal(cogsReport.summary.grossMargin, "57.50");
  assert.equal(cogsReport.summary.netMarginAfterRefunds, "47.50");
  assert.equal(cogsReport.summary.marginPercent, "63.88");
  assert.equal(cogsReport.items.length, 2);
  assert.equal(cogsReport.items[0].name, "Steak");
  assert.equal(cogsReport.items[0].cogs, "25.00");
  assert.equal(cogsReport.items[1].cogs, "7.50");

  // CSV escaping & formula injection neutralization
  assert.equal(escapeCsvCell('=CMD("calc")'), '"\'=CMD(""calc"")"');
  const csv = buildCsvDocument(["Item", "Amount"], [["Salad, Fresh", "10.00"]]);
  assert.equal(csv, 'Item,Amount\n"Salad, Fresh",10.00');

  const routesSrc = fs.readFileSync(path.resolve("server/reporting-routes.ts"), "utf8");
  assert.match(routesSrc, /\/reports\/cogs-margin/);
  assert.match(routesSrc, /\/reports\/export\.csv/);

  const reportsUiSrc = fs.readFileSync(
    path.resolve("client/src/pages/dashboard/reports.tsx"),
    "utf8"
  );
  assert.match(reportsUiSrc, /CogsMarginPanel/);
  assert.match(reportsUiSrc, /button-export-cogs-csv/);
});

test("Reporting M3 staff performance, void/refund exception audit, and waste-adjusted food cost", () => {
  const staff = computeStaffPerformanceReport({
    ordersRows: [
      { id: "o1", serverId: "s1", serverName: "Alice", status: "completed", total: "60.00", tipAmount: "10.00" },
      { id: "o2", serverId: "s1", serverName: "Alice", status: "served", total: "40.00", tipAmount: "0.00" },
      { id: "o3", serverId: null, serverName: null, status: "completed", total: "25.00", tipAmount: "2.00" },
      { id: "o4", serverId: "s1", serverName: "Alice", status: "cancelled", total: "99.00", tipAmount: "0.00" },
    ],
    paymentsRows: [
      { orderId: "o2", tipAmount: "5.00", status: "completed" },
      { orderId: "o2", tipAmount: "99.00", status: "pending" },
    ],
    decimals: 2,
  });

  assert.equal(staff.length, 2);
  assert.equal(staff[0].staffName, "Alice");
  assert.equal(staff[0].ordersCount, 2);
  assert.equal(staff[0].sales, "100.00");
  assert.equal(staff[0].tips, "15.00");
  assert.equal(staff[0].averageTicket, "50.00");
  assert.equal(staff[1].staffName, "Unassigned / Self-Service");
  assert.equal(staff[1].sales, "25.00");

  const exceptions = computeExceptionsAudit({
    cancelledOrders: [
      {
        id: "o4",
        orderNumber: "ORD-4",
        total: "35.00",
        cancelReason: "Customer changed mind",
        cancelledAt: "2026-12-10T11:00:00Z",
        createdAt: "2026-12-10T10:50:00Z",
      },
    ],
    refundRows: [
      {
        id: "r1",
        orderId: "o1",
        amount: "12.50",
        reason: "Cold dish",
        status: "completed",
        createdAt: "2026-12-10T12:00:00Z",
      },
    ],
    decimals: 2,
  });
  assert.equal(exceptions.cancelledCount, 1);
  assert.equal(exceptions.cancelledTotal, "35.00");
  assert.equal(exceptions.refundsCount, 1);
  assert.equal(exceptions.refundsTotal, "12.50");
  assert.equal(exceptions.events[0].type, "refund");

  const foodCost = computeWasteAdjustedFoodCost({
    totalSales: "200.00",
    theoreticalCogs: "50.00",
    wasteRows: [
      { reason: "spoilage", totalCostImpact: "6.00" },
      { reason: "preparation_waste", totalCostImpact: "4.00" },
    ],
    decimals: 2,
  });
  assert.equal(foodCost.wasteCost, "10.00");
  assert.equal(foodCost.actualFoodCost, "60.00");
  assert.equal(foodCost.wasteAdjustedMargin, "140.00");
  assert.equal(foodCost.theoreticalFoodCostPercent, "25.00");
  assert.equal(foodCost.actualFoodCostPercent, "30.00");

  const routesSrc = fs.readFileSync(path.resolve("server/reporting-routes.ts"), "utf8");
  assert.match(routesSrc, /\/reports\/operations-audit/);

  const reportsUiSrc = fs.readFileSync(
    path.resolve("client/src/pages/dashboard/reports.tsx"),
    "utf8"
  );
  assert.match(reportsUiSrc, /OperationsAuditPanel/);
  assert.match(reportsUiSrc, /tab-reports-audit/);
});
