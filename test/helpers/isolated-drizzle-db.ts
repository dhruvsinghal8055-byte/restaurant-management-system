import { PgDialect } from "drizzle-orm/pg-core";
import { getTableColumns, getTableName, sql } from "drizzle-orm";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { Duplex, Readable } from "node:stream";
import type { Express } from "express";
import express from "express";
import cookieParser from "cookie-parser";
import http from "node:http";
import type { SchemaCapabilities } from "../../server/db-compat";

const pgDialect = new PgDialect();

export class SimulatedPgError extends Error {
  code: string;
  constraint?: string;
  constructor(code: string, message: string, constraint?: string) {
    super(message);
    this.code = code;
    this.constraint = constraint;
  }
}

function getTableNameSafe(obj: any): string | null {
  try {
    return obj && typeof obj === "object" && Symbol.for("drizzle:Name") in obj
      ? getTableName(obj)
      : null;
  } catch {
    return null;
  }
}

interface TableMeta {
  name: string;
  sqlToJs: Map<string, string>;
  jsToSql: Map<string, string>;
  defaults: Map<string, () => any>;
}

const tableMetaCache = new WeakMap<object, TableMeta>();

function safeClone<T>(val: T): T {
  if (val === null || val === undefined || typeof val !== "object") return val;
  if (val instanceof Date) return new Date(val.getTime()) as unknown as T;
  if ("queryChunks" in (val as any)) return undefined as unknown as T;
  return structuredClone(val);
}

function getMeta(table: any): TableMeta {
  let cached = tableMetaCache.get(table);
  if (cached) return cached;
  const name = getTableName(table);
  const cols = getTableColumns(table) as Record<string, any>;
  const sqlToJs = new Map<string, string>();
  const jsToSql = new Map<string, string>();
  const defaults = new Map<string, () => any>();

  for (const [jsKey, col] of Object.entries(cols)) {
    const sqlName = col.name as string;
    sqlToJs.set(sqlName, jsKey);
    jsToSql.set(jsKey, sqlName);
    if (jsKey === "id" && col.dataType === "string") {
      defaults.set(jsKey, () => crypto.randomUUID());
    } else if (typeof col.defaultFn === "function") {
      defaults.set(jsKey, () => col.defaultFn());
    } else if (col.hasDefault && col.default !== undefined && !(typeof col.default === "object" && col.default !== null && "queryChunks" in col.default)) {
      const def = col.default;
      defaults.set(jsKey, () => (typeof def === "function" ? def() : safeClone(def)));
    } else if (jsKey === "createdAt" || jsKey === "updatedAt") {
      defaults.set(jsKey, () => new Date());
    }
  }

  cached = { name, sqlToJs, jsToSql, defaults };
  tableMetaCache.set(table, cached);
  return cached;
}

function getFieldValue(row: Record<string, any>, ref: string, tables: TableMeta[], joinAliasRows?: Map<string, Record<string, any>>): any {
  const parts = ref.split(".");
  if (parts.length === 2) {
    const [tblName, colName] = parts;
    if (joinAliasRows && joinAliasRows.has(tblName)) {
      const r = joinAliasRows.get(tblName)!;
      const meta = tables.find((t) => t.name === tblName);
      const jsKey = meta?.sqlToJs.get(colName) ?? colName;
      return r[jsKey];
    }
    const meta = tables.find((t) => t.name === tblName) ?? tables[0];
    const jsKey = meta?.sqlToJs.get(colName) ?? colName;
    return row[jsKey];
  }
  const colName = parts[0];
  for (const t of tables) {
    const jsKey = t.sqlToJs.get(colName);
    if (jsKey && jsKey in row) return row[jsKey];
  }
  return row[colName];
}

// Tokenizer & parser for PgDialect compiled SQL predicates / order expressions
interface Token {
  type: "ident" | "param" | "string" | "number" | "op" | "paren" | "comma" | "kw";
  value: string;
}

const KEYWORDS = new Set([
  "and", "or", "not", "in", "is", "null", "true", "false", "ilike", "like", "asc", "desc",
]);

