import { drizzle } from "drizzle-orm/node-postgres";
import pkg from "pg";
const { Pool } = pkg;
import * as schema from "@shared/schema";

// Database connection pool using environment variables
// These are set automatically by Replit's PostgreSQL or can be configured via .env
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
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
