import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  checkCustomerConsent,
  executeCampaignDispatch,
  matchesSegmentRules,
  validateCampaignTransition,
  type CampaignDispatchStore,
  type CustomerWithEngagementMetrics,
  type DispatchConsentSnapshot,
} from "../server/engagement-routes";
import { getMessagingProvider } from "../server/messaging-providers";

test("CRM Engagement - segment rules evaluate purchase, visit, tier, and recency metrics", () => {
  const vip = {
    id: "c1",
    restaurantId: "r1",
    name: "VIP Guest",
    phone: "+15550100",
    normalizedPhone: "+15550100",
    email: "vip@example.com",
    normalizedEmail: "vip@example.com",
    birthday: "1992-05-10",
    loyaltyTier: "Gold",
    visitCount: 6,
    lifetimeSpend: 420.5,
    lastVisitAt: "2026-12-01T12:00:00Z",
  };
  const nowMs = Date.parse("2026-12-08T12:00:00Z");

  assert.equal(matchesSegmentRules(vip, { minVisits: 5, minLifetimeSpend: 300 }, nowMs), true);
  assert.equal(matchesSegmentRules(vip, { loyaltyTier: "gold", hasBirthdayMonth: 5 }, nowMs), true);
  assert.equal(matchesSegmentRules(vip, { maxInactiveDays: 10 }, nowMs), true);
  assert.equal(matchesSegmentRules(vip, { minInactiveDays: 15 }, nowMs), false);
  assert.equal(matchesSegmentRules(vip, { minVisits: 10 }, nowMs), false);
});

test("CRM Engagement - consent & opt-out enforcement blocks unconsented or unsubscribed guests", () => {
  // Default opted-out customer
  assert.deepEqual(
    checkCustomerConsent({ email: "a@b.com", emailOptIn: false, preferredChannel: "none" }, "email"),
    { eligible: false, reason: "skipped_opt_out" }
  );

  // Unsubscribed timestamp overrides opt-in flags
  assert.deepEqual(
    checkCustomerConsent(
      {
        email: "a@b.com",
        emailOptIn: true,
        preferredChannel: "email",
        unsubscribedAt: "2026-12-01T00:00:00Z",
      },
      "email"
    ),
    { eligible: false, reason: "skipped_opt_out" }
  );

  // Valid email opt-in
  assert.deepEqual(
    checkCustomerConsent(
      { email: "a@b.com", emailOptIn: true, preferredChannel: "email" },
      "email"
    ),
    { eligible: true, recipientAddress: "a@b.com" }
  );

  // Opted-in to email but missing address
  assert.deepEqual(
    checkCustomerConsent(
      { email: null, emailOptIn: true, preferredChannel: "email" },
      "email"
    ),
    { eligible: false, reason: "skipped_missing_contact" }
  );

  // Valid whatsapp opt-in with 'both'
  assert.deepEqual(
    checkCustomerConsent(
      { normalizedPhone: "+15550100", whatsappOptIn: true, preferredChannel: "both" },
      "whatsapp"
    ),
    { eligible: true, recipientAddress: "+15550100" }
  );
});

test("CRM Engagement - campaign transitions & dry-run messaging providers", async () => {
  assert.deepEqual(validateCampaignTransition("draft", "scheduled"), { valid: true });
  assert.deepEqual(validateCampaignTransition("scheduled", "completed"), { valid: true });
  assert.equal(validateCampaignTransition("completed", "draft").valid, false);

  const emailProvider = getMessagingProvider("email");
  const waProvider = getMessagingProvider("whatsapp");
  assert.equal(emailProvider.isConfigured(), true);
  assert.equal(waProvider.isConfigured(), true);

  const emailRes = await emailProvider.send({
    restaurantId: "r1",
    campaignId: "camp1",
    customerId: "c1",
    recipient: "guest@example.com",
    subject: "Welcome",
    body: "Hello!",
  });
  assert.equal(emailRes.ok, true);
  assert.equal(emailRes.simulated, true);
  assert.match(emailRes.providerMessageId || "", /^sim_email_/);

  const waRes = await waProvider.send({
    restaurantId: "r1",
    campaignId: "camp1",
    customerId: "c1",
    recipient: "+15550100",
    body: "Hello!",
  });
  assert.equal(waRes.ok, true);
  assert.equal(waRes.simulated, true);
  assert.match(waRes.providerMessageId || "", /^sim_wa_/);
});

