import crypto from "node:crypto";

export interface EncryptedCredentialsEnvelope {
  __encrypted: true;
  v: 1;
  alg: "aes-256-gcm";
  iv: string;
  tag: string;
  ciphertext: string;
}

export interface CredentialAadContext {
  restaurantId: string;
  provider: string;
}

const DEV_ONLY_CRED_KEY_SEED = "restaurant-os:dev-only-credentials-key";

export function resolveCredentialEncryptionKey(): Buffer {
  const raw = (
    process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY ||
    process.env.CREDENTIALS_ENCRYPTION_KEY ||
    process.env.PAYMENT_CREDENTIALS_KEY ||
    ""
  ).trim();

  if (!raw) {
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        "PAYMENT_CREDENTIALS_ENCRYPTION_KEY, CREDENTIALS_ENCRYPTION_KEY, or PAYMENT_CREDENTIALS_KEY environment variable is required in production"
      );
    }
    return crypto.createHash("sha256").update(DEV_ONLY_CRED_KEY_SEED).digest();
  }

  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, "hex");
  }

  const base64Buf = Buffer.from(raw, "base64");
  if (base64Buf.length === 32 && base64Buf.toString("base64").replace(/=+$/, "") === raw.replace(/=+$/, "")) {
    return base64Buf;
  }

  return crypto.createHash("sha256").update(`restaurant-os:cred-key:${raw}`).digest();
}

export function isEncryptedCredentialsEnvelope(value: unknown): value is EncryptedCredentialsEnvelope {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    v.__encrypted === true &&
    v.v === 1 &&
    v.alg === "aes-256-gcm" &&
    typeof v.iv === "string" &&
    typeof v.tag === "string" &&
    typeof v.ciphertext === "string"
  );
}

function buildAad(ctx?: CredentialAadContext): Buffer | undefined {
  if (!ctx) return undefined;
  return Buffer.from(`${ctx.restaurantId}:${ctx.provider}`, "utf8");
}

export function encryptProviderCredentials(
  credentials: Record<string, any>,
  aadContext?: CredentialAadContext
): EncryptedCredentialsEnvelope {
  const key = resolveCredentialEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const aad = buildAad(aadContext);
  if (aad) {
    cipher.setAAD(aad);
  }
  const plaintext = JSON.stringify(credentials);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    __encrypted: true,
    v: 1,
    alg: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: encrypted.toString("base64"),
  };
}

export function decryptProviderCredentials(
  stored: unknown,
  aadContext?: CredentialAadContext
): Record<string, any> | null {
  if (!stored || typeof stored !== "object") {
    return null;
  }

  // Backward compatibility: preserve existing legacy plaintext JSON credentials
  if (!isEncryptedCredentialsEnvelope(stored)) {
    return { ...(stored as Record<string, any>) };
  }

  const key = resolveCredentialEncryptionKey();
  const iv = Buffer.from(stored.iv, "base64");
  const tag = Buffer.from(stored.tag, "base64");
  const ciphertext = Buffer.from(stored.ciphertext, "base64");

  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  const aad = buildAad(aadContext);
  if (aad) {
    decipher.setAAD(aad);
  }
  decipher.setAuthTag(tag);

  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  const parsed = JSON.parse(decrypted);
  if (!parsed || typeof parsed !== "object") {
    return null;
  }
  return parsed as Record<string, any>;
}

export function maskProviderCredentials(credentials: Record<string, any> | null): Record<string, string | boolean> {
  if (!credentials || typeof credentials !== "object") {
    return { configured: false };
  }

  const masked: Record<string, string | boolean> = { configured: true };
  for (const [k, v] of Object.entries(credentials)) {
    if (k === "mode" || k === "keyId" || k === "publishableKey") {
      masked[k] = String(v);
    } else if (typeof v === "string" && v.length > 4) {
      masked[k] = "••••" + v.slice(-4);
    } else {
      masked[k] = "••••";
    }
  }
  return masked;
}
