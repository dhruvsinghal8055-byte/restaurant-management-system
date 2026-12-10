import type { Express } from "express";
import { and, desc, eq, ilike, ne, or, sql } from "drizzle-orm";
import { db, withTransactionRetry } from "./db";
import { customers, orders } from "@shared/schema";
import {
  authenticate,
  requireActiveRestaurant,
  requirePermission,
  requireRestaurantAccess,
} from "./auth/middleware";
import { getCustomerColumns, getOrderColumns, getSchemaCapabilities } from "./db-compat";

export function normalizePhone(phone?: string | null): string | null {
  if (!phone || typeof phone !== "string") return null;
  const trimmed = phone.trim();
  if (!trimmed) return null;
  const hasPlus = trimmed.startsWith("+");
  const digits = trimmed.replace(/\D/g, "");
  if (!digits) return null;
  return hasPlus ? `+${digits}` : digits;
}

export function normalizeEmail(email?: string | null): string | null {
  if (!email || typeof email !== "string") return null;
  const normalized = email.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

export function validateBirthday(
  birthday?: string | null
): { valid: true; value: string | null } | { valid: false; error: string } {
  if (birthday === undefined || birthday === null || birthday === "") {
    return { valid: true, value: null };
  }
  if (typeof birthday !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(birthday)) {
    return { valid: false, error: "birthday must be in YYYY-MM-DD format" };
  }
  const [y, m, d] = birthday.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() + 1 !== m ||
    dt.getUTCDate() !== d
  ) {
    return { valid: false, error: "birthday is not a valid calendar date" };
  }
  const todayStr = new Date().toISOString().slice(0, 10);
  if (birthday > todayStr) {
    return { valid: false, error: "birthday cannot be in the future" };
  }
  return { valid: true, value: birthday };
}

export interface CustomerMetrics {
  visitCount: number;
  lifetimeSpend: string;
  lastVisitAt: string | null;
}

export function computeCustomerMetrics(
  orderRows: Array<{
    status?: string | null;
    total?: string | null;
    completedAt?: Date | string | null;
    createdAt?: Date | string | null;
  }>
): CustomerMetrics {
  let visitCount = 0;
  let totalCents = 0;
  let latestMs: number | null = null;

  for (const row of orderRows) {
    if (row.status !== "completed") continue;
    visitCount++;
    const num = Number.parseFloat(row.total || "0");
    if (Number.isFinite(num)) {
      totalCents += Math.round(num * 100);
    }
    const ts = row.completedAt ?? row.createdAt;
    if (ts) {
      const ms = ts instanceof Date ? ts.getTime() : Date.parse(String(ts));
      if (Number.isFinite(ms) && (latestMs === null || ms > latestMs)) {
        latestMs = ms;
      }
    }
  }

  return {
    visitCount,
    lifetimeSpend: (totalCents / 100).toFixed(2),
    lastVisitAt: latestMs !== null ? new Date(latestMs).toISOString() : null,
  };
}

export async function resolveOrderCustomerLink(
  executor: Pick<typeof db, "select" | "insert">,
  restaurantId: string,
  input: {
    customerId?: string | null;
    customerName?: string | null;
    customerPhone?: string | null;
    customerEmail?: string | null;
  }
): Promise<
  | {
      ok: true;
      customerId: string | null;
      customerName: string | null;
      customerPhone: string | null;
      customerEmail: string | null;
    }
  | { ok: false; status: number; error: string }
