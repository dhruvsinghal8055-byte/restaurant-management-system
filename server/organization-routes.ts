import type { Express, NextFunction, Request, Response } from "express";
import { and, asc, eq, gte, inArray, lte, or } from "drizzle-orm";
import { z } from "zod";
import {
  inventoryItems,
  menuItemRecipes,
  menuItems,
  orderItems,
  orderRefunds,
  organizationMembers,
  organizationRestaurants,
  organizations,
  orders,
  restaurants,
  restaurantSettings,
  restaurantUsers,
  staffTimeClocks,
  users,
} from "@shared/schema";
import { fromMinorUnits, parseMonetaryInput } from "@shared/math";
import { db } from "./db";
import { getSchemaCapabilities, validateImmutableTransactionCurrency } from "./db-compat";
import { authenticate } from "./auth/middleware";
import {
  buildCsvDocument,
  computeCogsMarginReport,
  formatMarginPercent,
} from "./reporting-routes";

export interface OrganizationLocationRollup {
  restaurantId: string;
  restaurantName: string;
  slug: string;
  locationCode: string | null;
  currency: string;
  ordersCount: number;
  cancelledCount: number;
  grossSales: string;
  netSales: string;
  averageOrderValue: string;
  cogs: string;
  grossMargin: string;
  grossMarginPercent: string;
  workedHours: string;
  laborCost: string;
  laborCostPercent: string;
}

export interface ComputedLocationRollupInternal {
  location: OrganizationLocationRollup;
  decimals: number;
  netSalesMinor: bigint;
  grossSalesMinor: bigint;
  cogsMinor: bigint;
  grossMarginMinor: bigint;
  laborCostMinor: bigint;
  workedMinutes: number;
}

export function computeLocationRollupMetrics(params: {
  restaurant: {
    id: string;
    name: string;
    slug: string;
    currency: string;
    locationCode: string | null;
  };
  ordersRows: Array<{
    status: string | null;
    subtotal: string | null;
    taxAmount: string | null;
    tipAmount: string | null;
    discountAmount: string | null;
  }>;
  clocksRows: Array<{
    status: string;
    workedMinutes: number;
    laborCost: string | null;
  }>;
  cogsMinor?: bigint;
  decimals: number;
}): ComputedLocationRollupInternal {
  let ordersCount = 0;
  let cancelledCount = 0;
  let grossSalesMinor = BigInt(0);
  let netSalesMinor = BigInt(0);

  for (const o of params.ordersRows) {
    if (o.status === "cancelled") {
      cancelledCount += 1;
      continue;
    }
    ordersCount += 1;
    const sub =
      parseMonetaryInput(o.subtotal || "0.00", { maxDecimals: params.decimals, allowNegative: false })
        .minorUnits ?? BigInt(0);
    const tax =
      parseMonetaryInput(o.taxAmount || "0.00", { maxDecimals: params.decimals, allowNegative: false })
        .minorUnits ?? BigInt(0);
    const tip =
      parseMonetaryInput(o.tipAmount || "0.00", { maxDecimals: params.decimals, allowNegative: false })
        .minorUnits ?? BigInt(0);
    const disc =
      parseMonetaryInput(o.discountAmount || "0.00", { maxDecimals: params.decimals, allowNegative: false })
        .minorUnits ?? BigInt(0);
    const gross = sub + tax + tip;
    grossSalesMinor += gross;
    netSalesMinor += gross - disc;
  }

  let workedMinutes = 0;
  let laborCostMinor = BigInt(0);
  for (const c of params.clocksRows) {
    if (c.status !== "clocked_out") continue;
    workedMinutes += Math.max(0, c.workedMinutes || 0);
    const parsedCost = parseMonetaryInput(c.laborCost || "0.00", {
      maxDecimals: params.decimals,
      allowNegative: false,
    });
    if (parsedCost.valid && parsedCost.minorUnits !== undefined) {
      laborCostMinor += parsedCost.minorUnits;
    }
  }

  const cogsMinor = params.cogsMinor ?? BigInt(0);
  const grossMarginMinor = netSalesMinor - cogsMinor;
  const aovMinor = ordersCount > 0 ? netSalesMinor / BigInt(ordersCount) : BigInt(0);

  return {
    location: {
      restaurantId: params.restaurant.id,
      restaurantName: params.restaurant.name,
      slug: params.restaurant.slug,
      locationCode: params.restaurant.locationCode,
      currency: params.restaurant.currency,
      ordersCount,
      cancelledCount,
      grossSales: fromMinorUnits(grossSalesMinor, params.decimals),
      netSales: fromMinorUnits(netSalesMinor, params.decimals),
      averageOrderValue: fromMinorUnits(aovMinor, params.decimals),
      cogs: fromMinorUnits(cogsMinor, params.decimals),
      grossMargin: fromMinorUnits(grossMarginMinor, params.decimals),
      grossMarginPercent: formatMarginPercent(grossMarginMinor, netSalesMinor),
      workedHours: (workedMinutes / 60).toFixed(2),
      laborCost: fromMinorUnits(laborCostMinor, params.decimals),
      laborCostPercent: formatMarginPercent(laborCostMinor, netSalesMinor),
    },
    decimals: params.decimals,
    netSalesMinor,
    grossSalesMinor,
    cogsMinor,
    grossMarginMinor,
    laborCostMinor,
    workedMinutes,
  };
}

export type EnterpriseSortField =
  | "netSales"
  | "ordersCount"
  | "grossMargin"
  | "laborCostPercent";

