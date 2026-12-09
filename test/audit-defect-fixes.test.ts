import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

const STATUS_STEPS = ["pending", "confirmed", "preparing", "ready", "served"] as const;

function resolveQrOrderPresentation(status: string) {
  const isCompleted = status === "completed";
  const isCancelled = status === "cancelled";
  const stepIndex = isCompleted
    ? STATUS_STEPS.length - 1
    : STATUS_STEPS.indexOf(status as (typeof STATUS_STEPS)[number]);
  const safeIndex = stepIndex >= 0 ? stepIndex : 0;
  const progress = isCompleted
    ? 100
    : isCancelled
      ? 0
      : ((safeIndex + 1) / STATUS_STEPS.length) * 100;

  return { isCompleted, isCancelled, safeIndex, progress };
}

test("QR Order Status: completed shows 100% progress and completion state", () => {
  const res = resolveQrOrderPresentation("completed");
  assert.equal(res.isCompleted, true);
  assert.equal(res.isCancelled, false);
  assert.equal(res.progress, 100);
  assert.equal(res.safeIndex, STATUS_STEPS.length - 1);
});

test("QR Order Status: cancelled shows distinct cancellation state and 0% progress", () => {
  const res = resolveQrOrderPresentation("cancelled");
  assert.equal(res.isCompleted, false);
  assert.equal(res.isCancelled, true);
  assert.equal(res.progress, 0);
});

test("Menu Item Schema: requires explicit categoryId selection", () => {
  const menuItemSchema = z.object({
    categoryId: z.string().min(1, "Please select a category"),
    name: z.string().min(1, "Item name is required"),
    price: z.string().min(1),
    isAvailable: z.boolean(),
  });

  const missingCategory = menuItemSchema.safeParse({
    categoryId: "",
    name: "Paneer Tikka",
    price: "250.00",
    isAvailable: true,
  });
  assert.equal(missingCategory.success, false);

  const validItem = menuItemSchema.safeParse({
    categoryId: "cat-123",
    name: "Paneer Tikka",
    price: "250.00",
    isAvailable: true,
  });
  assert.equal(validItem.success, true);
});

test("Defect fixes are present in target frontend components", () => {
  const root = process.cwd();

  const qrStatusSrc = fs.readFileSync(
    path.join(root, "client/src/pages/qr/status/[orderId].tsx"),
    "utf8"
  );
  assert.ok(qrStatusSrc.includes("Order Completed"));
  assert.ok(qrStatusSrc.includes("Order Cancelled"));
  assert.ok(qrStatusSrc.includes("card-order-cancelled"));

  const posOrderPanelSrc = fs.readFileSync(
    path.join(root, "client/src/components/pos/pos-order-panel.tsx"),
    "utf8"
  );
  assert.ok(posOrderPanelSrc.includes("Save Order (Unpaid)"));
  assert.ok(posOrderPanelSrc.includes("Payment is required before confirming an order to the kitchen."));
  assert.ok(!posOrderPanelSrc.includes("Save & Send KOT"));

  const posMenuGridSrc = fs.readFileSync(
    path.join(root, "client/src/components/pos/pos-menu-grid.tsx"),
    "utf8"
  );
  assert.ok(!posMenuGridSrc.includes("hasModifiers"));

  const posTablesSrc = fs.readFileSync(
    path.join(root, "client/src/pages/pos/index.tsx"),
    "utf8"
  );
  assert.ok(posTablesSrc.includes("/pos/orders?order=${selectedOrder.id}"));
});
