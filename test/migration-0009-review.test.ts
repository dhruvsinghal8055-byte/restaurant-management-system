import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { diningTables, serviceRequests, insertServiceRequestSchema } from "../shared/schema";

test("migrations/meta/_journal.json has sequential idx and includes 0009", () => {
  const journalPath = path.join(process.cwd(), "migrations/meta/_journal.json");
  const journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
  assert.ok(Array.isArray(journal.entries));
  for (let i = 0; i < journal.entries.length; i++) {
    assert.equal(journal.entries[i].idx, i);
    if (i > 0) {
      assert.ok(journal.entries[i].when > journal.entries[i - 1].when);
    }
  }
  assert.ok(
    journal.entries.some((e: { tag: string }) => e.tag === "0009_waiter_assignments_and_service_requests")
  );
});

test("migration 0009 enforces cross-tenant DB integrity and audit columns", () => {
  const sqlPath = path.join(
    process.cwd(),
    "migrations/0009_waiter_assignments_and_service_requests.sql"
  );
  const sql = fs.readFileSync(sqlPath, "utf8");
  assert.ok(sql.includes('"assigned_server_id" varchar'));
  assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS "service_requests"'));
  assert.ok(sql.includes("CHECK (\"request_type\" IN ('waiter_call', 'bill_request', 'water_cutlery', 'assistance'))"));
  assert.ok(sql.includes("CHECK (\"status\" IN ('open', 'acknowledged', 'resolved', 'cancelled'))"));
  assert.ok(sql.includes('"cancelled_by" varchar'));
  assert.ok(sql.includes('"cancelled_at" timestamp'));
  assert.ok(sql.includes("trg_dining_tables_server_tenant_integrity"));
  assert.ok(sql.includes("trg_service_requests_tenant_integrity"));
});

test("shared/schema.ts exposes diningTables.assignedServerId and serviceRequests", () => {
  assert.ok(diningTables.assignedServerId);
  assert.ok(serviceRequests.cancelledBy);
  assert.ok(serviceRequests.cancelledAt);
  const parsed = insertServiceRequestSchema.safeParse({
    restaurantId: "rest-1",
    requestType: "waiter_call",
    status: "open",
    source: "qr",
  });
  assert.equal(parsed.success, true);
});