export function buildEnterpriseAnalyticsSummary(
  computedLocations: ComputedLocationRollupInternal[],
  sortBy: EnterpriseSortField = "netSales"
) {
  const currencyAggMap = new Map<
    string,
    {
      decimals: number;
      locationCount: number;
      ordersCount: number;
      netSalesMinor: bigint;
      grossSalesMinor: bigint;
      cogsMinor: bigint;
      grossMarginMinor: bigint;
      laborCostMinor: bigint;
      workedMinutes: number;
      items: ComputedLocationRollupInternal[];
    }
  >();

  for (const item of computedLocations) {
    const currency = item.location.currency;
    const agg = currencyAggMap.get(currency) || {
      decimals: item.decimals,
      locationCount: 0,
      ordersCount: 0,
      netSalesMinor: BigInt(0),
      grossSalesMinor: BigInt(0),
      cogsMinor: BigInt(0),
      grossMarginMinor: BigInt(0),
      laborCostMinor: BigInt(0),
      workedMinutes: 0,
      items: [],
    };
    agg.locationCount += 1;
    agg.ordersCount += item.location.ordersCount;
    agg.netSalesMinor += item.netSalesMinor;
    agg.grossSalesMinor += item.grossSalesMinor;
    agg.cogsMinor += item.cogsMinor;
    agg.grossMarginMinor += item.grossMarginMinor;
    agg.laborCostMinor += item.laborCostMinor;
    agg.workedMinutes += item.workedMinutes;
    agg.items.push(item);
    currencyAggMap.set(currency, agg);
  }

  const compareWithinCurrency = (
    a: ComputedLocationRollupInternal,
    b: ComputedLocationRollupInternal
  ): number => {
    if (sortBy === "ordersCount") {
      return b.location.ordersCount - a.location.ordersCount;
    }
    if (sortBy === "grossMargin") {
      if (b.grossMarginMinor !== a.grossMarginMinor) {
        return b.grossMarginMinor > a.grossMarginMinor ? 1 : -1;
      }
      return b.location.ordersCount - a.location.ordersCount;
    }
    if (sortBy === "laborCostPercent") {
      return (
        Number(a.location.laborCostPercent) - Number(b.location.laborCostPercent) ||
        b.location.ordersCount - a.location.ordersCount
      );
    }
    if (b.netSalesMinor !== a.netSalesMinor) {
      return b.netSalesMinor > a.netSalesMinor ? 1 : -1;
    }
    return b.location.ordersCount - a.location.ordersCount;
  };

  const totalsByCurrency = Array.from(currencyAggMap.entries()).map(([currency, agg]) => ({
    currency,
    locationCount: agg.locationCount,
    ordersCount: agg.ordersCount,
    grossSales: fromMinorUnits(agg.grossSalesMinor, agg.decimals),
    netSales: fromMinorUnits(agg.netSalesMinor, agg.decimals),
    cogs: fromMinorUnits(agg.cogsMinor, agg.decimals),
    grossMargin: fromMinorUnits(agg.grossMarginMinor, agg.decimals),
    grossMarginPercent: formatMarginPercent(agg.grossMarginMinor, agg.netSalesMinor),
    workedHours: (agg.workedMinutes / 60).toFixed(2),
    laborCost: fromMinorUnits(agg.laborCostMinor, agg.decimals),
    laborCostPercent: formatMarginPercent(agg.laborCostMinor, agg.netSalesMinor),
  }));

  const rankingsByCurrency = Array.from(currencyAggMap.entries()).map(([currency, agg]) => {
    const bySales = [...agg.items].sort((a, b) =>
      b.netSalesMinor !== a.netSalesMinor
        ? b.netSalesMinor > a.netSalesMinor
          ? 1
          : -1
        : b.location.ordersCount - a.location.ordersCount
    );
    const byMargin = [...agg.items].sort((a, b) =>
      b.grossMarginMinor !== a.grossMarginMinor
        ? b.grossMarginMinor > a.grossMarginMinor
          ? 1
          : -1
        : Number(b.location.grossMarginPercent) - Number(a.location.grossMarginPercent)
    );
    const byLaborEfficiency = [...agg.items]
      .filter((x) => x.location.ordersCount > 0)
      .sort((a, b) => Number(a.location.laborCostPercent) - Number(b.location.laborCostPercent));

    return {
      currency,
      topSalesLocation: bySales[0]?.location ?? null,
      topMarginLocation: byMargin[0]?.location ?? null,
      lowestLaborPercentLocation: byLaborEfficiency[0]?.location ?? null,
      rankedLocations: [...agg.items].sort(compareWithinCurrency).map((item, idx) => ({
        rank: idx + 1,
        ...item.location,
      })),
    };
  });

  // Sort flat locations list: if single currency, sort directly; if multi-currency, group by currency then rank
  const sortedLocations =
    currencyAggMap.size <= 1
      ? [...computedLocations].sort(compareWithinCurrency).map((item, idx) => ({
          rank: idx + 1,
          ...item.location,
        }))
      : rankingsByCurrency.flatMap((group) => group.rankedLocations);

  return {
    locations: sortedLocations,
    totalsByCurrency,
    rankingsByCurrency,
    multiCurrency: currencyAggMap.size > 1,
  };
}

export function buildOrganizationAnalyticsCsv(params: {
  organizationName: string;
  locations: Array<OrganizationLocationRollup & { rank?: number }>;
  totalsByCurrency: Array<{
    currency: string;
    locationCount: number;
    ordersCount: number;
    grossSales: string;
    netSales: string;
    cogs: string;
    grossMargin: string;
    grossMarginPercent: string;
    workedHours: string;
    laborCost: string;
    laborCostPercent: string;
  }>;
}): string {
  const headers = [
    "Rank",
    "Location",
    "Code",
    "Currency",
    "Orders",
    "Cancelled",
    "Gross Sales",
    "Net Sales",
    "Average Order Value",
    "COGS",
    "Gross Margin",
    "Gross Margin %",
    "Worked Hours",
    "Labor Cost",
    "Labor Cost %",
  ];
  const rows: Array<Array<unknown>> = params.locations.map((loc, idx) => [
    loc.rank ?? idx + 1,
    loc.restaurantName,
    loc.locationCode || "",
    loc.currency,
    loc.ordersCount,
    loc.cancelledCount,
    loc.grossSales,
    loc.netSales,
    loc.averageOrderValue,
    loc.cogs,
    loc.grossMargin,
    `${loc.grossMarginPercent}%`,
    loc.workedHours,
    loc.laborCost,
    `${loc.laborCostPercent}%`,
  ]);

  for (const tot of params.totalsByCurrency) {
    rows.push([
      "TOTAL",
      `${params.organizationName} (${tot.locationCount} locations)`,
      "",
      tot.currency,
      tot.ordersCount,
      "",
      tot.grossSales,
      tot.netSales,
      "",
      tot.cogs,
      tot.grossMargin,
      `${tot.grossMarginPercent}%`,
      tot.workedHours,
      tot.laborCost,
      `${tot.laborCostPercent}%`,
    ]);
  }

  return buildCsvDocument(headers, rows);
}