function tokenizeSql(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push({ type: "paren", value: ch });
      i++;
      continue;
    }
    if (ch === ",") {
      tokens.push({ type: "comma", value: "," });
      i++;
      continue;
    }
    if (ch === '"') {
      let ident = "";
      i++;
      while (i < input.length) {
        if (input[i] === '"') {
          i++;
          break;
        }
        ident += input[i++];
      }
      if (input[i] === "." && input[i + 1] === '"') {
        i += 2;
        let col = "";
        while (i < input.length) {
          if (input[i] === '"') {
            i++;
            break;
          }
          col += input[i++];
        }
        ident = `${ident}.${col}`;
      }
      tokens.push({ type: "ident", value: ident });
      continue;
    }
    if (ch === "'" ) {
      let str = "";
      i++;
      while (i < input.length) {
        if (input[i] === "'" && input[i + 1] === "'") {
          str += "'";
          i += 2;
        } else if (input[i] === "'") {
          i++;
          break;
        } else {
          str += input[i++];
        }
      }
      tokens.push({ type: "string", value: str });
      continue;
    }
    if (ch === "$" && /\d/.test(input[i + 1] || "")) {
      let num = "$";
      i++;
      while (i < input.length && /\d/.test(input[i])) num += input[i++];
      tokens.push({ type: "param", value: num });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "-" && /[0-9]/.test(input[i + 1] || ""))) {
      let num = ch;
      i++;
      while (i < input.length && /[0-9.]/.test(input[i])) num += input[i++];
      tokens.push({ type: "number", value: num });
      continue;
    }
    if (input.startsWith("->>", i)) {
      tokens.push({ type: "op", value: "->>" });
      i += 3;
      continue;
    }
    if (input.startsWith("->", i)) {
      tokens.push({ type: "op", value: "->" });
      i += 2;
      continue;
    }
    if (input.startsWith("::", i)) {
      i += 2;
      let castType = "";
      while (i < input.length && /[a-zA-Z0-9_]/.test(input[i])) castType += input[i++];
      tokens.push({ type: "op", value: `::${castType}` });
      continue;
    }
    const two = input.slice(i, i + 2);
    if (two === "!=" || two === "<>" || two === "<=" || two === ">=") {
      tokens.push({ type: "op", value: two });
      i += 2;
      continue;
    }
    if ("=<>+-*/".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      i++;
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let word = "";
      while (i < input.length && /[a-zA-Z0-9_.]/.test(input[i])) word += input[i++];
      const lower = word.toLowerCase();
      if (KEYWORDS.has(lower)) {
        tokens.push({ type: "kw", value: lower });
      } else {
        tokens.push({ type: "ident", value: word });
      }
      continue;
    }
    i++;
  }
  return tokens;
}