test("CRM Engagement - migration 0012, journal, routes, and UI wiring", () => {
  const journal = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), "migrations/meta/_journal.json"), "utf8")
  );
  assert.equal(
    journal.entries.some(
      (e: { idx: number; tag: string }) => e.idx === 9 && e.tag === "0012_customer_engagement_campaigns"
    ),
    true
  );

  const migSql = fs.readFileSync(
    path.resolve(process.cwd(), "migrations/0012_customer_engagement_campaigns.sql"),
    "utf8"
  );
  assert.match(migSql, /"email_opt_in" boolean NOT NULL DEFAULT false/);
  assert.match(migSql, /"whatsapp_opt_in" boolean NOT NULL DEFAULT false/);
  assert.match(migSql, /campaigns_segment_tenant_fk/);
  assert.match(migSql, /campaign_deliveries_campaign_customer_uq/);

  const engRoutesSrc = fs.readFileSync(
    path.resolve(process.cwd(), "server/engagement-routes.ts"),
    "utf8"
  );
  assert.doesNotMatch(engRoutesSrc, /resolveTenantFromToken/);
  assert.match(engRoutesSrc, /requireRestaurantAccess/);
  assert.match(engRoutesSrc, /requirePermission\(/);

  const routesSrc = fs.readFileSync(path.resolve(process.cwd(), "server/routes.ts"), "utf8");
  assert.match(routesSrc, /registerEngagementRoutes\(app\)/);

  const custPageSrc = fs.readFileSync(
    path.resolve(process.cwd(), "client/src/pages/dashboard/customers.tsx"),
    "utf8"
  );
  assert.match(custPageSrc, /EngagementPanel/);
  assert.match(custPageSrc, /switch-customer-email-optin/);
  assert.match(engRoutesSrc, /FOR UPDATE/);
  assert.match(engRoutesSrc, /Completed status can only be set by dispatching the campaign/);

  const providersSrc = fs.readFileSync(
    path.resolve(process.cwd(), "server/messaging-providers.ts"),
    "utf8"
  );
  assert.doesNotMatch(providersSrc, /\bfetch\s*\(|node:http|node:https|axios|nodemailer|twilio/);
});

