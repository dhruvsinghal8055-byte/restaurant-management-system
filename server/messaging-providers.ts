import { randomUUID } from "node:crypto";

export type MessagingChannel = "email" | "whatsapp";

export interface MessagingSendRequest {
  restaurantId: string;
  campaignId: string;
  customerId: string;
  recipient: string;
  subject?: string | null;
  body: string;
}

export interface MessagingSendResult {
  ok: boolean;
  providerName: string;
  providerMessageId?: string;
  error?: string;
  simulated: boolean;
}

export interface MessagingProvider {
  readonly name: string;
  readonly channel: MessagingChannel;
  isConfigured(): boolean;
  send(request: MessagingSendRequest): Promise<MessagingSendResult>;
}

/**
 * Dry-run Email provider interface implementation.
 * Records deterministic simulated deliveries without requiring live SMTP/API credentials
 * or performing external network requests.
 */
export class DryRunEmailProvider implements MessagingProvider {
  readonly name = "dry_run_email";
  readonly channel: MessagingChannel = "email";

  isConfigured(): boolean {
    return true;
  }

  async send(request: MessagingSendRequest): Promise<MessagingSendResult> {
    if (!request.recipient || !request.recipient.includes("@")) {
      return {
        ok: false,
        providerName: this.name,
        error: "Invalid email recipient",
        simulated: true,
      };
    }
    return {
      ok: true,
      providerName: this.name,
      providerMessageId: `sim_email_${randomUUID()}`,
      simulated: true,
    };
  }
}

/**
 * Dry-run WhatsApp provider interface implementation.
 * Records deterministic simulated deliveries without requiring live Meta/Twilio credentials
 * or performing external network requests.
 */
export class DryRunWhatsAppProvider implements MessagingProvider {
  readonly name = "dry_run_whatsapp";
  readonly channel: MessagingChannel = "whatsapp";

  isConfigured(): boolean {
    return true;
  }

  async send(request: MessagingSendRequest): Promise<MessagingSendResult> {
    const digits = request.recipient.replace(/\D/g, "");
    if (digits.length < 7) {
      return {
        ok: false,
        providerName: this.name,
        error: "Invalid WhatsApp phone recipient",
        simulated: true,
      };
    }
    return {
      ok: true,
      providerName: this.name,
      providerMessageId: `sim_wa_${randomUUID()}`,
      simulated: true,
    };
  }
}

export function getMessagingProvider(channel: MessagingChannel): MessagingProvider {
  return channel === "whatsapp" ? new DryRunWhatsAppProvider() : new DryRunEmailProvider();
}