export type OrganizationRole = "owner" | "admin" | "viewer";

export const ORGANIZATION_BRANDING_SETTING_KEY = "organization_branding";

export const organizationBrandingSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  slug: z
    .string()
    .trim()
    .min(2)
    .max(80)
    .regex(/^[a-z0-9-]+$/, "Slug must contain lowercase letters, numbers, and hyphens only")
    .optional(),
  logoUrl: z.string().trim().max(500).nullable().optional(),
  primaryColor: z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{6}$/, "Primary color must be a 6-digit hex code")
    .nullable()
    .optional(),
  supportEmail: z.string().trim().email().nullable().optional(),
  supportPhone: z.string().trim().max(40).nullable().optional(),
  timezone: z.string().trim().min(1).max(100).nullable().optional(),
  brandTagline: z.string().trim().max(200).nullable().optional(),
});

export function validateMemberRoleMutation(params: {
  actorRole: OrganizationRole;
  isSuperAdmin?: boolean;
  targetCurrentRole: OrganizationRole | null;
  targetNewRole?: OrganizationRole;
  activeOwnerCount: number;
  isRemoving?: boolean;
}): { allowed: true } | { allowed: false; status: number; error: string } {
  const isOwnerActor = Boolean(params.isSuperAdmin) || params.actorRole === "owner";

  if (!isOwnerActor && params.actorRole !== "admin") {
    return { allowed: false, status: 403, error: "Organization admin or owner role required" };
  }

  // Only owners (or superAdmins) can invite, promote, demote, or remove an owner
  if (
    !isOwnerActor &&
    (params.targetCurrentRole === "owner" || params.targetNewRole === "owner")
  ) {
    return {
      allowed: false,
      status: 403,
      error: "Only an organization owner can assign or modify owner roles",
    };
  }

  // Prevent removing or demoting the last active owner
  if (
    params.targetCurrentRole === "owner" &&
    (params.isRemoving || (params.targetNewRole && params.targetNewRole !== "owner")) &&
    params.activeOwnerCount <= 1
  ) {
    return {
      allowed: false,
      status: 400,
      error: "Cannot remove or demote the last organization owner",
    };
  }

  return { allowed: true };
}

export function requireOrganizationAccess(allowedRoles: OrganizationRole[] = ["owner", "admin", "viewer"]) {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    if (req.user.isSuperAdmin) {
      (req as any).orgRole = "owner";
      return next();
    }

    const { organizationId } = req.params;
    const [org] = await db
      .select({ id: organizations.id, ownerUserId: organizations.ownerUserId, isActive: organizations.isActive })
      .from(organizations)
      .where(eq(organizations.id, organizationId));

    if (!org || !org.isActive) {
      return res.status(404).json({ error: "Organization not found" });
    }

    if (org.ownerUserId === req.user.userId) {
      (req as any).orgRole = "owner";
      return next();
    }

    const [member] = await db
      .select({ role: organizationMembers.role, isActive: organizationMembers.isActive })
      .from(organizationMembers)
      .where(
        and(
          eq(organizationMembers.organizationId, organizationId),
          eq(organizationMembers.userId, req.user.userId)
        )
      );

    if (!member || !member.isActive || !allowedRoles.includes(member.role as OrganizationRole)) {
      return res.status(403).json({
        error: "Forbidden",
        message: "Organization membership with sufficient role is required",
      });
    }

    (req as any).orgRole = member.role as OrganizationRole;
    next();
  };
}