test("CRM Engagement - dispatch rechecks live consent, honors opt-outs on scheduled campaigns, and retries partial failures safely", async () => {
  const sendCalls: Array<{ customerId: string; recipient: string }> = [];
  let failCustomerB = true;

  const campaignState = {
    id: "camp_sched_1",
    restaurantId: "rest_1",
    segmentId: null as string | null,
    channel: "email",
    status: "scheduled",
    subject: "VIP Offer",
    messageBody: "20% off",
    completedAt: null as Date | null,
    sentCount: 0,
    skippedOptOutCount: 0,
  };

  // Snapshot loaded at segment evaluation time shows all 3 opted in
  const segmentSnapshot: CustomerWithEngagementMetrics[] = [
    {
      id: "cust_a",
      restaurantId: "rest_1",
      name: "Alice",
      phone: null,
      normalizedPhone: null,
      email: "alice@example.com",
      normalizedEmail: "alice@example.com",
      birthday: null,
      emailOptIn: true,
      whatsappOptIn: false,
      preferredChannel: "email",
      unsubscribedAt: null,
      visitCount: 2,
      lifetimeSpend: 100,
      lastVisitAt: null,
    },
    {
      id: "cust_b",
      restaurantId: "rest_1",
      name: "Bob",
      phone: null,
      normalizedPhone: null,
      email: "bob@example.com",
      normalizedEmail: "bob@example.com",
      birthday: null,
      emailOptIn: true,
      whatsappOptIn: false,
      preferredChannel: "email",
      unsubscribedAt: null,
      visitCount: 2,
      lifetimeSpend: 100,
      lastVisitAt: null,
    },
    {
      id: "cust_c",
      restaurantId: "rest_1",
      name: "Charlie",
      phone: null,
      normalizedPhone: null,
      email: "charlie@example.com",
      normalizedEmail: "charlie@example.com",
      birthday: null,
      emailOptIn: true,
      whatsappOptIn: false,
      preferredChannel: "email",
      unsubscribedAt: null,
      visitCount: 2,
      lifetimeSpend: 100,
      lastVisitAt: null,
    },
  ];

  // Live DB state: Charlie unsubscribed after the campaign was scheduled / snapshot loaded
  const liveConsent = new Map<string, DispatchConsentSnapshot>([
    [
      "cust_a",
      {
        id: "cust_a",
        email: "alice@example.com",
        phone: null,
        normalizedPhone: null,
        emailOptIn: true,
        whatsappOptIn: false,
        preferredChannel: "email",
        unsubscribedAt: null,
      },
    ],
    [
      "cust_b",
      {
        id: "cust_b",
        email: "bob@example.com",
        phone: null,
        normalizedPhone: null,
        emailOptIn: true,
        whatsappOptIn: false,
        preferredChannel: "email",
        unsubscribedAt: null,
      },
    ],
    [
      "cust_c",
      {
        id: "cust_c",
        email: "charlie@example.com",
        phone: null,
        normalizedPhone: null,
        emailOptIn: false,
        whatsappOptIn: false,
        preferredChannel: "none",
        unsubscribedAt: new Date("2026-12-08T10:00:00Z"),
      },
    ],
  ]);

  const deliveries = new Map<string, { customerId: string; status: string }>();

  const store: CampaignDispatchStore = {
    async lockCampaign(rId, cId) {
      return rId === campaignState.restaurantId && cId === campaignState.id ? { ...campaignState } : null;
    },
    async loadSegmentRules() {
      return {};
    },
    async loadCustomersWithMetrics() {
      return segmentSnapshot;
    },
    async getExistingDeliveries() {
      return Array.from(deliveries.values());
    },
    async getFreshCustomerConsent(_rId, custId) {
      return liveConsent.get(custId) ?? null;
    },
    async upsertDelivery(input) {
      deliveries.set(input.customerId, { customerId: input.customerId, status: input.status });
    },
    async updateCampaignOutcome(input) {
      campaignState.status = input.status;
      campaignState.completedAt = input.completedAt;
      campaignState.sentCount = input.sentCount;
      campaignState.skippedOptOutCount = input.skippedOptOutCount;
      return { ...campaignState };
    },
  };

  const flakyProviderFactory = () => ({
    name: "test_dry_run",
    channel: "email" as const,
    isConfigured: () => true,
    async send(req: { customerId: string; recipient: string }) {
      sendCalls.push({ customerId: req.customerId, recipient: req.recipient });
      if (req.customerId === "cust_b" && failCustomerB) {
        return { ok: false, providerName: "test_dry_run", error: "Simulated transient error", simulated: true };
      }
      return { ok: true, providerName: "test_dry_run", providerMessageId: `sim_${req.customerId}`, simulated: true };
    },
  });

  // First dispatch: Alice sent, Bob fails, Charlie blocked by live opt-out recheck
  const first = await executeCampaignDispatch(store, {
    restaurantId: "rest_1",
    campaignId: "camp_sched_1",
    providerFactory: flakyProviderFactory,
  });
  assert.equal(first.ok, true);
  if (first.ok) {
    assert.equal(first.campaign.status, "scheduled");
    assert.equal(first.campaign.completedAt, null);
    assert.equal(first.summary.sentCount, 1);
    assert.equal(first.summary.skippedOptOutCount, 1);
    assert.equal(first.summary.failedCount, 1);
  }
  assert.deepEqual(
    sendCalls.map((c) => c.customerId),
    ["cust_a", "cust_b"]
  );

  // Retry dispatch: Alice & Charlie must NOT be re-processed; only Bob is retried
  failCustomerB = false;
  sendCalls.length = 0;
  const retry = await executeCampaignDispatch(store, {
    restaurantId: "rest_1",
    campaignId: "camp_sched_1",
    providerFactory: flakyProviderFactory,
  });
  assert.equal(retry.ok, true);
  if (retry.ok) {
    assert.equal(retry.campaign.status, "completed");
    assert.notEqual(retry.campaign.completedAt, null);
    assert.equal(retry.summary.sentCount, 2);
    assert.equal(retry.summary.skippedOptOutCount, 1);
    assert.equal(retry.summary.failedCount, 0);
  }
  assert.deepEqual(
    sendCalls.map((c) => c.customerId),
    ["cust_b"]
  );

  // Third dispatch on completed campaign must be rejected
  const third = await executeCampaignDispatch(store, {
    restaurantId: "rest_1",
    campaignId: "camp_sched_1",
    providerFactory: flakyProviderFactory,
  });
  assert.deepEqual(third, {
    ok: false,
    statusCode: 400,
    error: "Campaign has already been dispatched",
  });
});
