import test from "node:test";
import assert from "node:assert/strict";
import { hasPermission, hasAnyPermission } from "../client/src/components/protected-route";

test("Permission Guards - hasPermission with Resource Wildcards", () => {
  const managerPerms = ["orders:*", "menu:*", "tables:*", "staff:read", "reports:read"];
  
  // Manager permitted actions
  assert.equal(hasPermission(managerPerms, "orders:read"), true, "orders:* should match orders:read");
  assert.equal(hasPermission(managerPerms, "orders:create"), true, "orders:* should match orders:create");
  assert.equal(hasPermission(managerPerms, "orders:update"), true, "orders:* should match orders:update");
  assert.equal(hasPermission(managerPerms, "orders:delete"), true, "orders:* should match orders:delete");
  assert.equal(hasPermission(managerPerms, "menu:read"), true, "menu:* should match menu:read");
  assert.equal(hasPermission(managerPerms, "menu:create"), true, "menu:* should match menu:create");
  assert.equal(hasPermission(managerPerms, "tables:read"), true, "tables:* should match tables:read");
  assert.equal(hasPermission(managerPerms, "staff:read"), true, "exact staff:read should match");
  assert.equal(hasPermission(managerPerms, "reports:read"), true, "exact reports:read should match");

  // Manager restricted actions (must remain false)
  assert.equal(hasPermission(managerPerms, "payments:read"), false, "manager should not have payments:read");
  assert.equal(hasPermission(managerPerms, "payments:create"), false, "manager should not have payments:create");
  assert.equal(hasPermission(managerPerms, "admin:access"), false, "manager should not have admin:access");

  // Cashier role
  const cashierPerms = ["orders:read", "payments:*"];
  assert.equal(hasPermission(cashierPerms, "orders:read"), true, "cashier has exact orders:read");
  assert.equal(hasPermission(cashierPerms, "orders:create"), false, "cashier lacks orders:create");
  assert.equal(hasPermission(cashierPerms, "payments:read"), true, "cashier has payments:*");
  assert.equal(hasPermission(cashierPerms, "payments:create"), true, "cashier has payments:*");
  assert.equal(hasPermission(cashierPerms, "tables:read"), false, "cashier lacks tables:read");

  // Super Admin / Global wildcard
  assert.equal(hasPermission(["*"], "anything:anywhere"), true, "* matches anything");

  // Boundary cases
  assert.equal(hasPermission([], "orders:read"), false, "empty perms returns false");
  assert.equal(hasPermission(null as any, "orders:read"), false, "null perms returns false");
});

test("Permission Guards - hasAnyPermission", () => {
  const managerPerms = ["orders:*", "menu:*", "tables:*", "staff:read", "reports:read"];
  
  assert.equal(hasAnyPermission(managerPerms, ["orders:read", "payments:read"]), true);
  assert.equal(hasAnyPermission(managerPerms, ["payments:read", "admin:all"]), false);
  assert.equal(hasAnyPermission(["*"], ["foo:bar"]), true);
});
