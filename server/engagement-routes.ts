import type { Express } from "express";
import { and, desc, eq, sql } from "drizzle-orm";
import { db, withTransactionRetry } from "./db";
import {
  campaignDeliveries,
  campaigns,
  customers,
  customerSegments,
  type CustomerSegmentRules,
} from "@shared/schema";
import {
  authenticate,
  requireActiveRestaurant,
  requirePermission,
  requireRestaurantAccess,
} from "./auth/middleware";
import { getCustomerColumns, getSchemaCapabilities } from "./db-compat";
import { getMessagingProvider, type MessagingChannel } from "./messaging-providers";

export const CAMPAIGN_STATUSES = ["draft", "scheduled", "completed"] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const PREFERRED_CHANNELS = ["none", "email", "whatsapp", "both"] as const;
export type PreferredChannel = (typeof PREFERRED_CHANNELS)[number];

export interface CustomerWithEngagementMetrics {
  id: string;
  restaurantId: string;
  name: string;
  phone: string | null;
  normalizedPhone: string | null;
  email: string | null;
  normalizedEmail: string | null;
  birthday: string | null;
  loyaltyTier?: string | null;
  emailOptIn?: boolean;
  whatsappOptIn?: boolean;
  preferredChannel?: string;
  unsubscribedAt?: Date | string | null;
  visitCount: number;
  lifetimeSpend: number;
  lastVisitAt: string | null;
}

export function matchesSegmentRules(
  customer: CustomerWithEngagementMetrics,
  rules: CustomerSegmentRules,
  nowMs = Date.now()
): boolean {
  if (rules.minVisits !== undefined && customer.visitCount < rules.minVisits) {
    return false;
  }
  if (rules.maxVisits !== undefined && customer.visitCount > rules.maxVisits) {
    return false;
  }
  if (rules.minLifetimeSpend !== undefined && customer.lifetimeSpend < rules.minLifetimeSpend) {
    return false;
  }
  if (rules.loyaltyTier && (customer.loyaltyTier || "Bronze").toLowerCase() !== rules.loyaltyTier.toLowerCase()) {
    return false;
  }
  if (rules.hasBirthdayMonth !== undefined) {
    if (!customer.birthday) return false;
    const month = Number(String(customer.birthday).split("-")[1]);
    if (month !== rules.hasBirthdayMonth) return false;
  }

  if (rules.maxInactiveDays !== undefined || rules.minInactiveDays !== undefined) {
    if (!customer.lastVisitAt) {
      // Never visited: fails maxInactiveDays, passes minInactiveDays
      if (rules.maxInactiveDays !== undefined) return false;
    } else {
      const lastMs = Date.parse(customer.lastVisitAt);
      const daysSince = Math.max(0, (nowMs - lastMs) / (1000 * 60 * 60 * 24));
      if (rules.maxInactiveDays !== undefined && daysSince > rules.maxInactiveDays) {
        return false;
      }
      if (rules.minInactiveDays !== undefined && daysSince < rules.minInactiveDays) {
        return false;
      }
    }
  }

  return true;
}

export function checkCustomerConsent(
  customer: {
    email?: string | null;
    phone?: string | null;
    normalizedPhone?: string | null;
    emailOptIn?: boolean;
    whatsappOptIn?: boolean;
    preferredChannel?: string | null;
    unsubscribedAt?: Date | string | null;
  },
  channel: MessagingChannel
):
  | { eligible: true; recipientAddress: string }
  | { eligible: false; reason: "skipped_opt_out" | "skipped_missing_contact" } {
  if (customer.unsubscribedAt) {
    return { eligible: false, reason: "skipped_opt_out" };
  }

  const pref = (customer.preferredChannel || "none").toLowerCase();
  if (pref === "none") {
    return { eligible: false, reason: "skipped_opt_out" };
  }

  if (channel === "email") {
    if (!customer.emailOptIn || (pref !== "email" && pref !== "both")) {
      return { eligible: false, reason: "skipped_opt_out" };
    }
    if (!customer.email || !customer.email.trim()) {
      return { eligible: false, reason: "skipped_missing_contact" };
    }
    return { eligible: true, recipientAddress: customer.email.trim() };
  }

  // whatsapp
  if (!customer.whatsappOptIn || (pref !== "whatsapp" && pref !== "both")) {
    return { eligible: false, reason: "skipped_opt_out" };
  }
  const phone = customer.normalizedPhone || customer.phone;
  if (!phone || !phone.trim()) {
    return { eligible: false, reason: "skipped_missing_contact" };
  }
  return { eligible: true, recipientAddress: phone.trim() };
}