export function registerOrganizationRoutes(app: Express): void {
  // List organizations the authenticated user owns or belongs to
  app.get("/api/organizations", authenticate, async (req, res) => {
    try {
      const caps = await getSchemaCapabilities();
      if (!caps.hasOrganizationTables) {
        return res.status(409).json({
          error: "Organizations require migration 0020_organizations_and_multi_location.sql",
        });
      }

      if (req.user!.isSuperAdmin) {
        const allOrgs = await db
          .select()
          .from(organizations)
          .where(eq(organizations.isActive, true))
          .orderBy(asc(organizations.name));
        return res.json({ organizations: allOrgs });
      }

      const memberOrgs = await db
        .select({ organizationId: organizationMembers.organizationId })
        .from(organizationMembers)
        .where(
          and(
            eq(organizationMembers.userId, req.user!.userId),
            eq(organizationMembers.isActive, true)
          )
        );
      const memberIds = memberOrgs.map((m) => m.organizationId);

      const orgRows = await db
        .select()
        .from(organizations)
        .where(
          and(
            eq(organizations.isActive, true),
            memberIds.length > 0
              ? or(
                  eq(organizations.ownerUserId, req.user!.userId),
                  inArray(organizations.id, memberIds)
                )
              : eq(organizations.ownerUserId, req.user!.userId)
          )
        )
        .orderBy(asc(organizations.name));

      res.json({ organizations: orgRows });
    } catch (error) {
      console.error("List organizations error:", error);
      res.status(500).json({ error: "Failed to load organizations" });
    }
  });

  // Create organization (owner/manager/admin)
  app.post("/api/organizations", authenticate, async (req, res) => {
    try {
      const caps = await getSchemaCapabilities();
      if (!caps.hasOrganizationTables) {
        return res.status(409).json({
          error: "Organizations require migration 0020_organizations_and_multi_location.sql",
        });
      }

      const roleName = req.user!.roleName?.toLowerCase();
      if (!req.user!.isSuperAdmin && roleName !== "admin" && roleName !== "manager") {
        return res.status(403).json({
          error: "Forbidden",
          message: "Only organization owners, managers, or admins can create organizations",
        });
      }

      const schema = z.object({
        name: z.string().trim().min(2),
        slug: z
          .string()
          .trim()
          .min(2)
          .regex(/^[a-z0-9-]+$/),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: "Invalid organization data",
          details: z.flattenError(parsed.error).fieldErrors,
        });
      }

      const created = await db.transaction(async (tx) => {
        const [org] = await tx
          .insert(organizations)
          .values({
            name: parsed.data.name,
            slug: parsed.data.slug,
            ownerUserId: req.user!.userId,
          })
          .returning();

        await tx.insert(organizationMembers).values({
          organizationId: org.id,
          userId: req.user!.userId,
          role: "owner",
        });

        return org;
      });

      res.status(201).json({ organization: created });
    } catch (error: any) {
      if (error?.code === "23505") {
        return res.status(409).json({ error: "Organization slug already exists" });
      }
      console.error("Create organization error:", error);
      res.status(500).json({ error: "Failed to create organization" });
    }
  });

  // Link a restaurant to an organization (requires user to also have active membership in target restaurant unless superAdmin)
  app.post(
    "/api/organizations/:organizationId/locations",
    authenticate,
    requireOrganizationAccess(["owner", "admin"]),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasOrganizationTables) {
          return res.status(409).json({
            error: "Organizations require migration 0020_organizations_and_multi_location.sql",
          });
        }

        const { organizationId } = req.params;
        const restaurantId =
          typeof req.body?.restaurantId === "string" ? req.body.restaurantId.trim() : "";
        const locationCode =
          typeof req.body?.locationCode === "string" ? req.body.locationCode.trim() : null;

        if (!restaurantId) {
          return res.status(400).json({ error: "restaurantId is required" });
        }

        const [rest] = await db
          .select({ id: restaurants.id, name: restaurants.name })
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));
        if (!rest) {
          return res.status(404).json({ error: "Restaurant not found" });
        }

        if (!req.user!.isSuperAdmin) {
          const [membership] = await db
            .select({ id: restaurantUsers.id, isActive: restaurantUsers.isActive })
            .from(restaurantUsers)
            .where(
              and(
                eq(restaurantUsers.restaurantId, restaurantId),
                eq(restaurantUsers.userId, req.user!.userId)
              )
            );
          if (!membership || !membership.isActive) {
            return res.status(403).json({
              error: "Forbidden",
              message: "Cannot link a restaurant without active staff/owner access",
            });
          }
        }

        const [linked] = await db
          .insert(organizationRestaurants)
          .values({
            organizationId,
            restaurantId,
            locationCode,
          })
          .onConflictDoNothing()
          .returning();

        res.status(201).json({
          message: "Location linked to organization",
          location: linked ?? { organizationId, restaurantId, locationCode },
        });
      } catch (error) {
        console.error("Link organization location error:", error);
        res.status(500).json({ error: "Failed to link location" });
      }
    }
  );

  async function fetchOrganizationEnterpriseAnalytics(params: {
    organizationId: string;
    startDateRaw?: string;
    endDateRaw?: string;
    restaurantIdFilter?: string;
    sortByRaw?: string;
  }) {
    const caps = await getSchemaCapabilities();
    if (!caps.hasOrganizationTables) {
      return {
        status: 409 as const,
        error: "Organizations require migration 0020_organizations_and_multi_location.sql",
      };
    }

    const [org] = await db
      .select({ id: organizations.id, name: organizations.name, slug: organizations.slug })
      .from(organizations)
      .where(eq(organizations.id, params.organizationId));

    if (!org) {
      return { status: 404 as const, error: "Organization not found" };
    }

    const now = new Date();
    const defaultStart = new Date(now);
    defaultStart.setDate(defaultStart.getDate() - 30);
    defaultStart.setHours(0, 0, 0, 0);

    const startDate = params.startDateRaw ? new Date(params.startDateRaw) : defaultStart;
    const endDate = params.endDateRaw ? new Date(params.endDateRaw) : now;
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
      return { status: 400 as const, error: "Invalid startDate or endDate" };
    }

    const sortBy: EnterpriseSortField =
      params.sortByRaw === "ordersCount" ||
      params.sortByRaw === "grossMargin" ||
      params.sortByRaw === "laborCostPercent"
        ? params.sortByRaw
        : "netSales";

    const allLinkedLocations = await db
      .select({
        id: restaurants.id,
        name: restaurants.name,
        slug: restaurants.slug,
        currency: restaurants.currency,
        locationCode: organizationRestaurants.locationCode,
      })
      .from(organizationRestaurants)
      .innerJoin(restaurants, eq(organizationRestaurants.restaurantId, restaurants.id))
      .where(eq(organizationRestaurants.organizationId, params.organizationId))
      .orderBy(asc(restaurants.name));

    const filterId =
      params.restaurantIdFilter && params.restaurantIdFilter !== "all"
        ? params.restaurantIdFilter.trim()
        : null;

    if (filterId && !allLinkedLocations.some((l) => l.id === filterId)) {
      return {
        status: 404 as const,
        error: "Selected location is not linked to this organization",
      };
    }

    const targetLocations = filterId
      ? allLinkedLocations.filter((l) => l.id === filterId)
      : allLinkedLocations;

    const computedList: ComputedLocationRollupInternal[] = [];

    for (const loc of targetLocations) {
      const currCheck = validateImmutableTransactionCurrency(loc.currency, "restaurant");
      const decimals = currCheck.decimals ?? 2;
      const currency = currCheck.currency || loc.currency || "USD";

      const locOrders = await db
        .select({
          status: orders.status,
          subtotal: orders.subtotal,
          taxAmount: orders.taxAmount,
          tipAmount: orders.tipAmount,
          discountAmount: orders.discountAmount,
        })
        .from(orders)
        .where(
          and(
            eq(orders.restaurantId, loc.id),
            gte(orders.createdAt, startDate),
            lte(orders.createdAt, endDate)
          )
        );

      const locOrderItems = await db
        .select({
          menuItemId: orderItems.menuItemId,
          name: orderItems.name,
          quantity: orderItems.quantity,
          totalPrice: orderItems.totalPrice,
          status: orderItems.status,
          orderStatus: orders.status,
          menuCost: menuItems.cost,
        })
        .from(orderItems)
        .innerJoin(orders, eq(orderItems.orderId, orders.id))
        .leftJoin(menuItems, eq(orderItems.menuItemId, menuItems.id))
        .where(
          and(
            eq(orders.restaurantId, loc.id),
            gte(orders.createdAt, startDate),
            lte(orders.createdAt, endDate)
          )
        );

      const activeItems = locOrderItems.filter(
        (i) => i.status !== "cancelled" && i.orderStatus !== "cancelled"
      );

      const menuItemIds = Array.from(
        new Set(activeItems.map((i) => i.menuItemId).filter((id): id is string => Boolean(id)))
      );
      const recipeCostMap = new Map<string, bigint>();
      if (menuItemIds.length > 0) {
        const recipeRows = await db
          .select({
            menuItemId: menuItemRecipes.menuItemId,
            qty: menuItemRecipes.quantity,
            costPerUnit: inventoryItems.costPerUnit,
          })
          .from(menuItemRecipes)
          .innerJoin(inventoryItems, eq(menuItemRecipes.inventoryItemId, inventoryItems.id))
          .where(
            and(
              eq(menuItemRecipes.restaurantId, loc.id),
              inArray(menuItemRecipes.menuItemId, menuItemIds)
            )
          );
        const scale = 10 ** decimals;
        for (const r of recipeRows) {
          const unitCost = Number(r.costPerUnit || 0);
          const qtyReq = Number(r.qty || 0);
          if (Number.isFinite(unitCost) && Number.isFinite(qtyReq) && unitCost > 0 && qtyReq > 0) {
            const minor = BigInt(Math.round(unitCost * qtyReq * scale));
            recipeCostMap.set(r.menuItemId, (recipeCostMap.get(r.menuItemId) ?? BigInt(0)) + minor);
          }
        }
      }

      const locRefunds = caps.hasOrderRefunds
        ? await db
            .select({ amount: orderRefunds.amount, status: orderRefunds.status })
            .from(orderRefunds)
            .where(
              and(
                eq(orderRefunds.restaurantId, loc.id),
                gte(orderRefunds.createdAt, startDate),
                lte(orderRefunds.createdAt, endDate)
              )
            )
        : [];

      const cogsReport = computeCogsMarginReport({
        items: activeItems.map((item) => ({
          menuItemId: item.menuItemId,
          name: item.name,
          categoryName: null,
          quantity: item.quantity,
          totalPrice: item.totalPrice,
          menuCost: item.menuCost,
          status: item.status,
          recipeUnitCostMinor: item.menuItemId ? recipeCostMap.get(item.menuItemId) : undefined,
        })),
        refundsRows: locRefunds,
        decimals,
      });

      const cogsMinor =
        parseMonetaryInput(cogsReport.summary.totalCogs, {
          maxDecimals: decimals,
          allowNegative: false,
        }).minorUnits ?? BigInt(0);

      const locClocks = caps.hasStaffSchedulingTables
        ? await db
            .select({
              status: staffTimeClocks.status,
              workedMinutes: staffTimeClocks.workedMinutes,
              laborCost: staffTimeClocks.laborCost,
            })
            .from(staffTimeClocks)
            .where(
              and(
                eq(staffTimeClocks.restaurantId, loc.id),
                gte(staffTimeClocks.clockInAt, startDate),
                lte(staffTimeClocks.clockInAt, endDate)
              )
            )
        : [];

      computedList.push(
        computeLocationRollupMetrics({
          restaurant: {
            id: loc.id,
            name: loc.name,
            slug: loc.slug,
            currency,
            locationCode: loc.locationCode,
          },
          ordersRows: locOrders,
          clocksRows: locClocks,
          cogsMinor,
          decimals,
        })
      );
    }

    const summary = buildEnterpriseAnalyticsSummary(computedList, sortBy);
    return {
      status: 200 as const,
      data: {
        organization: org,
        period: { startDate: startDate.toISOString(), endDate: endDate.toISOString() },
        sortBy,
        availableLocationFilters: allLinkedLocations.map((l) => ({
          id: l.id,
          name: l.name,
          locationCode: l.locationCode,
          currency: l.currency,
        })),
        ...summary,
      },
    };
  }

  // Consolidated enterprise analytics rollup (sales, orders, gross margin, labor cost, rankings)
  app.get(
    "/api/organizations/:organizationId/rollup",
    authenticate,
    requireOrganizationAccess(["owner", "admin", "viewer"]),
    async (req, res) => {
      try {
        const result = await fetchOrganizationEnterpriseAnalytics({
          organizationId: req.params.organizationId,
          startDateRaw: req.query.startDate ? String(req.query.startDate) : undefined,
          endDateRaw: req.query.endDate ? String(req.query.endDate) : undefined,
          restaurantIdFilter: req.query.restaurantId ? String(req.query.restaurantId) : undefined,
          sortByRaw: req.query.sortBy ? String(req.query.sortBy) : undefined,
        });
        if ("error" in result) {
          return res.status(result.status).json({ error: result.error });
        }
        res.json(result.data);
      } catch (error) {
        console.error("Organization rollup error:", error);
        res.status(500).json({ error: "Failed to load organization rollup" });
      }
    }
  );

  // CSV export for consolidated enterprise analytics
  app.get(
    "/api/organizations/:organizationId/analytics/export.csv",
    authenticate,
    requireOrganizationAccess(["owner", "admin", "viewer"]),
    async (req, res) => {
      try {
        const result = await fetchOrganizationEnterpriseAnalytics({
          organizationId: req.params.organizationId,
          startDateRaw: req.query.startDate ? String(req.query.startDate) : undefined,
          endDateRaw: req.query.endDate ? String(req.query.endDate) : undefined,
          restaurantIdFilter: req.query.restaurantId ? String(req.query.restaurantId) : undefined,
          sortByRaw: req.query.sortBy ? String(req.query.sortBy) : undefined,
        });
        if ("error" in result) {
          return res.status(result.status).json({ error: result.error });
        }

        const csv = buildOrganizationAnalyticsCsv({
          organizationName: result.data.organization.name,
          locations: result.data.locations,
          totalsByCurrency: result.data.totalsByCurrency,
        });
        const safeSlug = result.data.organization.slug.replace(/[^a-z0-9-_]/gi, "-");
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="enterprise-analytics-${safeSlug}.csv"`
        );
        res.send(csv);
      } catch (error) {
        console.error("Organization analytics CSV export error:", error);
        res.status(500).json({ error: "Failed to export organization analytics" });
      }
    }
  );

  // List linked locations and accessible restaurants that can be assigned
  app.get(
    "/api/organizations/:organizationId/locations",
    authenticate,
    requireOrganizationAccess(["owner", "admin", "viewer"]),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasOrganizationTables) {
          return res.status(409).json({
            error: "Organizations require migration 0020_organizations_and_multi_location.sql",
          });
        }

        const { organizationId } = req.params;
        const linkedLocations = await db
          .select({
            id: organizationRestaurants.id,
            restaurantId: restaurants.id,
            name: restaurants.name,
            slug: restaurants.slug,
            currency: restaurants.currency,
            timezone: restaurants.timezone,
            logoUrl: restaurants.logoUrl,
            locationCode: organizationRestaurants.locationCode,
            createdAt: organizationRestaurants.createdAt,
          })
          .from(organizationRestaurants)
          .innerJoin(restaurants, eq(organizationRestaurants.restaurantId, restaurants.id))
          .where(eq(organizationRestaurants.organizationId, organizationId))
          .orderBy(asc(restaurants.name));

        const linkedIds = new Set(linkedLocations.map((l) => l.restaurantId));

        let accessibleRestaurants: Array<{
          id: string;
          name: string;
          slug: string;
          currency: string | null;
        }> = [];

        if (req.user!.isSuperAdmin) {
          accessibleRestaurants = await db
            .select({
              id: restaurants.id,
              name: restaurants.name,
              slug: restaurants.slug,
              currency: restaurants.currency,
            })
            .from(restaurants)
            .where(eq(restaurants.isActive, true))
            .orderBy(asc(restaurants.name));
        } else {
          accessibleRestaurants = await db
            .select({
              id: restaurants.id,
              name: restaurants.name,
              slug: restaurants.slug,
              currency: restaurants.currency,
            })
            .from(restaurantUsers)
            .innerJoin(restaurants, eq(restaurantUsers.restaurantId, restaurants.id))
            .where(
              and(
                eq(restaurantUsers.userId, req.user!.userId),
                eq(restaurantUsers.isActive, true),
                eq(restaurants.isActive, true)
              )
            )
            .orderBy(asc(restaurants.name));
        }

        const availableRestaurants = accessibleRestaurants.filter((r) => !linkedIds.has(r.id));

        res.json({
          locations: linkedLocations,
          availableRestaurants,
        });
      } catch (error) {
        console.error("List organization locations error:", error);
        res.status(500).json({ error: "Failed to load organization locations" });
      }
    }
  );

  // Update location code for a linked restaurant
  app.patch(
    "/api/organizations/:organizationId/locations/:restaurantId",
    authenticate,
    requireOrganizationAccess(["owner", "admin"]),
    async (req, res) => {
      try {
        const { organizationId, restaurantId } = req.params;
        const locationCode =
          typeof req.body?.locationCode === "string"
            ? req.body.locationCode.trim() || null
            : null;

        const [updated] = await db
          .update(organizationRestaurants)
          .set({ locationCode })
          .where(
            and(
              eq(organizationRestaurants.organizationId, organizationId),
              eq(organizationRestaurants.restaurantId, restaurantId)
            )
          )
          .returning();

        if (!updated) {
          return res.status(404).json({ error: "Location link not found" });
        }

        res.json({ location: updated });
      } catch (error) {
        console.error("Update organization location error:", error);
        res.status(500).json({ error: "Failed to update location" });
      }
    }
  );

  // Remove a restaurant location from an organization
  app.delete(
    "/api/organizations/:organizationId/locations/:restaurantId",
    authenticate,
    requireOrganizationAccess(["owner", "admin"]),
    async (req, res) => {
      try {
        const { organizationId, restaurantId } = req.params;
        const [removed] = await db
          .delete(organizationRestaurants)
          .where(
            and(
              eq(organizationRestaurants.organizationId, organizationId),
              eq(organizationRestaurants.restaurantId, restaurantId)
            )
          )
          .returning();

        if (!removed) {
          return res.status(404).json({ error: "Location link not found" });
        }

        res.json({ message: "Location removed from organization", removed });
      } catch (error) {
        console.error("Remove organization location error:", error);
        res.status(500).json({ error: "Failed to remove location" });
      }
    }
  );

  // List active organization members
  app.get(
    "/api/organizations/:organizationId/members",
    authenticate,
    requireOrganizationAccess(["owner", "admin", "viewer"]),
    async (req, res) => {
      try {
        const { organizationId } = req.params;
        const [org] = await db
          .select({ id: organizations.id, ownerUserId: organizations.ownerUserId })
          .from(organizations)
          .where(eq(organizations.id, organizationId));

        if (!org) {
          return res.status(404).json({ error: "Organization not found" });
        }

        const rows = await db
          .select({
            id: organizationMembers.id,
            organizationId: organizationMembers.organizationId,
            userId: organizationMembers.userId,
            role: organizationMembers.role,
            isActive: organizationMembers.isActive,
            createdAt: organizationMembers.createdAt,
            email: users.email,
            firstName: users.firstName,
            lastName: users.lastName,
          })
          .from(organizationMembers)
          .innerJoin(users, eq(organizationMembers.userId, users.id))
          .where(
            and(
              eq(organizationMembers.organizationId, organizationId),
              eq(organizationMembers.isActive, true)
            )
          )
          .orderBy(asc(organizationMembers.createdAt));

        res.json({
          actorRole: (req as any).orgRole || "viewer",
          members: rows.map((m) => ({
            ...m,
            isPrimaryOwner: m.userId === org.ownerUserId,
          })),
        });
      } catch (error) {
        console.error("List organization members error:", error);
        res.status(500).json({ error: "Failed to load organization members" });
      }
    }
  );

  // Invite / add an organization member by email
  app.post(
    "/api/organizations/:organizationId/members",
    authenticate,
    requireOrganizationAccess(["owner", "admin"]),
    async (req, res) => {
      try {
        const { organizationId } = req.params;
        const schema = z.object({
          email: z.string().trim().email(),
          role: z.enum(["owner", "admin", "viewer"]).default("viewer"),
        });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            error: "Invalid member invitation payload",
            details: z.flattenError(parsed.error).fieldErrors,
          });
        }

        const actorRole = ((req as any).orgRole || "viewer") as OrganizationRole;
        const guard = validateMemberRoleMutation({
          actorRole,
          isSuperAdmin: req.user!.isSuperAdmin,
          targetCurrentRole: null,
          targetNewRole: parsed.data.role,
          activeOwnerCount: 1,
        });
        if (!guard.allowed) {
          return res.status(guard.status).json({ error: guard.error });
        }

        const [targetUser] = await db
          .select({
            id: users.id,
            email: users.email,
            firstName: users.firstName,
            lastName: users.lastName,
            isActive: users.isActive,
          })
          .from(users)
          .where(eq(users.email, parsed.data.email.toLowerCase()));

        if (!targetUser) {
          return res.status(404).json({
            error: "User account not found for this email",
          });
        }
        if (targetUser.isActive === false) {
          return res.status(400).json({ error: "Target user account is inactive" });
        }

        const [existing] = await db
          .select()
          .from(organizationMembers)
          .where(
            and(
              eq(organizationMembers.organizationId, organizationId),
              eq(organizationMembers.userId, targetUser.id)
            )
          );

        if (existing && existing.isActive) {
          return res.status(409).json({
            error: "User is already an active member of this organization",
          });
        }

        const [member] = existing
          ? await db
              .update(organizationMembers)
              .set({ role: parsed.data.role, isActive: true })
              .where(eq(organizationMembers.id, existing.id))
              .returning()
          : await db
              .insert(organizationMembers)
              .values({
                organizationId,
                userId: targetUser.id,
                role: parsed.data.role,
                isActive: true,
              })
              .returning();

        res.status(201).json({
          member: {
            ...member,
            email: targetUser.email,
            firstName: targetUser.firstName,
            lastName: targetUser.lastName,
          },
        });
      } catch (error) {
        console.error("Invite organization member error:", error);
        res.status(500).json({ error: "Failed to invite member" });
      }
    }
  );

  // Update organization member role
  app.patch(
    "/api/organizations/:organizationId/members/:memberId",
    authenticate,
    requireOrganizationAccess(["owner", "admin"]),
    async (req, res) => {
      try {
        const { organizationId, memberId } = req.params;
        const schema = z.object({
          role: z.enum(["owner", "admin", "viewer"]),
        });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({ error: "Valid role (owner, admin, viewer) is required" });
        }

        const actorRole = ((req as any).orgRole || "viewer") as OrganizationRole;

        const result = await db.transaction(async (tx) => {
          const [org] = await tx
            .select({ id: organizations.id, ownerUserId: organizations.ownerUserId })
            .from(organizations)
            .where(eq(organizations.id, organizationId));

          if (!org) {
            return { status: 404 as const, error: "Organization not found" };
          }

          const activeMembers = await tx
            .select()
            .from(organizationMembers)
            .where(
              and(
                eq(organizationMembers.organizationId, organizationId),
                eq(organizationMembers.isActive, true)
              )
            );

          const target = activeMembers.find((m) => m.id === memberId);
          if (!target) {
            return { status: 404 as const, error: "Organization member not found" };
          }

          const activeOwners = activeMembers.filter((m) => m.role === "owner");
          const guard = validateMemberRoleMutation({
            actorRole,
            isSuperAdmin: req.user!.isSuperAdmin,
            targetCurrentRole: target.role as OrganizationRole,
            targetNewRole: parsed.data.role,
            activeOwnerCount: activeOwners.length,
          });
          if (!guard.allowed) {
            return { status: guard.status as 400 | 403, error: guard.error };
          }

          const [updated] = await tx
            .update(organizationMembers)
            .set({ role: parsed.data.role })
            .where(eq(organizationMembers.id, target.id))
            .returning();

          if (target.userId === org.ownerUserId && parsed.data.role !== "owner") {
            const nextOwner = activeOwners.find((o) => o.userId !== target.userId);
            if (nextOwner) {
              await tx
                .update(organizations)
                .set({ ownerUserId: nextOwner.userId, updatedAt: new Date() })
                .where(eq(organizations.id, organizationId));
            }
          }

          return { status: 200 as const, member: updated };
        });

        if ("error" in result) {
          return res.status(result.status).json({ error: result.error });
        }
        res.json({ member: result.member });
      } catch (error) {
        console.error("Update organization member role error:", error);
        res.status(500).json({ error: "Failed to update member role" });
      }
    }
  );

  // Remove / deactivate organization member
  app.delete(
    "/api/organizations/:organizationId/members/:memberId",
    authenticate,
    requireOrganizationAccess(["owner", "admin"]),
    async (req, res) => {
      try {
        const { organizationId, memberId } = req.params;
        const actorRole = ((req as any).orgRole || "viewer") as OrganizationRole;

        const result = await db.transaction(async (tx) => {
          const [org] = await tx
            .select({ id: organizations.id, ownerUserId: organizations.ownerUserId })
            .from(organizations)
            .where(eq(organizations.id, organizationId));

          if (!org) {
            return { status: 404 as const, error: "Organization not found" };
          }

          const activeMembers = await tx
            .select()
            .from(organizationMembers)
            .where(
              and(
                eq(organizationMembers.organizationId, organizationId),
                eq(organizationMembers.isActive, true)
              )
            );

          const target = activeMembers.find((m) => m.id === memberId);
          if (!target) {
            return { status: 404 as const, error: "Organization member not found" };
          }

          const activeOwners = activeMembers.filter((m) => m.role === "owner");
          const guard = validateMemberRoleMutation({
            actorRole,
            isSuperAdmin: req.user!.isSuperAdmin,
            targetCurrentRole: target.role as OrganizationRole,
            activeOwnerCount: activeOwners.length,
            isRemoving: true,
          });
          if (!guard.allowed) {
            return { status: guard.status as 400 | 403, error: guard.error };
          }

          const [deactivated] = await tx
            .update(organizationMembers)
            .set({ isActive: false })
            .where(eq(organizationMembers.id, target.id))
            .returning();

          if (target.userId === org.ownerUserId) {
            const nextOwner = activeOwners.find((o) => o.userId !== target.userId);
            if (nextOwner) {
              await tx
                .update(organizations)
                .set({ ownerUserId: nextOwner.userId, updatedAt: new Date() })
                .where(eq(organizations.id, organizationId));
            }
          }

          return { status: 200 as const, member: deactivated };
        });

        if ("error" in result) {
          return res.status(result.status).json({ error: result.error });
        }
        res.json({ message: "Member removed from organization", member: result.member });
      } catch (error) {
        console.error("Remove organization member error:", error);
        res.status(500).json({ error: "Failed to remove member" });
      }
    }
  );

  // Get organization-wide settings & branding
  app.get(
    "/api/organizations/:organizationId/settings",
    authenticate,
    requireOrganizationAccess(["owner", "admin", "viewer"]),
    async (req, res) => {
      try {
        const { organizationId } = req.params;
        const [org] = await db
          .select()
          .from(organizations)
          .where(eq(organizations.id, organizationId));

        if (!org) {
          return res.status(404).json({ error: "Organization not found" });
        }

        const linked = await db
          .select({
            restaurantId: restaurants.id,
            logoUrl: restaurants.logoUrl,
            email: restaurants.email,
            phone: restaurants.phone,
            timezone: restaurants.timezone,
          })
          .from(organizationRestaurants)
          .innerJoin(restaurants, eq(organizationRestaurants.restaurantId, restaurants.id))
          .where(eq(organizationRestaurants.organizationId, organizationId))
          .orderBy(asc(restaurants.name));

        let branding: Record<string, any> = {
          logoUrl: linked[0]?.logoUrl ?? null,
          primaryColor: null,
          supportEmail: linked[0]?.email ?? null,
          supportPhone: linked[0]?.phone ?? null,
          timezone: linked[0]?.timezone ?? null,
          brandTagline: null,
        };

        if (linked.length > 0) {
          const [settingRow] = await db
            .select()
            .from(restaurantSettings)
            .where(
              and(
                eq(restaurantSettings.restaurantId, linked[0].restaurantId),
                eq(restaurantSettings.settingKey, ORGANIZATION_BRANDING_SETTING_KEY)
              )
            );
          if (settingRow?.settingValue && typeof settingRow.settingValue === "object") {
            branding = { ...branding, ...(settingRow.settingValue as Record<string, any>) };
          }
        }

        res.json({
          organization: org,
          actorRole: (req as any).orgRole || "viewer",
          linkedLocationsCount: linked.length,
          branding,
        });
      } catch (error) {
        console.error("Get organization settings error:", error);
        res.status(500).json({ error: "Failed to load organization settings" });
      }
    }
  );

  // Update organization-wide settings & propagate branding to linked locations
  app.patch(
    "/api/organizations/:organizationId/settings",
    authenticate,
    requireOrganizationAccess(["owner", "admin"]),
    async (req, res) => {
      try {
        const { organizationId } = req.params;
        const parsed = organizationBrandingSchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            error: "Invalid organization settings",
            details: z.flattenError(parsed.error).fieldErrors,
          });
        }

        const data = parsed.data;
        const updatedResult = await db.transaction(async (tx) => {
          const orgUpdates: Partial<typeof organizations.$inferInsert> = {
            updatedAt: new Date(),
          };
          if (data.name !== undefined) orgUpdates.name = data.name;
          if (data.slug !== undefined) orgUpdates.slug = data.slug;

          const [updatedOrg] = await tx
            .update(organizations)
            .set(orgUpdates)
            .where(eq(organizations.id, organizationId))
            .returning();

          if (!updatedOrg) {
            return null;
          }

          const linked = await tx
            .select({ restaurantId: organizationRestaurants.restaurantId })
            .from(organizationRestaurants)
            .where(eq(organizationRestaurants.organizationId, organizationId));

          const brandingPayload = {
            logoUrl: data.logoUrl ?? null,
            primaryColor: data.primaryColor ?? null,
            supportEmail: data.supportEmail ?? null,
            supportPhone: data.supportPhone ?? null,
            timezone: data.timezone ?? null,
            brandTagline: data.brandTagline ?? null,
          };

          for (const loc of linked) {
            const restUpdates: Partial<typeof restaurants.$inferInsert> = {
              updatedAt: new Date(),
            };
            if (data.logoUrl !== undefined) restUpdates.logoUrl = data.logoUrl;
            if (data.supportEmail !== undefined) restUpdates.email = data.supportEmail;
            if (data.supportPhone !== undefined) restUpdates.phone = data.supportPhone;
            if (data.timezone !== undefined && data.timezone) restUpdates.timezone = data.timezone;

            await tx
              .update(restaurants)
              .set(restUpdates)
              .where(eq(restaurants.id, loc.restaurantId));

            await tx
              .insert(restaurantSettings)
              .values({
                restaurantId: loc.restaurantId,
                settingKey: ORGANIZATION_BRANDING_SETTING_KEY,
                settingValue: brandingPayload,
              })
              .onConflictDoUpdate({
                target: [restaurantSettings.restaurantId, restaurantSettings.settingKey],
                set: {
                  settingValue: brandingPayload,
                  updatedAt: new Date(),
                },
              });
          }

          return {
            organization: updatedOrg,
            branding: brandingPayload,
            updatedLocationsCount: linked.length,
          };
        });

        if (!updatedResult) {
          return res.status(404).json({ error: "Organization not found" });
        }

        res.json(updatedResult);
      } catch (error: any) {
        if (error?.code === "23505") {
          return res.status(409).json({ error: "Organization slug already exists" });
        }
        console.error("Update organization settings error:", error);
        res.status(500).json({ error: "Failed to update organization settings" });
      }
    }
  );
}