> {
  const cleanName = typeof input.customerName === "string" ? input.customerName.trim() || null : null;
  const cleanPhone = typeof input.customerPhone === "string" ? input.customerPhone.trim() || null : null;
  const cleanEmail = typeof input.customerEmail === "string" ? input.customerEmail.trim() || null : null;

  const normPhone = normalizePhone(cleanPhone);
  const normEmail = normalizeEmail(cleanEmail);

  // Guest / walk-in checkout without contact identifiers stays unlinked
  if (!input.customerId && !normPhone && !normEmail) {
    return {
      ok: true,
      customerId: null,
      customerName: cleanName,
      customerPhone: cleanPhone,
      customerEmail: cleanEmail,
    };
  }

  const caps = await getSchemaCapabilities(executor as any);
  const custCols = getCustomerColumns(caps);

  if (input.customerId) {
    const [existing] = await executor
      .select(custCols)
      .from(customers)
      .where(and(eq(customers.id, input.customerId), eq(customers.restaurantId, restaurantId)))
      .limit(1);

    if (!existing) {
      return { ok: false, status: 400, error: "Customer not found in this restaurant" };
    }
    return {
      ok: true,
      customerId: existing.id,
      customerName: cleanName ?? existing.name,
      customerPhone: cleanPhone ?? existing.phone ?? null,
      customerEmail: cleanEmail ?? existing.email ?? null,
    };
  }

  const matchConditions = [];
  if (normPhone) matchConditions.push(eq(customers.normalizedPhone, normPhone));
  if (normEmail) matchConditions.push(eq(customers.normalizedEmail, normEmail));

  const [matched] = await executor
    .select(custCols)
    .from(customers)
    .where(and(eq(customers.restaurantId, restaurantId), or(...matchConditions)))
    .limit(1);

  if (matched) {
    return {
      ok: true,
      customerId: matched.id,
      customerName: cleanName ?? matched.name,
      customerPhone: cleanPhone ?? matched.phone ?? null,
      customerEmail: cleanEmail ?? matched.email ?? null,
    };
  }

  if (!cleanName) {
    return {
      ok: true,
      customerId: null,
      customerName: cleanName,
      customerPhone: cleanPhone,
      customerEmail: cleanEmail,
    };
  }

  try {
    const [created] = await executor
      .insert(customers)
      .values({
        restaurantId,
        name: cleanName,
        phone: cleanPhone,
        normalizedPhone: normPhone,
        email: cleanEmail,
        normalizedEmail: normEmail,
      })
      .returning(custCols);

    return {
      ok: true,
      customerId: created.id,
      customerName: cleanName,
      customerPhone: cleanPhone,
      customerEmail: cleanEmail,
    };
  } catch (err: any) {
    if (err?.code === "23505") {
      const [raced] = await executor
        .select(custCols)
        .from(customers)
        .where(and(eq(customers.restaurantId, restaurantId), or(...matchConditions)))
        .limit(1);
      if (raced) {
        return {
          ok: true,
          customerId: raced.id,
          customerName: cleanName ?? raced.name,
          customerPhone: cleanPhone ?? raced.phone ?? null,
          customerEmail: cleanEmail ?? raced.email ?? null,
        };
      }
    }
    throw err;
  }
}