export function validateCampaignTransition(
  currentStatus: string,
  nextStatus: CampaignStatus
): { valid: true } | { valid: false; error: string } {
  if (currentStatus === "completed") {
    return { valid: false, error: "Completed campaigns cannot be modified" };
  }
  if (!CAMPAIGN_STATUSES.includes(nextStatus)) {
    return { valid: false, error: `Invalid campaign status: ${nextStatus}` };
  }
  return { valid: true };
}

export interface DispatchConsentSnapshot {
  id: string;
  email: string | null;
  phone: string | null;
  normalizedPhone: string | null;
  emailOptIn: boolean;
  whatsappOptIn: boolean;
  preferredChannel: string;
  unsubscribedAt: Date | string | null;
}

export interface DispatchCampaignRecord {
  id: string;
  restaurantId: string;
  segmentId: string | null;
  channel: string;
  status: string;
  subject: string | null;
  messageBody: string;
}

export interface DispatchDeliveryRecord {
  customerId: string;
  status: string;
}

export interface CampaignDispatchStore {
  lockCampaign(restaurantId: string, campaignId: string): Promise<DispatchCampaignRecord | null>;
  loadSegmentRules(restaurantId: string, segmentId: string): Promise<CustomerSegmentRules | null>;
  loadCustomersWithMetrics(restaurantId: string): Promise<CustomerWithEngagementMetrics[]>;
  getExistingDeliveries(restaurantId: string, campaignId: string): Promise<DispatchDeliveryRecord[]>;
  getFreshCustomerConsent(restaurantId: string, customerId: string): Promise<DispatchConsentSnapshot | null>;
  upsertDelivery(input: {
    restaurantId: string;
    campaignId: string;
    customerId: string;
    channel: MessagingChannel;
    recipientAddress: string | null;
    status: "sent" | "failed" | "skipped_opt_out" | "skipped_missing_contact";
    providerName: string;
    providerMessageId: string | null;
    errorMessage: string | null;
    sentAt: Date | null;
  }): Promise<void>;
  updateCampaignOutcome(input: {
    restaurantId: string;
    campaignId: string;
    status: CampaignStatus;
    completedAt: Date | null;
    recipientCount: number;
    sentCount: number;
    skippedOptOutCount: number;
    now: Date;
  }): Promise<any>;
}

export async function executeCampaignDispatch(
  store: CampaignDispatchStore,
  params: {
    restaurantId: string;
    campaignId: string;
    providerFactory?: (channel: MessagingChannel) => ReturnType<typeof getMessagingProvider>;
    now?: Date;
  }
): Promise<
  | { ok: false; statusCode: 400 | 404; error: string }
  | {
      ok: true;
      campaign: any;
      simulated: boolean;
      summary: {
        recipientCount: number;
        sentCount: number;
        skippedOptOutCount: number;
        failedCount: number;
      };
    }
