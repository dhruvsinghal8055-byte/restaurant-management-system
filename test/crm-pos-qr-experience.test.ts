import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { resolveOrderCustomerLink } from "../server/crm-routes";

function readWorkspaceFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), "utf8");
}

test("CRM Milestone 2 - POS order panel & orders page support customer search, quick create, and history", () => {
  const pickerSrc = readWorkspaceFile("client/src/components/pos/pos-customer-picker.tsx");
  const panelSrc = readWorkspaceFile("client/src/components/pos/pos-order-panel.tsx");
  const ordersSrc = readWorkspaceFile("client/src/pages/pos/orders.tsx");

  assert.match(pickerSrc, /input-pos-customer-search/);
  assert.match(pickerSrc, /button-pos-quick-create-customer/);
  assert.match(pickerSrc, /PosCustomerHistoryDialog/);
  assert.match(pickerSrc, /\/api\/restaurants\/\$\{restaurantId\}\/customers/);

  assert.match(panelSrc, /customerPicker\?: React\.ReactNode/);
  assert.match(panelSrc, /\{customerPicker\}/);

  assert.match(ordersSrc, /PosCustomerPicker/);
  assert.match(ordersSrc, /PosCustomerHistoryDialog/);
  assert.match(ordersSrc, /customerId: selectedCustomer\?\.id \|\| undefined/);
  assert.match(ordersSrc, /button-order-customer-history/);
});

test("CRM Milestone 2 - QR ordering offers optional phone/email while preserving guest checkout", () => {
  const qrSrc = readWorkspaceFile("client/src/pages/qr/[token].tsx");

  assert.match(qrSrc, /input-qr-customer-phone/);
  assert.match(qrSrc, /input-qr-customer-email/);
  assert.match(qrSrc, /customerPhone: customerPhone\.trim\(\) \|\| undefined/);
  assert.match(qrSrc, /customerEmail: customerEmail\.trim\(\) \|\| undefined/);
  // Guest checkout still only requires customerName.trim() (plus table if required)
  assert.match(qrSrc, /!customerName\.trim\(\)/);
});

test("CRM Milestone 2 - resolveOrderCustomerLink handles guest checkout, tenant isolation, and 23505 concurrency", async () => {
  // 1. Guest checkout without phone/email/customerId stays unlinked
  const guestExecutor = {
    select() {
      throw new Error("Should not query customers for anonymous guest");
    },
    insert() {
      throw new Error("Should not insert customer for anonymous guest");
    },
  } as any;

  const guestRes = await resolveOrderCustomerLink(guestExecutor, "rest-1", {
    customerName: "Walk-in Guest",
    customerPhone: null,
    customerEmail: null,
  });
  assert.deepEqual(guestRes, {
    ok: true,
    customerId: null,
    customerName: "Walk-in Guest",
    customerPhone: null,
    customerEmail: null,
  });

  // 2. Explicit customerId from another restaurant is rejected
  const crossTenantExecutor = {
    _getMockCapabilities: () => ({ hasCustomersTable: true, hasOrderCustomerId: true }),
    select() {
      return {
        from() {
          return {
            where() {
              return {
                limit: async () => [],
              };
            },
          };
        },
      };
    },
    insert() {
      throw new Error("Should not insert");
    },
  } as any;

  const badTenantRes = await resolveOrderCustomerLink(crossTenantExecutor, "rest-1", {
    customerId: "cust-from-rest-2",
  });
  assert.equal(badTenantRes.ok, false);
  if (!badTenantRes.ok) {
    assert.equal(badTenantRes.status, 400);
    assert.match(badTenantRes.error, /Customer not found in this restaurant/);
  }

  // 3. Concurrent checkout race (23505 on insert) falls back to existing customer
  let selectCalls = 0;
  const raceExecutor = {
    _getMockCapabilities: () => ({ hasCustomersTable: true, hasOrderCustomerId: true }),
    select() {
      return {
        from() {
          return {
            where() {
              return {
                limit: async () => {
                  selectCalls++;
                  if (selectCalls === 1) return [];
                  return [
                    {
                      id: "cust-raced-1",
                      name: "Alice",
                      phone: "+15550100",
                      email: "alice@example.com",
                    },
                  ];
                },
              };
            },
          };
        },
      };
    },
    insert() {
      return {
        values() {
          return {
            returning: async () => {
              const err: any = new Error("duplicate key");
              err.code = "23505";
              throw err;
            },
          };
        },
      };
    },
  } as any;

  const raceRes = await resolveOrderCustomerLink(raceExecutor, "rest-1", {
    customerName: "Alice",
    customerPhone: "+1 555-0100",
    customerEmail: "alice@example.com",
  });
  assert.equal(raceRes.ok, true);
  if (raceRes.ok) {
    assert.equal(raceRes.customerId, "cust-raced-1");
  }
});
