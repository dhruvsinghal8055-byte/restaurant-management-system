import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { Pool } from "pg";
import { readMigrationFiles } from "drizzle-orm/migrator";

const MIGRATIONS_FOLDER = path.resolve(process.cwd(), "migrations");

async function runMigrations() {
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL environment variable is required");
    process.exit(1);
  }

  if (!fs.existsSync(path.join(MIGRATIONS_FOLDER, "meta", "_journal.json"))) {
    console.error(`Missing Drizzle journal at ${path.join(MIGRATIONS_FOLDER, "meta", "_journal.json")}`);
    process.exit(1);
  }

  const migrations = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER });

  console.log("Connecting to database...");
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: false } : undefined,
  });

  const client = await pool.connect();
  try {
    await client.query(`CREATE SCHEMA IF NOT EXISTS "drizzle"`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (
        id SERIAL PRIMARY KEY,
        hash text NOT NULL,
        created_at bigint
      )
    `);

    const existingRes = await client.query<{ hash: string; created_at: string }>(
      `SELECT hash, created_at FROM "drizzle"."__drizzle_migrations" ORDER BY created_at DESC`
    );
    const appliedHashes = new Set(existingRes.rows.map((r) => r.hash));

    console.log(`Found ${migrations.length} journaled migrations in ./migrations`);
    for (const migration of migrations) {
      if (appliedHashes.has(migration.hash)) {
        continue;
      }

      const fullSql = migration.sql.join("\n").trim();
      const hasExplicitTransaction = /^\s*BEGIN\s*;/im.test(fullSql) && /\bCOMMIT\s*;\s*$/im.test(fullSql);

      console.log(`Applying migration (hash=${migration.hash.slice(0, 12)}..., ts=${migration.folderMillis})...`);
      if (hasExplicitTransaction) {
        await client.query(fullSql);
        await client.query(
          `INSERT INTO "drizzle"."__drizzle_migrations" ("hash", "created_at") VALUES ($1, $2)`,
          [migration.hash, migration.folderMillis]
        );
      } else {
        await client.query("BEGIN");
        try {
          for (const stmt of migration.sql) {
            const trimmed = stmt.trim();
            if (trimmed) {
              await client.query(trimmed);
            }
          }
          await client.query(
            `INSERT INTO "drizzle"."__drizzle_migrations" ("hash", "created_at") VALUES ($1, $2)`,
            [migration.hash, migration.folderMillis]
          );
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK");
          throw err;
        }
      }
    }

    console.log("Migrations completed successfully!");
  } catch (error) {
    console.error("Migration failed:", error);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

runMigrations();