> {
  const { restaurantId, campaignId } = params;
  const now = params.now ?? new Date();
  const providerFactory = params.providerFactory ?? getMessagingProvider;

  const campaign = await store.lockCampaign(restaurantId, campaignId);
  if (!campaign) {
    return { ok: false, statusCode: 404, error: "Campaign not found" };
  }
  if (campaign.status === "completed") {
    return { ok: false, statusCode: 400, error: "Campaign has already been dispatched" };
  }

  let rules: CustomerSegmentRules = {};
  if (campaign.segmentId) {
    const segRules = await store.loadSegmentRules(restaurantId, campaign.segmentId);
    if (segRules) rules = segRules;
  }

  const allCustomers = await store.loadCustomersWithMetrics(restaurantId);
  const recipients = allCustomers.filter((c) => matchesSegmentRules(c, rules, now.getTime()));
  const channel = campaign.channel as MessagingChannel;
  const provider = providerFactory(channel);

  const existingDeliveries = await store.getExistingDeliveries(restaurantId, campaignId);
  const existingByCustomer = new Map<string, string>(
    existingDeliveries.map((d) => [d.customerId, d.status])
  );

  for (const cust of recipients) {
    const priorStatus = existingByCustomer.get(cust.id);
    // Duplicate prevention: never re-process customers already sent or skipped; only retry 'failed' rows.
    if (priorStatus && priorStatus !== "failed") {
      continue;
    }

    // Recheck live consent and unsubscribe state immediately before each delivery
    const freshConsent = await store.getFreshCustomerConsent(restaurantId, cust.id);
    if (!freshConsent) {
      continue;
    }

    const consent = checkCustomerConsent(freshConsent, channel);
    if (!consent.eligible) {
      await store.upsertDelivery({
        restaurantId,
        campaignId,
        customerId: cust.id,
        channel,
        recipientAddress: null,
        status: consent.reason,
        providerName: provider.name,
        providerMessageId: null,
        errorMessage: null,
        sentAt: null,
      });
      existingByCustomer.set(cust.id, consent.reason);
      continue;
    }

    const sendRes = await provider.send({
      restaurantId,
      campaignId,
      customerId: cust.id,
      recipient: consent.recipientAddress,
      subject: campaign.subject,
      body: campaign.messageBody,
    });

    const nextStatus = sendRes.ok ? "sent" : "failed";
    await store.upsertDelivery({
      restaurantId,
      campaignId,
      customerId: cust.id,
      channel,
      recipientAddress: consent.recipientAddress,
      status: nextStatus,
      providerName: sendRes.providerName,
      providerMessageId: sendRes.providerMessageId ?? null,
      errorMessage: sendRes.error ?? null,
      sentAt: sendRes.ok ? now : null,
    });
    existingByCustomer.set(cust.id, nextStatus);
  }

  let sentCount = 0;
  let skippedOptOutCount = 0;
  let failedCount = 0;
  for (const status of Array.from(existingByCustomer.values())) {
    if (status === "sent") sentCount++;
    else if (status === "skipped_opt_out" || status === "skipped_missing_contact") skippedOptOutCount++;
    else if (status === "failed") failedCount++;
  }

  // Only mark completed when zero deliveries failed; otherwise keep non-completed status for safe retry.
  const finalStatus: CampaignStatus =
    failedCount === 0 ? "completed" : campaign.status === "scheduled" ? "scheduled" : "draft";

  const updatedCampaign = await store.updateCampaignOutcome({
    restaurantId,
    campaignId,
    status: finalStatus,
    completedAt: failedCount === 0 ? now : null,
    recipientCount: recipients.length,
    sentCount,
    skippedOptOutCount,
    now,
  });

  return {
    ok: true,
    campaign: updatedCampaign,
    simulated: true,
    summary: {
      recipientCount: recipients.length,
      sentCount,
      skippedOptOutCount,
      failedCount,
    },
  };
}

async function loadCustomersWithMetrics(
  restaurantId: string,
  executor: Pick<typeof db, "select" | "execute"> = db
): Promise<CustomerWithEngagementMetrics[]> {
  const caps = await getSchemaCapabilities();
  const rows = await executor
    .select(getCustomerColumns(caps))
    .from(customers)
    .where(eq(customers.restaurantId, restaurantId));

  const metricsMap = new Map<
    string,
    { visitCount: number; lifetimeSpend: number; lastVisitAt: string | null }
  >();

  if (caps.hasOrderCustomerId && rows.length > 0) {
    const agg = await executor.execute(sql`
      SELECT
        "customer_id",
        COUNT(*)::int AS visit_count,
        COALESCE(SUM(COALESCE("total", 0)), 0)::numeric(12,2)::float8 AS lifetime_spend,
        MAX(COALESCE("completed_at", "created_at")) AS last_visit_at
      FROM "orders"
      WHERE "restaurant_id" = ${restaurantId}
        AND "customer_id" IS NOT NULL
        AND "status" = 'completed'
      GROUP BY "customer_id"
    `);

    for (const r of agg.rows as Array<{
      customer_id: string;
      visit_count: number;
      lifetime_spend: number;
      last_visit_at: Date | string | null;
    }>) {
      metricsMap.set(r.customer_id, {
        visitCount: Number(r.visit_count) || 0,
        lifetimeSpend: Number(r.lifetime_spend) || 0,
        lastVisitAt: r.last_visit_at ? new Date(r.last_visit_at).toISOString() : null,
      });
    }
  }

  return rows.map((c: any) => {
    const m = metricsMap.get(c.id) ?? { visitCount: 0, lifetimeSpend: 0, lastVisitAt: null };
    return {
      ...c,
      visitCount: m.visitCount,
      lifetimeSpend: m.lifetimeSpend,
      lastVisitAt: m.lastVisitAt,
    };
  });
}