function compareValues(a: any, b: any): number {
  if (a === b) return 0;
  if (a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  const da = a instanceof Date ? a.getTime() : null;
  const db = b instanceof Date ? b.getTime() : null;
  if (da !== null || db !== null) {
    const ta = da ?? new Date(a).getTime();
    const tb = db ?? new Date(b).getTime();
    return ta < tb ? -1 : ta > tb ? 1 : 0;
  }
  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : 1;
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function evaluateWhere(
  sqlStr: string,
  params: any[],
  row: Record<string, any>,
  tables: TableMeta[],
  joinAliasRows?: Map<string, Record<string, any>>
): boolean {
  if (!sqlStr.trim()) return true;
  const tokens = tokenizeSql(sqlStr);
  let pos = 0;

  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseOr(): any {
    let left = parseAnd();
    while (peek()?.type === "kw" && peek()?.value === "or") {
      consume();
      const right = parseAnd();
      left = Boolean(left) || Boolean(right);
    }
    return left;
  }

  function parseAnd(): any {
    let left = parseNot();
    while (peek()?.type === "kw" && peek()?.value === "and") {
      consume();
      const right = parseNot();
      left = Boolean(left) && Boolean(right);
    }
    return left;
  }

  function parseNot(): any {
    if (peek()?.type === "kw" && peek()?.value === "not") {
      consume();
      return !parseNot();
    }
    return parseComparison();
  }

  function parseComparison(): any {
    const left = parsePrimary();
    const next = peek();
    if (!next) return left;

    if (next.type === "kw" && next.value === "is") {
      consume();
      let negate = false;
      if (peek()?.type === "kw" && peek()?.value === "not") {
        consume();
        negate = true;
      }
      if (peek()?.type === "kw" && peek()?.value === "null") {
        consume();
        const isNull = left === null || left === undefined;
        return negate ? !isNull : isNull;
      }
      if (peek()?.type === "kw" && (peek()?.value === "true" || peek()?.value === "false")) {
        const expected = consume().value === "true";
        const eq = Boolean(left) === expected;
        return negate ? !eq : eq;
      }
    }

    let notPrefix = false;
    if (next.type === "kw" && next.value === "not") {
      const after = tokens[pos + 1];
      if (after?.type === "kw" && (after.value === "in" || after.value === "like" || after.value === "ilike")) {
        consume();
        notPrefix = true;
      }
    }

    const opTok = peek();
    if (opTok?.type === "kw" && opTok.value === "in") {
      consume();
      if (peek()?.value === "(") consume();
      const list: any[] = [];
      while (peek() && peek()!.value !== ")") {
        list.push(parsePrimary());
        if (peek()?.type === "comma") consume();
      }
      if (peek()?.value === ")") consume();
      const matched = list.some((item) => compareValues(left, item) === 0);
      return notPrefix ? !matched : matched;
    }

    if (opTok?.type === "kw" && (opTok.value === "like" || opTok.value === "ilike")) {
      consume();
      const pattern = String(parsePrimary() ?? "");
      const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".");
      const re = new RegExp(`^${escaped}$`, opTok.value === "ilike" ? "i" : "");
      const matched = left != null && re.test(String(left));
      return notPrefix ? !matched : matched;
    }

    if (opTok?.type === "op" && ["=", "!=", "<>", "<", "<=", ">", ">="].includes(opTok.value)) {
      consume();
      const right = parsePrimary();
      if (left == null || right == null) return false;
      const cmp = compareValues(left, right);
      switch (opTok.value) {
        case "=": return cmp === 0;
        case "!=":
        case "<>": return cmp !== 0;
        case "<": return cmp < 0;
        case "<=": return cmp <= 0;
        case ">": return cmp > 0;
        case ">=": return cmp >= 0;
      }
    }

    return left;
  }

  function parsePrimary(): any {
    const tok = peek();
    if (!tok) return undefined;
    let val: any;

    if (tok.type === "paren" && tok.value === "(") {
      consume();
      val = parseOr();
      if (peek()?.type === "paren" && peek()?.value === ")") consume();
    } else if (tok.type === "param") {
      consume();
      const idx = parseInt(tok.value.slice(1), 10) - 1;
      val = params[idx];
    } else if (tok.type === "string") {
      consume();
      val = tok.value;
    } else if (tok.type === "number") {
      consume();
      val = tok.value.includes(".") ? Number(tok.value) : Number(tok.value);
    } else if (tok.type === "kw") {
      consume();
      if (tok.value === "true") val = true;
      else if (tok.value === "false") val = false;
      else if (tok.value === "null") val = null;
    } else if (tok.type === "ident") {
      consume();
      // Function call fallback e.g. lower(...)
      if (peek()?.value === "(") {
        consume();
        const args: any[] = [];
        while (peek() && peek()!.value !== ")") {
          args.push(parseOr());
          if (peek()?.type === "comma") consume();
        }
        if (peek()?.value === ")") consume();
        if (tok.value.toLowerCase() === "lower") {
          val = args[0] != null ? String(args[0]).toLowerCase() : null;
        } else if (tok.value.toLowerCase() === "coalesce") {
          val = args.find((a) => a !== null && a !== undefined) ?? null;
        } else {
          val = args[0];
        }
      } else {
        val = getFieldValue(row, tok.value, tables, joinAliasRows);
      }
    } else {
      consume();
      val = undefined;
    }

    // Handle trailing JSON extraction / type casts
    while (peek()?.type === "op" && (peek()!.value === "->>" || peek()!.value === "->" || peek()!.value.startsWith("::"))) {
      const post = consume();
      if (post.value === "->>" || post.value === "->") {
        const key = parsePrimary();
        if (val && typeof val === "object") {
          const extracted = val[String(key)];
          val = post.value === "->>" && extracted != null ? String(extracted) : extracted ?? null;
        } else {
          val = null;
        }
      } else if (post.value === "::int" || post.value === "::integer") {
        val = val == null ? null : parseInt(String(val), 10);
      } else if (post.value === "::text") {
        val = val == null ? null : String(val);
      }
    }

    return val;
  }

  return Boolean(parseOr());
}

class AsyncMutex {
  private queue: Array<() => void> = [];
  private holderTx: number | null = null;

  async acquire(txId: number): Promise<void> {
    if (this.holderTx === txId) return;
    if (this.holderTx === null) {
      this.holderTx = txId;
      return;
    }
    await new Promise<void>((resolve) => {
      this.queue.push(resolve);
    });
    this.holderTx = txId;
  }

  release(txId: number): void {
    if (this.holderTx !== txId) return;
    const next = this.queue.shift();
    if (next) {
      this.holderTx = -1; // hand off immediately
      next();
    } else {
      this.holderTx = null;
    }
  }
}

export interface LockLogEntry {
  txId: number;
  table: string;
  ids: string[];
}

export interface AdvisoryLockLogEntry {
  txId: number;
  key: string;
}

export class IsolatedDrizzleDatabase {
  private rootStore = new Map<string, any[]>();
  private rowMutexes = new Map<string, AsyncMutex>();
  private advisoryMutexes = new Map<string, AsyncMutex>();
  private capabilities: SchemaCapabilities = {
    hasOrderCurrency: true,
    hasPaymentCurrency: true,
    hasTaxRateBasis: true,
    hasOrderRefunds: true,
    hasInventoryOrderColumns: true,
    hasInventorySupplierColumn: true,
    hasPurchasingTables: true,
    hasWasteTables: true,
    hasStocktakeTables: true,
  };
  private nextTxId = 1;
  private onceErrors: Array<{ table: string; op: string; error: Error; onBeforeThrow?: () => void }> = [];
  public lockLog: LockLogEntry[] = [];
  public advisoryLockLog: AdvisoryLockLogEntry[] = [];

  _setMockCapabilities(caps: Partial<SchemaCapabilities>): void {
    this.capabilities = { ...this.capabilities, ...caps };
  }

  _getMockCapabilities(): SchemaCapabilities {
    return { ...this.capabilities };
  }

  _injectErrorOnce(table: string, op: "insert" | "update" | "select", error: Error, onBeforeThrow?: () => void): void {
    this.onceErrors.push({ table, op, error, onBeforeThrow });
  }

  private consumeInjectedError(table: string, op: string): void {
    const idx = this.onceErrors.findIndex((e) => e.table === table && e.op === op);
    if (idx !== -1) {
      const [item] = this.onceErrors.splice(idx, 1);
      if (item.onBeforeThrow) item.onBeforeThrow();
      throw item.error;
    }
  }

  seedTable(table: any, rows: Record<string, any>[]): void {
    const meta = getMeta(table);
    const existing = this.rootStore.get(meta.name) ?? [];
    for (const row of rows) {
      const full = this.applyDefaults(meta, row);
      existing.push(structuredClone(full));
    }
    this.rootStore.set(meta.name, existing);
  }

  getTableRows<T = Record<string, any>>(table: any): T[] {
    const meta = getMeta(table);
    return structuredClone(this.rootStore.get(meta.name) ?? []);
  }

  private applyDefaults(meta: TableMeta, raw: Record<string, any>): Record<string, any> {
    const out: Record<string, any> = { ...raw };
    for (const [jsKey, fn] of meta.defaults.entries()) {
      if (out[jsKey] === undefined) {
        out[jsKey] = fn();
      }
    }
    return out;
  }

  private assertTableAndColumnCapabilities(tableName: string, colsUsed: Set<string> | "all"): void {
    if (tableName === "order_refunds" && !this.capabilities.hasOrderRefunds) {
      throw new SimulatedPgError("42P01", 'relation "order_refunds" does not exist');
    }
    if (tableName === "inventory_transactions" && !this.capabilities.hasInventoryOrderColumns) {
      if (colsUsed === "all" || colsUsed.has("order_id") || colsUsed.has("idempotency_key")) {
        throw new SimulatedPgError("42703", 'column "order_id" of relation "inventory_transactions" does not exist');
      }
    }
    const checkCol = (colName: string) => colsUsed === "all" || colsUsed.has(colName);
    if (tableName === "orders" && !this.capabilities.hasOrderCurrency && checkCol("currency")) {
      throw new SimulatedPgError("42703", 'column "currency" of relation "orders" does not exist');
    }
    if (tableName === "payments" && !this.capabilities.hasPaymentCurrency && checkCol("currency")) {
      throw new SimulatedPgError("42703", 'column "currency" of relation "payments" does not exist');
    }
    if (tableName === "restaurants" && !this.capabilities.hasTaxRateBasis && checkCol("tax_rate_basis")) {
      throw new SimulatedPgError("42703", 'column "tax_rate_basis" of relation "restaurants" does not exist');
    }
    if (tableName === "inventory_items" && !this.capabilities.hasInventorySupplierColumn && checkCol("supplier_id")) {
      throw new SimulatedPgError("42703", 'column "supplier_id" of relation "inventory_items" does not exist');
    }
  }

  private getRowMutex(table: string, id: string): AsyncMutex {
    const key = `${table}:${id}`;
    let m = this.rowMutexes.get(key);
    if (!m) {
      m = new AsyncMutex();
      this.rowMutexes.set(key, m);
    }
    return m;
  }

  private getAdvisoryMutex(key: string): AsyncMutex {
    let m = this.advisoryMutexes.get(key);
    if (!m) {
      m = new AsyncMutex();
      this.advisoryMutexes.set(key, m);
    }
    return m;
  }

  createExecutor(txState?: {
    txId: number;
    txStore: Map<string, any[]>;
    heldRowMutexes: AsyncMutex[];
    heldAdvisoryMutexes: AsyncMutex[];
  }): any {
    const dbRef = this;

    const readTableRows = (tableName: string): any[] => {
      if (txState && txState.txStore.has(tableName)) {
        return txState.txStore.get(tableName)!;
      }
      return structuredClone(dbRef.rootStore.get(tableName) ?? []);
    };

    const writableTableRows = (tableName: string): any[] => {
      if (!txState) {
        let rows = dbRef.rootStore.get(tableName);
        if (!rows) {
          rows = [];
          dbRef.rootStore.set(tableName, rows);
        }
        return rows;
      }
      if (!txState.txStore.has(tableName)) {
        txState.txStore.set(tableName, structuredClone(dbRef.rootStore.get(tableName) ?? []));
      }
      return txState.txStore.get(tableName)!;
    };

    const projectRow = (
      selection: Record<string, any> | undefined,
      row: Record<string, any>,
      tables: TableMeta[],
      joinAliasRows: Map<string, Record<string, any>>,
      allGroupRows?: Array<{ row: Record<string, any>; joins: Map<string, Record<string, any>> }>
    ): any => {
      if (!selection) {
        return structuredClone(row);
      }
      const out: Record<string, any> = {};
      for (const [alias, sel] of Object.entries(selection)) {
        if (sel && typeof sel === "object" && "columnType" in sel && "name" in sel && "table" in sel) {
          const tblName = getTableName(sel.table);
          const tblMeta = tables.find((t) => t.name === tblName);
          const jsKey = tblMeta?.sqlToJs.get(sel.name) ?? sel.name;
          const targetRow = joinAliasRows.get(tblName) ?? row;
          out[alias] = targetRow[jsKey] ?? null;
        } else if (sel && typeof sel === "object" && "queryChunks" in sel) {
          const q = pgDialect.sqlToQuery(sel);
          const sqlLower = q.sql.trim().toLowerCase();
          if (sqlLower.includes("count(")) {
            out[alias] = allGroupRows ? allGroupRows.length : 1;
          } else {
            out[alias] = null;
          }
        } else if (sel && typeof sel === "object" && !Array.isArray(sel)) {
          // Nested selection map e.g. { domain: restaurantDomains, restaurant: restaurantCols }
          if (getTableNameSafe(sel)) {
            const tblName = getTableNameSafe(sel)!;
            const targetRow = joinAliasRows.get(tblName) ?? row;
            out[alias] = structuredClone(targetRow);
          } else {
            out[alias] = projectRow(sel, row, tables, joinAliasRows, allGroupRows);
          }
        } else {
          out[alias] = null;
        }
      }
      return out;
    };

    const extractReferencedColumns = (tableName: string, selection?: Record<string, any>, whereCond?: any): Set<string> | "all" => {
      if (!selection) return "all";
      const cols = new Set<string>();
      const walkSelection = (sel: Record<string, any>) => {
        for (const val of Object.values(sel)) {
          if (val && typeof val === "object" && "name" in val && "table" in val) {
            if (getTableName(val.table) === tableName) cols.add(val.name);
          } else if (val && typeof val === "object" && !("queryChunks" in val)) {
            if (getTableNameSafe(val) === tableName) {
              for (const c of Object.values(getTableColumns(val) as Record<string, any>)) {
                cols.add(c.name);
              }
            } else {
              walkSelection(val);
            }
          }
        }
      };
      walkSelection(selection);
      if (whereCond) {
        const q = pgDialect.sqlToQuery(whereCond);
        const matches = q.sql.match(new RegExp(`"${tableName}"\\."([^"]+)"`, "g")) ?? [];
        for (const m of matches) {
          const colName = m.split(".")[1]?.replace(/"/g, "");
          if (colName) cols.add(colName);
        }
      }
      return cols;
    };

    const executor: any = {
      _getMockCapabilities: () => dbRef._getMockCapabilities(),

      execute: async (query: any) => {
        const compiled = pgDialect.sqlToQuery(query);
        const sqlLower = compiled.sql.toLowerCase();

        // Advisory lock
        if (sqlLower.includes("pg_advisory_xact_lock")) {
          const key = String(compiled.params[0] ?? "default");
          if (txState) {
            const m = dbRef.getAdvisoryMutex(key);
            await m.acquire(txState.txId);
            if (!txState.heldAdvisoryMutexes.includes(m)) {
              txState.heldAdvisoryMutexes.push(m);
            }
            dbRef.advisoryLockLog.push({ txId: txState.txId, key });
          }
          return { rows: [{ pg_advisory_xact_lock: "" }] };
        }

        // Schema capability query
        if (sqlLower.includes("information_schema.columns")) {
          return {
            rows: [
              {
                has_order_currency: dbRef.capabilities.hasOrderCurrency,
                has_payment_currency: dbRef.capabilities.hasPaymentCurrency,
                has_tax_rate_basis: dbRef.capabilities.hasTaxRateBasis,
                has_order_refunds: dbRef.capabilities.hasOrderRefunds,
                has_inventory_order_columns: Boolean(dbRef.capabilities.hasInventoryOrderColumns),
                has_inventory_supplier_column: Boolean(dbRef.capabilities.hasInventorySupplierColumn),
                has_purchasing_tables: Boolean(dbRef.capabilities.hasPurchasingTables),
                has_waste_tables: Boolean(dbRef.capabilities.hasWasteTables),
                has_stocktake_tables: Boolean(dbRef.capabilities.hasStocktakeTables),
              },
            ],
          };
        }

        // Pre-0005 inventory_transactions raw INSERT compatibility
        if (sqlLower.includes('insert into "inventory_transactions"')) {
          dbRef.consumeInjectedError("inventory_transactions", "insert");
          const [restaurantId, inventoryItemId, userId, type, quantity, previousStock, newStock, costPerUnit, notes] = compiled.params;
          const rows = writableTableRows("inventory_transactions");
          const row = {
            id: crypto.randomUUID(),
            restaurantId,
            inventoryItemId,
            userId: userId ?? null,
            type,
            quantity,
            previousStock,
            newStock,
            costPerUnit,
            notes,
            createdAt: new Date(),
          };
          rows.push(row);
          return { rows: [row] };
        }

        return { rows: [] };
      },

      select: (selection?: Record<string, any>) => {
        let baseTable: any;
        const joins: Array<{ table: any; on: any; type: "inner" | "left" }> = [];
        let whereExpr: any;
        let orderByExprs: any[] = [];
        let limitVal: number | undefined;
        let offsetVal = 0;
        let forUpdate = false;

        const runQuery = async (): Promise<any[]> => {
          const baseMeta = getMeta(baseTable);
          dbRef.assertTableAndColumnCapabilities(
            baseMeta.name,
            extractReferencedColumns(baseMeta.name, selection, whereExpr)
          );
          for (const j of joins) {
            const jMeta = getMeta(j.table);
            dbRef.assertTableAndColumnCapabilities(
              jMeta.name,
              extractReferencedColumns(jMeta.name, selection, whereExpr)
            );
          }
          dbRef.consumeInjectedError(baseMeta.name, "select");

          const allTables = [baseMeta, ...joins.map((j) => getMeta(j.table))];
          const baseRows = readTableRows(baseMeta.name);

          let combined: Array<{ row: Record<string, any>; joins: Map<string, Record<string, any>> }> = baseRows.map(
            (r) => ({
              row: r,
              joins: new Map([[baseMeta.name, r]]),
            })
          );

          for (const j of joins) {
            const jMeta = getMeta(j.table);
            const jRows = readTableRows(jMeta.name);
            const onCompiled = pgDialect.sqlToQuery(j.on);
            const nextCombined: typeof combined = [];
            for (const entry of combined) {
              let matched = false;
              for (const jr of jRows) {
                const candidateJoins = new Map(entry.joins);
                candidateJoins.set(jMeta.name, jr);
                if (evaluateWhere(onCompiled.sql, onCompiled.params, entry.row, allTables, candidateJoins)) {
                  matched = true;
                  nextCombined.push({ row: entry.row, joins: candidateJoins });
                }
              }
              if (!matched && j.type === "left") {
                nextCombined.push(entry);
              }
            }
            combined = nextCombined;
          }

          if (whereExpr) {
            const compiled = pgDialect.sqlToQuery(whereExpr);
            combined = combined.filter((entry) =>
              evaluateWhere(compiled.sql, compiled.params, entry.row, allTables, entry.joins)
            );
          }

          if (orderByExprs.length > 0) {
            combined.sort((a, b) => {
              for (const ob of orderByExprs) {
                if (ob && typeof ob === "object" && "name" in ob && "table" in ob) {
                  const tblName = getTableName(ob.table);
                  const ident = `${tblName}.${ob.name}`;
                  const va = getFieldValue(a.row, ident, allTables, a.joins);
                  const vb = getFieldValue(b.row, ident, allTables, b.joins);
                  const cmp = compareValues(va, vb);
                  if (cmp !== 0) return cmp;
                  continue;
                }
                const sqlObj = typeof ob?.getSQL === "function" ? ob.getSQL() : ob;
                const q = pgDialect.sqlToQuery(sqlObj);
                const tokens = tokenizeSql(q.sql);
                const ident = tokens.find((t) => t.type === "ident")?.value;
                const isDesc = tokens.some((t) => t.type === "kw" && t.value === "desc");
                if (ident) {
                  const va = getFieldValue(a.row, ident, allTables, a.joins);
                  const vb = getFieldValue(b.row, ident, allTables, b.joins);
                  const cmp = compareValues(va, vb);
                  if (cmp !== 0) return isDesc ? -cmp : cmp;
                }
              }
              return 0;
            });
          }

          if (offsetVal > 0) {
            combined = combined.slice(offsetVal);
          }
          if (limitVal !== undefined) {
            combined = combined.slice(0, limitVal);
          }

          // Lock rows in sorted query order if .for("update") was requested
          if (forUpdate && txState && combined.length > 0) {
            const lockedIds: string[] = [];
            for (const entry of combined) {
              const rowId = String(entry.row.id ?? "");
              if (rowId) {
                lockedIds.push(rowId);
                const mutex = dbRef.getRowMutex(baseMeta.name, rowId);
                await mutex.acquire(txState.txId);
                if (!txState.heldRowMutexes.includes(mutex)) {
                  txState.heldRowMutexes.push(mutex);
                }
              }
            }
            dbRef.lockLog.push({ txId: txState.txId, table: baseMeta.name, ids: lockedIds });

            // Re-read committed rows if table wasn't modified by this tx yet (Read Committed semantics!)
            if (!txState.txStore.has(baseMeta.name)) {
              const freshRows = readTableRows(baseMeta.name);
              const freshById = new Map(freshRows.map((r) => [String(r.id), r]));
              combined = combined
                .map((entry) => {
                  const fresh = freshById.get(String(entry.row.id));
                  if (!fresh) return entry;
                  const nextJoins = new Map(entry.joins);
                  nextJoins.set(baseMeta.name, fresh);
                  return { row: fresh, joins: nextJoins };
                })
                .filter((entry) =>
                  whereExpr
                    ? (() => {
                        const compiled = pgDialect.sqlToQuery(whereExpr);
                        return evaluateWhere(compiled.sql, compiled.params, entry.row, allTables, entry.joins);
                      })()
                    : true
                );
            }
          }

          // Detect aggregate-only COUNT(*) query without rows
          const hasAggregate = selection && Object.values(selection).some(
            (v) => v && typeof v === "object" && "queryChunks" in v && pgDialect.sqlToQuery(v).sql.toLowerCase().includes("count(")
          );
          if (hasAggregate) {
            return [projectRow(selection, combined[0]?.row ?? {}, allTables, combined[0]?.joins ?? new Map(), combined)];
          }

          return combined.map((entry) => projectRow(selection, entry.row, allTables, entry.joins));
        };

        const builder: any = {
          from: (tbl: any) => {
            baseTable = tbl;
            return builder;
          },
          innerJoin: (tbl: any, on: any) => {
            joins.push({ table: tbl, on, type: "inner" });
            return builder;
          },
          leftJoin: (tbl: any, on: any) => {
            joins.push({ table: tbl, on, type: "left" });
            return builder;
          },
          where: (cond: any) => {
            whereExpr = cond;
            return builder;
          },
          orderBy: (...exprs: any[]) => {
            orderByExprs = exprs.flat();
            return builder;
          },
          limit: (n: number) => {
            limitVal = n;
            return builder;
          },
          offset: (n: number) => {
            offsetVal = n;
            return builder;
          },
          for: (_mode: string) => {
            forUpdate = true;
            return builder;
          },
          $dynamic: () => builder,
          then: (resolve: any, reject: any) => runQuery().then(resolve, reject),
        };
        return builder;
      },

      insert: (tbl: any) => {
        let rowsToInsert: Record<string, any>[] = [];
        let conflictIgnore = false;
        let returningSel: Record<string, any> | undefined;

        const runInsert = async (): Promise<any[]> => {
          const meta = getMeta(tbl);
          const touchedCols = new Set<string>();
          for (const raw of rowsToInsert) {
            for (const jsKey of Object.keys(raw)) {
              const sqlName = meta.jsToSql.get(jsKey) ?? jsKey;
              touchedCols.add(sqlName);
            }
          }
          dbRef.assertTableAndColumnCapabilities(meta.name, touchedCols);
          dbRef.consumeInjectedError(meta.name, "insert");

          const targetRows = writableTableRows(meta.name);
          const inserted: any[] = [];

          for (const raw of rowsToInsert) {
            const full = dbRef.applyDefaults(meta, raw);
            // Check order_refunds partial unique index: (payment_id, idempotency_key) WHERE idempotency_key IS NOT NULL
            if (meta.name === "order_refunds" && full.idempotencyKey != null) {
              const dup = targetRows.find(
                (r) => r.paymentId === full.paymentId && r.idempotencyKey === full.idempotencyKey
              );
              if (dup) {
                if (conflictIgnore) continue;
                throw new SimulatedPgError(
                  "23505",
                  'duplicate key value violates unique constraint "order_refunds_idempotency_idx"',
                  "order_refunds_idempotency_idx"
                );
              }
            }
            // Check inventory_transactions partial unique index: (restaurant_id, idempotency_key) WHERE idempotency_key IS NOT NULL
            if (meta.name === "inventory_transactions" && full.idempotencyKey != null) {
              const dup = targetRows.find(
                (r) => r.restaurantId === full.restaurantId && r.idempotencyKey === full.idempotencyKey
              );
              if (dup) {
                if (conflictIgnore) continue;
                throw new SimulatedPgError(
                  "23505",
                  'duplicate key value violates unique constraint "inventory_transactions_idempotency_idx"',
                  "inventory_transactions_idempotency_idx"
                );
              }
            }
            // Check general unique ID conflict
            if (full.id && targetRows.some((r) => r.id === full.id)) {
              if (conflictIgnore) continue;
              throw new SimulatedPgError("23505", `duplicate key value violates unique constraint "${meta.name}_pkey"`);
            }
            const stored = structuredClone(full);
            targetRows.push(stored);
            inserted.push(projectRow(returningSel, stored, [meta], new Map([[meta.name, stored]])));
          }
          return inserted;
        };

        const builder: any = {
          values: (vals: Record<string, any> | Record<string, any>[]) => {
            rowsToInsert = Array.isArray(vals) ? vals : [vals];
            return builder;
          },
          onConflictDoNothing: () => {
            conflictIgnore = true;
            return builder;
          },
          returning: (sel?: Record<string, any>) => {
            returningSel = sel;
            if (returningSel) {
              const meta = getMeta(tbl);
              dbRef.assertTableAndColumnCapabilities(meta.name, extractReferencedColumns(meta.name, returningSel));
            }
            return builder;
          },
          then: (resolve: any, reject: any) => runInsert().then(resolve, reject),
        };
        return builder;
      },

      update: (tbl: any) => {
        let patch: Record<string, any> = {};
        let whereExpr: any;
        let returningSel: Record<string, any> | undefined;

        const runUpdate = async (): Promise<any[]> => {
          const meta = getMeta(tbl);
          const touchedCols = extractReferencedColumns(meta.name, returningSel, whereExpr);
          const colSet = touchedCols === "all" ? new Set<string>() : new Set(touchedCols);
          for (const jsKey of Object.keys(patch)) {
            colSet.add(meta.jsToSql.get(jsKey) ?? jsKey);
          }
          dbRef.assertTableAndColumnCapabilities(meta.name, touchedCols === "all" && !returningSel ? colSet : (returningSel ? "all" : colSet));
          dbRef.consumeInjectedError(meta.name, "update");

          const targetRows = writableTableRows(meta.name);
          const compiled = whereExpr ? pgDialect.sqlToQuery(whereExpr) : null;
          const updated: any[] = [];

          for (const row of targetRows) {
            if (!compiled || evaluateWhere(compiled.sql, compiled.params, row, [meta])) {
              for (const [k, v] of Object.entries(patch)) {
                if (v !== undefined) row[k] = structuredClone(v);
              }
              updated.push(projectRow(returningSel, row, [meta], new Map([[meta.name, row]])));
            }
          }
          return updated;
        };

        const builder: any = {
          set: (values: Record<string, any>) => {
            patch = values;
            return builder;
          },
          where: (cond: any) => {
            whereExpr = cond;
            return builder;
          },
          returning: (sel?: Record<string, any>) => {
            returningSel = sel;
            return builder;
          },
          then: (resolve: any, reject: any) => runUpdate().then(resolve, reject),
        };
        return builder;
      },

      delete: (tbl: any) => {
        let whereExpr: any;
        let returningSel: Record<string, any> | undefined;

        const runDelete = async (): Promise<any[]> => {
          const meta = getMeta(tbl);
          dbRef.assertTableAndColumnCapabilities(meta.name, extractReferencedColumns(meta.name, returningSel, whereExpr));
          const targetRows = writableTableRows(meta.name);
          const compiled = whereExpr ? pgDialect.sqlToQuery(whereExpr) : null;
          const remaining: any[] = [];
          const removed: any[] = [];
          for (const row of targetRows) {
            if (!compiled || evaluateWhere(compiled.sql, compiled.params, row, [meta])) {
              removed.push(projectRow(returningSel, row, [meta], new Map([[meta.name, row]])));
            } else {
              remaining.push(row);
            }
          }
          if (txState) {
            txState.txStore.set(meta.name, remaining);
          } else {
            dbRef.rootStore.set(meta.name, remaining);
          }
          return removed;
        };

        const builder: any = {
          where: (cond: any) => {
            whereExpr = cond;
            return builder;
          },
          returning: (sel?: Record<string, any>) => {
            returningSel = sel;
            return builder;
          },
          then: (resolve: any, reject: any) => runDelete().then(resolve, reject),
        };
        return builder;
      },

      transaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
        // Nested transaction reuse (if invoked inside tx)
        if (txState) {
          return fn(executor);
        }
        const localTxState = {
          txId: dbRef.nextTxId++,
          txStore: new Map<string, any[]>(),
          heldRowMutexes: [] as AsyncMutex[],
          heldAdvisoryMutexes: [] as AsyncMutex[],
        };
        const txExecutor = dbRef.createExecutor(localTxState);
        try {
          const result = await fn(txExecutor);
          // Commit modified tables atomically
          for (const [tblName, rows] of localTxState.txStore.entries()) {
            dbRef.rootStore.set(tblName, rows);
          }
          return result;
        } finally {
          for (const m of localTxState.heldRowMutexes) m.release(localTxState.txId);
          for (const m of localTxState.heldAdvisoryMutexes) m.release(localTxState.txId);
        }
      },
    };

    return executor;
  }
}

export interface DispatchOptions {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  headers?: Record<string, string>;
  body?: any;
  rawBodyString?: string;
}

export interface DispatchResult {
  status: number;
  headers: Record<string, any>;
  body: any;
  text: string;
}

export async function createIsolatedTestApp(): Promise<{
  app: Express;
  httpServer: http.Server;
}> {
  const { registerRoutes } = await import("../../server/routes");
  const app = express();
  app.use(cookieParser());
  app.use(
    express.json({
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );
  app.use(express.urlencoded({ extended: false }));
  const httpServer = http.createServer(app);
  await registerRoutes(httpServer, app);
  return { app, httpServer };
}

export function dispatchExpressRequest(app: Express, opts: DispatchOptions): Promise<DispatchResult> {
  return new Promise((resolve, reject) => {
    const rawStr =
      opts.rawBodyString !== undefined
        ? opts.rawBodyString
        : opts.body !== undefined
        ? typeof opts.body === "string"
          ? opts.body
          : JSON.stringify(opts.body)
        : "";
    const bodyBuf = Buffer.from(rawStr, "utf8");

    const normalizedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.headers ?? {})) {
      normalizedHeaders[k.toLowerCase()] = v;
    }
    if (!normalizedHeaders["host"]) {
      normalizedHeaders["host"] = "localhost";
    }
    if (bodyBuf.length > 0 && !normalizedHeaders["content-type"]) {
      normalizedHeaders["content-type"] = "application/json";
    }
    if (bodyBuf.length > 0 && !normalizedHeaders["content-length"]) {
      normalizedHeaders["content-length"] = String(bodyBuf.length);
    }

    const reqEmitter = new Readable({
      read() {},
    }) as any;
    reqEmitter.url = opts.path;
    reqEmitter.originalUrl = opts.path;
    reqEmitter.method = opts.method;
    reqEmitter.headers = normalizedHeaders;
    reqEmitter.rawHeaders = [];
    const fakeSocket: any = new Duplex({
      read() {},
      write(_chunk, _enc, cb) {
        cb();
      },
    });
    fakeSocket.remoteAddress = "127.0.0.1";
    fakeSocket.encrypted = false;
    reqEmitter.socket = fakeSocket;
    reqEmitter.connection = reqEmitter.socket;
    reqEmitter.httpVersion = "1.1";
    reqEmitter.httpVersionMajor = 1;
    reqEmitter.httpVersionMinor = 1;
    if (bodyBuf.length > 0) {
      reqEmitter.push(bodyBuf);
    }
    reqEmitter.push(null);

    const chunks: Buffer[] = [];
    const resHeaders: Record<string, any> = {};
    let ended = false;

    const resEmitter = new EventEmitter() as any;
    resEmitter.statusCode = 200;
    resEmitter.headersSent = false;
    resEmitter.finished = false;
    resEmitter.writableEnded = false;
    resEmitter.locals = {};
    resEmitter.setHeader = (name: string, val: any) => {
      resHeaders[name.toLowerCase()] = val;
      return resEmitter;
    };
    resEmitter.getHeader = (name: string) => resHeaders[name.toLowerCase()];
    resEmitter.getHeaders = () => ({ ...resHeaders });
    resEmitter.hasHeader = (name: string) => name.toLowerCase() in resHeaders;
    resEmitter.removeHeader = (name: string) => {
      delete resHeaders[name.toLowerCase()];
    };
    resEmitter.writeHead = (code: number, headersArg?: Record<string, any>) => {
      resEmitter.statusCode = code;
      if (headersArg) {
        for (const [k, v] of Object.entries(headersArg)) {
          resHeaders[k.toLowerCase()] = v;
        }
      }
      return resEmitter;
    };
    resEmitter.write = (chunk: any) => {
      if (chunk !== undefined && chunk !== null) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      return true;
    };
    resEmitter.end = (chunk?: any) => {
      if (ended) return resEmitter;
      ended = true;
      resEmitter.headersSent = true;
      resEmitter.finished = true;
      resEmitter.writableEnded = true;
      if (chunk !== undefined && chunk !== null) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      const text = Buffer.concat(chunks).toString("utf8");
      let parsed: any = text;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = text;
      }
      resEmitter.emit("finish");
      resEmitter.emit("close");
      resolve({
        status: resEmitter.statusCode,
        headers: resHeaders,
        body: parsed,
        text,
      });
      return resEmitter;
    };

    try {
      (app as any).handle(reqEmitter, resEmitter, (err: any) => {
        if (err) {
          reject(err);
        } else if (!ended) {
          resEmitter.statusCode = 404;
          resEmitter.end(JSON.stringify({ error: "Not Found" }));
        }
      });
    } catch (err) {
      reject(err);
    }
  });
}
