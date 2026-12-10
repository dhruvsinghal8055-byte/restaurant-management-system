import { drizzle } from "drizzle-orm/node-postgres";
import pkg from "pg";
const { Pool } = pkg;
import * as schema from "@shared/schema";

// Database connection pool using environment variables
// These are set automatically by Replit's PostgreSQL or can be configured via .env
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: process.env.VERCEL ? 5 : 20,
  idleTimeoutMillis: 30000,
});

pool.on("error", (err) => {
  console.error("[db] Unexpected PostgreSQL pool error:", err.message);
});

const realDb = drizzle(pool, { schema });

let testDbOverride: any = null;

/**
 * Replaces the active Drizzle database instance strictly during isolated automated tests
 * (`NODE_ENV === "test"`). Throws if invoked outside a test environment.
 */
export function setDatabaseForTesting(mockDb: any | null): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("setDatabaseForTesting can only be called when NODE_ENV === 'test'");
  }
  testDbOverride = mockDb;
}

// Export delegating proxy so production uses realDb directly while isolated tests
// can inject an in-memory/disposable transactional DB without modifying callers.
export const db: typeof realDb = new Proxy(realDb, {
  get(_target, prop, _receiver) {
    const active: any = testDbOverride ?? realDb;
    const value = Reflect.get(active, prop, active);
    return typeof value === "function" ? value.bind(active) : value;
  },
});

// Export pool for raw queries and health checks
export { pool };

// Test database connection
export async function testConnection(): Promise<{ success: boolean; message: string }> {
  try {
    const client = await pool.connect();
    const result = await client.query("SELECT NOW() as current_time, version() as version");
    client.release();
    return {
      success: true,
      message: `Connected to PostgreSQL. Server time: ${result.rows[0].current_time}`,
    };
  } catch (error) {
    return {
      success: false,
      message: error instanceof Error ? error.message : "Unknown database error",
    };
  }
}

// Initialize database tables
export async function initializeDatabase(): Promise<void> {
  // Tables will be created via Drizzle migrations
  // This function can be used for any startup initialization
  console.log("[db] Database initialized");
}

function getPgErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const err = error as { code?: string; cause?: { code?: string } };
  return err.code ?? err.cause?.code;
}

/**
 * Executes a database transaction and retries the entire transaction on
 * PostgreSQL deadlock (40P01) or serialization failure (40001).
 * Callers must keep the callback idempotent and defer external side effects
 * (HTTP responses, WebSocket emissions) until after this function resolves.
 */
export async function withTransactionRetry<T>(
  fn: (tx: Parameters<Parameters<typeof realDb.transaction>[0]>[0]) => Promise<T>,
  maxAttempts = 4
): Promise<T> {
  let attempt = 0;
  while (true) {
    attempt++;
    try {
      return await db.transaction(fn);
    } catch (error) {
      const code = getPgErrorCode(error);
      if ((code === "40P01" || code === "40001") && attempt < maxAttempts) {
        const delayMs = 10 * attempt + Math.floor(Math.random() * 15);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw error;
    }
  }
}