export function registerEngagementRoutes(app: Express): void {
  // 1. Update customer consent & communication preferences
  app.patch(
    "/api/restaurants/:restaurantId/customers/:customerId/consent",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("customers:update"),
    async (req, res) => {
      try {
        const { restaurantId, customerId } = req.params;
        const caps = await getSchemaCapabilities();
        if (!caps.hasCustomerConsentColumns) {
          return res.status(503).json({
            error: "Customer engagement migration has not been applied yet",
          });
        }

        const { emailOptIn, whatsappOptIn, preferredChannel, unsubscribe } = req.body ?? {};
        if (
          preferredChannel !== undefined &&
          !PREFERRED_CHANNELS.includes(preferredChannel)
        ) {
          return res.status(400).json({
            error: `preferredChannel must be one of: ${PREFERRED_CHANNELS.join(", ")}`,
          });
        }

        const custCols = getCustomerColumns(caps);
        const [existing] = await db
          .select(custCols)
          .from(customers)
          .where(and(eq(customers.id, customerId), eq(customers.restaurantId, restaurantId)))
          .limit(1);

        if (!existing) {
          return res.status(404).json({ error: "Customer not found" });
        }

        const now = new Date();
        const isUnsubscribing = unsubscribe === true;
        const nextEmailOptIn = isUnsubscribing
          ? false
          : typeof emailOptIn === "boolean"
            ? emailOptIn
            : Boolean((existing as any).emailOptIn);
        const nextWhatsappOptIn = isUnsubscribing
          ? false
          : typeof whatsappOptIn === "boolean"
            ? whatsappOptIn
            : Boolean((existing as any).whatsappOptIn);

        let nextPref =
          preferredChannel !== undefined
            ? preferredChannel
            : ((existing as any).preferredChannel || "none");
        if (isUnsubscribing) {
          nextPref = "none";
        } else if (preferredChannel === undefined) {
          if (nextEmailOptIn && nextWhatsappOptIn) nextPref = "both";
          else if (nextEmailOptIn) nextPref = "email";
          else if (nextWhatsappOptIn) nextPref = "whatsapp";
          else nextPref = "none";
        }

        const [updated] = await db
          .update(customers)
          .set({
            emailOptIn: nextEmailOptIn,
            whatsappOptIn: nextWhatsappOptIn,
            preferredChannel: nextPref,
            consentUpdatedAt: now,
            unsubscribedAt: isUnsubscribing
              ? now
              : nextEmailOptIn || nextWhatsappOptIn
                ? null
                : (existing as any).unsubscribedAt ?? null,
            updatedAt: now,
          })
          .where(and(eq(customers.id, customerId), eq(customers.restaurantId, restaurantId)))
          .returning(custCols);

        res.json({ customer: updated });
      } catch (error) {
        console.error("Update customer consent error:", error);
        res.status(500).json({ error: "Failed to update customer consent" });
      }
    }
  );

  // 2. List customer segments
  app.get(
    "/api/restaurants/:restaurantId/segments",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("customers:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const caps = await getSchemaCapabilities();
        if (!caps.hasEngagementTables) {
          return res.json({ segments: [] });
        }

        const rows = await db
          .select()
          .from(customerSegments)
          .where(eq(customerSegments.restaurantId, restaurantId))
          .orderBy(desc(customerSegments.createdAt));

        res.json({ segments: rows });
      } catch (error) {
        console.error("List segments error:", error);
        res.status(500).json({ error: "Failed to list segments" });
      }
    }
  );

  // 3. Create customer segment
  app.post(
    "/api/restaurants/:restaurantId/segments",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("customers:create"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const caps = await getSchemaCapabilities();
        if (!caps.hasEngagementTables) {
          return res.status(503).json({
            error: "Customer engagement migration has not been applied yet",
          });
        }

        const { name, description = null, rules = {} } = req.body ?? {};
        const cleanName = typeof name === "string" ? name.trim() : "";
        if (!cleanName) {
          return res.status(400).json({ error: "Segment name is required" });
        }

        const [created] = await db
          .insert(customerSegments)
          .values({
            restaurantId,
            name: cleanName,
            description: typeof description === "string" ? description.trim() || null : null,
            rules: rules || {},
            createdBy: req.user?.userId ?? null,
          })
          .returning();

        res.status(201).json(created);
      } catch (error) {
        console.error("Create segment error:", error);
        res.status(500).json({ error: "Failed to create segment" });
      }
    }
  );

  // 4. Preview segment audience & consent breakdown
  app.get(
    "/api/restaurants/:restaurantId/segments/:segmentId/preview",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("customers:read"),
    async (req, res) => {
      try {
        const { restaurantId, segmentId } = req.params;
        const channel = req.query.channel === "whatsapp" ? "whatsapp" : "email";
        const caps = await getSchemaCapabilities();
        if (!caps.hasEngagementTables) {
          return res.status(503).json({ error: "Customer engagement migration has not been applied yet" });
        }

        const [segment] = await db
          .select()
          .from(customerSegments)
          .where(and(eq(customerSegments.id, segmentId), eq(customerSegments.restaurantId, restaurantId)))
          .limit(1);

        if (!segment) {
          return res.status(404).json({ error: "Segment not found" });
        }

        const allCustomers = await loadCustomersWithMetrics(restaurantId);
        const matching = allCustomers.filter((c) => matchesSegmentRules(c, segment.rules || {}));
        let eligibleCount = 0;
        let optedOutCount = 0;

        for (const c of matching) {
          const consent = checkCustomerConsent(c, channel);
          if (consent.eligible) eligibleCount++;
          else optedOutCount++;
        }

        res.json({
          segment,
          totalMatched: matching.length,
          eligibleCount,
          optedOutCount,
          customers: matching,
        });
      } catch (error) {
        console.error("Preview segment error:", error);
        res.status(500).json({ error: "Failed to preview segment" });
      }
    }
  );

  // 5. List campaigns
  app.get(
    "/api/restaurants/:restaurantId/campaigns",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("customers:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const caps = await getSchemaCapabilities();
        if (!caps.hasEngagementTables) {
          return res.json({ campaigns: [] });
        }

        const rows = await db
          .select()
          .from(campaigns)
          .where(eq(campaigns.restaurantId, restaurantId))
          .orderBy(desc(campaigns.createdAt));

        res.json({ campaigns: rows });
      } catch (error) {
        console.error("List campaigns error:", error);
        res.status(500).json({ error: "Failed to list campaigns" });
      }
    }
  );

  // 6. Create campaign (draft or scheduled)
  app.post(
    "/api/restaurants/:restaurantId/campaigns",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("customers:create"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const caps = await getSchemaCapabilities();
        if (!caps.hasEngagementTables) {
          return res.status(503).json({
            error: "Customer engagement migration has not been applied yet",
          });
        }

        const {
          name,
          channel,
          segmentId = null,
          status = "draft",
          subject = null,
          messageBody,
          scheduledAt = null,
        } = req.body ?? {};

        const cleanName = typeof name === "string" ? name.trim() : "";
        const cleanBody = typeof messageBody === "string" ? messageBody.trim() : "";
        if (!cleanName) return res.status(400).json({ error: "Campaign name is required" });
        if (!cleanBody) return res.status(400).json({ error: "messageBody is required" });
        if (channel !== "email" && channel !== "whatsapp") {
          return res.status(400).json({ error: "channel must be 'email' or 'whatsapp'" });
        }
        if (status !== "draft" && status !== "scheduled") {
          return res.status(400).json({ error: "New campaigns must start as 'draft' or 'scheduled'" });
        }
        if (status === "scheduled" && !scheduledAt) {
          return res.status(400).json({ error: "scheduledAt is required for scheduled campaigns" });
        }

        if (segmentId) {
          const [seg] = await db
            .select({ id: customerSegments.id })
            .from(customerSegments)
            .where(
              and(eq(customerSegments.id, segmentId), eq(customerSegments.restaurantId, restaurantId))
            )
            .limit(1);
          if (!seg) {
            return res.status(400).json({ error: "Segment not found in this restaurant" });
          }
        }

        const [created] = await db
          .insert(campaigns)
          .values({
            restaurantId,
            segmentId,
            name: cleanName,
            channel,
            status,
            subject: typeof subject === "string" ? subject.trim() || null : null,
            messageBody: cleanBody,
            scheduledAt: scheduledAt ? new Date(scheduledAt) : null,
            createdBy: req.user?.userId ?? null,
          })
          .returning();

        res.status(201).json(created);
      } catch (error) {
        console.error("Create campaign error:", error);
        res.status(500).json({ error: "Failed to create campaign" });
      }
    }
  );

  // 7. Update draft/scheduled campaign
  app.patch(
    "/api/restaurants/:restaurantId/campaigns/:campaignId",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("customers:update"),
    async (req, res) => {
      try {
        const { restaurantId, campaignId } = req.params;
        const caps = await getSchemaCapabilities();
        if (!caps.hasEngagementTables) {
          return res.status(503).json({ error: "Customer engagement migration has not been applied yet" });
        }

        const [existing] = await db
          .select()
          .from(campaigns)
          .where(and(eq(campaigns.id, campaignId), eq(campaigns.restaurantId, restaurantId)))
          .limit(1);

        if (!existing) {
          return res.status(404).json({ error: "Campaign not found" });
        }

        const nextStatus = (req.body?.status ?? existing.status) as CampaignStatus;
        if (req.body?.status === "completed") {
          return res.status(400).json({ error: "Completed status can only be set by dispatching the campaign" });
        }
        const check = validateCampaignTransition(existing.status, nextStatus);
        if (!check.valid) {
          return res.status(400).json({ error: check.error });
        }

        let nextScheduledAt = existing.scheduledAt;
        if (req.body?.scheduledAt !== undefined) {
          if (req.body.scheduledAt) {
            const parsed = new Date(req.body.scheduledAt);
            if (Number.isNaN(parsed.getTime())) {
              return res.status(400).json({ error: "Invalid scheduledAt timestamp" });
            }
            nextScheduledAt = parsed;
          } else {
            nextScheduledAt = null;
          }
        }
        if (nextStatus === "scheduled" && !nextScheduledAt) {
          return res.status(400).json({ error: "scheduledAt is required for scheduled campaigns" });
        }

        const [updated] = await db
          .update(campaigns)
          .set({
            name: typeof req.body?.name === "string" ? req.body.name.trim() || existing.name : existing.name,
            subject: req.body?.subject !== undefined ? (req.body.subject || null) : existing.subject,
            messageBody:
              typeof req.body?.messageBody === "string"
                ? req.body.messageBody.trim() || existing.messageBody
                : existing.messageBody,
            status: nextStatus,
            scheduledAt: nextScheduledAt,
            updatedAt: new Date(),
          })
          .where(and(eq(campaigns.id, campaignId), eq(campaigns.restaurantId, restaurantId)))
          .returning();

        res.json(updated);
      } catch (error) {
        console.error("Update campaign error:", error);
        res.status(500).json({ error: "Failed to update campaign" });
      }
    }
  );

  // 8. Dispatch campaign via dry-run provider interface (enforces consent/opt-out & records delivery history)
  app.post(
    "/api/restaurants/:restaurantId/campaigns/:campaignId/dispatch",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("customers:update"),
    async (req, res) => {
      try {
        const { restaurantId, campaignId } = req.params;
        const caps = await getSchemaCapabilities();
        if (!caps.hasEngagementTables) {
          return res.status(503).json({
            error: "Customer engagement migration has not been applied yet",
          });
        }

        const result = await withTransactionRetry(async (tx) => {
          const store: CampaignDispatchStore = {
            async lockCampaign(rId, cId) {
              const locked = await tx.execute(sql`
                SELECT
                  "id",
                  "restaurant_id" AS "restaurantId",
                  "segment_id" AS "segmentId",
                  "channel",
                  "status",
                  "subject",
                  "message_body" AS "messageBody"
                FROM "campaigns"
                WHERE "id" = ${cId} AND "restaurant_id" = ${rId}
                FOR UPDATE
              `);
              const row = locked.rows[0] as unknown as DispatchCampaignRecord | undefined;
              return row ?? null;
            },
            async loadSegmentRules(rId, sId) {
              const [seg] = await tx
                .select({ rules: customerSegments.rules })
                .from(customerSegments)
                .where(and(eq(customerSegments.id, sId), eq(customerSegments.restaurantId, rId)))
                .limit(1);
              return seg?.rules ?? null;
            },
            async loadCustomersWithMetrics(rId) {
              return loadCustomersWithMetrics(rId, tx);
            },
            async getExistingDeliveries(rId, cId) {
              return tx
                .select({
                  customerId: campaignDeliveries.customerId,
                  status: campaignDeliveries.status,
                })
                .from(campaignDeliveries)
                .where(
                  and(
                    eq(campaignDeliveries.restaurantId, rId),
                    eq(campaignDeliveries.campaignId, cId)
                  )
                );
            },
            async getFreshCustomerConsent(rId, custId) {
              const [fresh] = await tx
                .select({
                  id: customers.id,
                  email: customers.email,
                  phone: customers.phone,
                  normalizedPhone: customers.normalizedPhone,
                  emailOptIn: customers.emailOptIn,
                  whatsappOptIn: customers.whatsappOptIn,
                  preferredChannel: customers.preferredChannel,
                  unsubscribedAt: customers.unsubscribedAt,
                })
                .from(customers)
                .where(and(eq(customers.id, custId), eq(customers.restaurantId, rId)))
                .limit(1);
              return fresh ?? null;
            },
            async upsertDelivery(input) {
              await tx
                .insert(campaignDeliveries)
                .values({
                  restaurantId: input.restaurantId,
                  campaignId: input.campaignId,
                  customerId: input.customerId,
                  channel: input.channel,
                  recipientAddress: input.recipientAddress,
                  status: input.status,
                  providerName: input.providerName,
                  providerMessageId: input.providerMessageId,
                  errorMessage: input.errorMessage,
                  sentAt: input.sentAt,
                })
                .onConflictDoUpdate({
                  target: [campaignDeliveries.campaignId, campaignDeliveries.customerId],
                  set: {
                    recipientAddress: input.recipientAddress,
                    status: input.status,
                    providerName: input.providerName,
                    providerMessageId: input.providerMessageId,
                    errorMessage: input.errorMessage,
                    sentAt: input.sentAt,
                  },
                });
            },
            async updateCampaignOutcome(input) {
              const [updated] = await tx
                .update(campaigns)
                .set({
                  status: input.status,
                  completedAt: input.completedAt,
                  recipientCount: input.recipientCount,
                  sentCount: input.sentCount,
                  skippedOptOutCount: input.skippedOptOutCount,
                  updatedAt: input.now,
                })
                .where(and(eq(campaigns.id, input.campaignId), eq(campaigns.restaurantId, input.restaurantId)))
                .returning();
              return updated;
            },
          };

          return executeCampaignDispatch(store, { restaurantId, campaignId });
        });

        if (!result.ok) {
          return res.status(result.statusCode).json({ error: result.error });
        }

        res.json({
          campaign: result.campaign,
          simulated: result.simulated,
          summary: result.summary,
        });
      } catch (error) {
        console.error("Dispatch campaign error:", error);
        res.status(500).json({ error: "Failed to dispatch campaign" });
      }
    }
  );

  // 9. Get campaign delivery history
  app.get(
    "/api/restaurants/:restaurantId/campaigns/:campaignId/deliveries",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("customers:read"),
    async (req, res) => {
      try {
        const { restaurantId, campaignId } = req.params;
        const caps = await getSchemaCapabilities();
        if (!caps.hasEngagementTables) {
          return res.json({ deliveries: [] });
        }

        const rows = await db
          .select({
            delivery: campaignDeliveries,
            customerName: customers.name,
          })
          .from(campaignDeliveries)
          .innerJoin(customers, eq(campaignDeliveries.customerId, customers.id))
          .where(
            and(
              eq(campaignDeliveries.restaurantId, restaurantId),
              eq(campaignDeliveries.campaignId, campaignId)
            )
          )
          .orderBy(desc(campaignDeliveries.createdAt));

        res.json({
          deliveries: rows.map((r) => ({
            ...r.delivery,
            customerName: r.customerName,
          })),
        });
      } catch (error) {
        console.error("List campaign deliveries error:", error);
        res.status(500).json({ error: "Failed to load campaign deliveries" });
      }
    }
  );
}