export function registerCrmRoutes(app: Express): void {
  // List & search customers with completed-order visit metrics
  app.get(
    "/api/restaurants/:restaurantId/customers",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("customers:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const search = typeof req.query.search === "string" ? req.query.search.trim() : "";

        const conditions = [eq(customers.restaurantId, restaurantId)];
        if (search) {
          const pattern = `%${search}%`;
          const normPhoneSearch = normalizePhone(search);
          const searchOr = [
            ilike(customers.name, pattern),
            ilike(customers.phone, pattern),
            ilike(customers.email, pattern),
          ];
          if (normPhoneSearch) {
            searchOr.push(ilike(customers.normalizedPhone, `%${normPhoneSearch}%`));
          }
          conditions.push(or(...searchOr)!);
        }

        const caps = await getSchemaCapabilities();
        if (!caps.hasCustomersTable) {
          return res.json({ customers: [] });
        }
        const customerList = await db
          .select(getCustomerColumns(caps))
          .from(customers)
          .where(and(...conditions))
          .orderBy(desc(customers.updatedAt), customers.name);
        let metricsMap = new Map<string, CustomerMetrics>();

        if (caps.hasOrderCustomerId && customerList.length > 0) {
          const agg = await db.execute(sql`
            SELECT
              "customer_id",
              COUNT(*)::int AS visit_count,
              COALESCE(SUM(COALESCE("total", 0)), 0)::numeric(12,2)::text AS lifetime_spend,
              MAX(COALESCE("completed_at", "created_at")) AS last_visit_at
            FROM "orders"
            WHERE "restaurant_id" = ${restaurantId}
              AND "customer_id" IS NOT NULL
              AND "status" = 'completed'
            GROUP BY "customer_id"
          `);

          for (const row of agg.rows as Array<{
            customer_id: string;
            visit_count: number;
            lifetime_spend: string;
            last_visit_at: Date | string | null;
          }>) {
            metricsMap.set(row.customer_id, {
              visitCount: Number(row.visit_count) || 0,
              lifetimeSpend: row.lifetime_spend || "0.00",
              lastVisitAt: row.last_visit_at
                ? new Date(row.last_visit_at).toISOString()
                : null,
            });
          }
        }

        const enriched = customerList.map((c) => {
          const m = metricsMap.get(c.id) ?? {
            visitCount: 0,
            lifetimeSpend: "0.00",
            lastVisitAt: null,
          };
          return {
            ...c,
            ...m,
          };
        });

        res.json({ customers: enriched });
      } catch (error) {
        console.error("List customers error:", error);
        res.status(500).json({ error: "Failed to list customers" });
      }
    }
  );

  // Get single customer profile + completed-order metrics + order history
  app.get(
    "/api/restaurants/:restaurantId/customers/:customerId",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("customers:read"),
    async (req, res) => {
      try {
        const { restaurantId, customerId } = req.params;
        const caps = await getSchemaCapabilities();
        const [customer] = await db
          .select(getCustomerColumns(caps))
          .from(customers)
          .where(and(eq(customers.id, customerId), eq(customers.restaurantId, restaurantId)))
          .limit(1);

        if (!customer) {
          return res.status(404).json({ error: "Customer not found" });
        }
        let customerOrders: any[] = [];
        if (caps.hasOrderCustomerId) {
          customerOrders = await db
            .select(getOrderColumns(caps))
            .from(orders)
            .where(and(eq(orders.restaurantId, restaurantId), eq(orders.customerId, customerId)))
            .orderBy(desc(orders.createdAt));
        }

        const metrics = computeCustomerMetrics(customerOrders);
        res.json({
          customer,
          metrics,
          orders: customerOrders,
        });
      } catch (error) {
        console.error("Get customer detail error:", error);
        res.status(500).json({ error: "Failed to fetch customer details" });
      }
    }
  );

  // Create customer with per-restaurant duplicate detection
  app.post(
    "/api/restaurants/:restaurantId/customers",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("customers:create"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const { name, phone = null, email = null, birthday = null, notes = null } = req.body ?? {};

        const cleanName = typeof name === "string" ? name.trim() : "";
        if (!cleanName) {
          return res.status(400).json({ error: "Customer name is required" });
        }

        const bday = validateBirthday(birthday);
        if (!bday.valid) {
          return res.status(400).json({ error: bday.error });
        }

        const cleanPhone = typeof phone === "string" ? phone.trim() || null : null;
        const cleanEmail = typeof email === "string" ? email.trim() || null : null;
        const normPhone = normalizePhone(cleanPhone);
        const normEmail = normalizeEmail(cleanEmail);

        if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
          return res.status(400).json({ error: "Invalid email address" });
        }

        const caps = await getSchemaCapabilities();
        const custCols = getCustomerColumns(caps);

        const result = await withTransactionRetry(async (tx) => {
          if (normPhone) {
            const [dupPhone] = await tx
              .select({ id: customers.id })
              .from(customers)
              .where(
                and(eq(customers.restaurantId, restaurantId), eq(customers.normalizedPhone, normPhone))
              )
              .limit(1);
            if (dupPhone) {
              return {
                status: 409 as const,
                body: {
                  error: "A customer with this phone number already exists in this restaurant",
                  field: "phone",
                  existingCustomerId: dupPhone.id,
                },
              };
            }
          }

          if (normEmail) {
            const [dupEmail] = await tx
              .select({ id: customers.id })
              .from(customers)
              .where(
                and(eq(customers.restaurantId, restaurantId), eq(customers.normalizedEmail, normEmail))
              )
              .limit(1);
            if (dupEmail) {
              return {
                status: 409 as const,
                body: {
                  error: "A customer with this email already exists in this restaurant",
                  field: "email",
                  existingCustomerId: dupEmail.id,
                },
              };
            }
          }

          const [created] = await tx
            .insert(customers)
            .values({
              restaurantId,
              name: cleanName,
              phone: cleanPhone,
              normalizedPhone: normPhone,
              email: cleanEmail,
              normalizedEmail: normEmail,
              birthday: bday.value,
              notes: typeof notes === "string" ? notes.trim() || null : null,
            })
            .returning(custCols);

          return {
            status: 201 as const,
            body: {
              ...created,
              visitCount: 0,
              lifetimeSpend: "0.00",
              lastVisitAt: null,
            },
          };
        });

        res.status(result.status).json(result.body);
      } catch (error: any) {
        if (error?.code === "23505") {
          return res.status(409).json({
            error: "A customer with this phone or email already exists in this restaurant",
          });
        }
        console.error("Create customer error:", error);
        res.status(500).json({ error: "Failed to create customer" });
      }
    }
  );

  // Update customer with per-restaurant duplicate detection
  app.patch(
    "/api/restaurants/:restaurantId/customers/:customerId",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("customers:update"),
    async (req, res) => {
      try {
        const { restaurantId, customerId } = req.params;
        const { name, phone, email, birthday, notes } = req.body ?? {};

        if (name !== undefined && (typeof name !== "string" || !name.trim())) {
          return res.status(400).json({ error: "Customer name cannot be empty" });
        }

        if (birthday !== undefined) {
          const bday = validateBirthday(birthday);
          if (!bday.valid) {
            return res.status(400).json({ error: bday.error });
          }
        }

        if (typeof email === "string" && email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
          return res.status(400).json({ error: "Invalid email address" });
        }

        const caps = await getSchemaCapabilities();
        const custCols = getCustomerColumns(caps);

        const result = await withTransactionRetry(async (tx) => {
          const [existing] = await tx
            .select(custCols)
            .from(customers)
            .where(and(eq(customers.id, customerId), eq(customers.restaurantId, restaurantId)))
            .limit(1);

          if (!existing) {
            return { status: 404 as const, body: { error: "Customer not found" } };
          }

          const nextPhone = phone !== undefined ? (typeof phone === "string" ? phone.trim() || null : null) : existing.phone;
          const nextEmail = email !== undefined ? (typeof email === "string" ? email.trim() || null : null) : existing.email;
          const nextNormPhone = normalizePhone(nextPhone);
          const nextNormEmail = normalizeEmail(nextEmail);

          if (nextNormPhone) {
            const [dupPhone] = await tx
              .select({ id: customers.id })
              .from(customers)
              .where(
                and(
                  eq(customers.restaurantId, restaurantId),
                  eq(customers.normalizedPhone, nextNormPhone),
                  ne(customers.id, customerId)
                )
              )
              .limit(1);
            if (dupPhone) {
              return {
                status: 409 as const,
                body: {
                  error: "A customer with this phone number already exists in this restaurant",
                  field: "phone",
                  existingCustomerId: dupPhone.id,
                },
              };
            }
          }

          if (nextNormEmail) {
            const [dupEmail] = await tx
              .select({ id: customers.id })
              .from(customers)
              .where(
                and(
                  eq(customers.restaurantId, restaurantId),
                  eq(customers.normalizedEmail, nextNormEmail),
                  ne(customers.id, customerId)
                )
              )
              .limit(1);
            if (dupEmail) {
              return {
                status: 409 as const,
                body: {
                  error: "A customer with this email already exists in this restaurant",
                  field: "email",
                  existingCustomerId: dupEmail.id,
                },
              };
            }
          }

          const bdayParsed = birthday !== undefined ? validateBirthday(birthday) : null;

          const [updated] = await tx
            .update(customers)
            .set({
              name: name !== undefined ? name.trim() : existing.name,
              phone: nextPhone,
              normalizedPhone: nextNormPhone,
              email: nextEmail,
              normalizedEmail: nextNormEmail,
              birthday: bdayParsed && bdayParsed.valid ? bdayParsed.value : existing.birthday,
              notes: notes !== undefined ? (typeof notes === "string" ? notes.trim() || null : null) : existing.notes,
              updatedAt: new Date(),
            })
            .where(and(eq(customers.id, customerId), eq(customers.restaurantId, restaurantId)))
            .returning(custCols);

          return { status: 200 as const, body: updated };
        });

        res.status(result.status).json(result.body);
      } catch (error: any) {
        if (error?.code === "23505") {
          return res.status(409).json({
            error: "A customer with this phone or email already exists in this restaurant",
          });
        }
        console.error("Update customer error:", error);
        res.status(500).json({ error: "Failed to update customer" });
      }
    }
  );
}
