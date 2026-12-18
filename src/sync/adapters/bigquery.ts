/**
 * BigQuery adapter — streams Firestore changes to BigQuery via the
 * **Storage Write API** in CDC (Change Data Capture) mode.
 *
 * Why CDC over the legacy MERGE approach:
 *
 * - **No DML concurrency limit.** MERGE/DELETE DML is bounded by ≈ 2
 *   concurrent statements per table; busy collections triggered
 *   `Could not serialize access … due to concurrent update` errors.
 *   The Storage Write API has no such bound, so multiple Cloud Function
 *   instances can flush in parallel without conflicts.
 * - **Cheaper at scale.** Storage Write is roughly ~50% cheaper than
 *   legacy streaming inserts, and free for the first 2 TiB / month.
 * - **Same idempotency model.** Each row carries `_CHANGE_SEQUENCE_NUMBER`
 *   built from the existing `__sync_version` column, so out-of-order
 *   PubSub deliveries are merged correctly by BigQuery.
 *
 * Requirements:
 *
 * - Destination tables **must** declare a `PRIMARY KEY (...) NOT ENFORCED`
 *   constraint and be clustered on that key. {@link BigQueryAdapter.createTable}
 *   handles both for tables managed by this library.
 * - Tables should be created with `OPTIONS(max_staleness = INTERVAL …)`
 *   so the CDC merge runs in the background instead of on every read
 *   — see {@link BigQueryAdapterOptions.maxStaleness}.
 * - Service account needs `bigquery.tables.updateData` (e.g. via the
 *   `roles/bigquery.dataEditor` role).
 *
 * @example
 * ```ts
 * import { BigQuery } from "@google-cloud/bigquery";
 * import { BigQueryAdapter } from "@lpdjs/firestore-repo-service/sync/bigquery";
 *
 * const adapter = new BigQueryAdapter({
 *   projectId: "my-project",
 *   datasetId: "firestore_sync",
 *   bigquery: new BigQuery({ projectId: "my-project" }),
 *   maxStaleness: "INTERVAL 15 MINUTE",
 * });
 * ```
 */

import type { BigQuery } from "@google-cloud/bigquery";
import type { z } from "zod";
import { SYNC_VERSION_COLUMN } from "../constants";
import { lazyProxy } from "../lazy";
import { zodSchemaToColumns } from "../schema-mapper";
import { serializeValue, unflattenDocument } from "../serializer";
import type {
  LogicalType,
  OrFactory,
  RepoSyncConfig,
  SqlAdapter,
  SqlColumn,
  SqlDialect,
  SqlTableDef,
  SyncHealthResult,
} from "../types";
import {
  isBigQueryTypeCompatible,
  normalizeBigQueryType,
} from "./bigquery-types";

// ---------------------------------------------------------------------------
// Dialect
// ---------------------------------------------------------------------------

/** BigQuery SQL dialect mapping. */
class BigQueryDialect implements SqlDialect {
  readonly name = "bigquery";

  mapType(logical: LogicalType): string {
    switch (logical) {
      case "string":
        return "STRING";
      case "number":
        return "FLOAT64";
      case "bigint":
        return "INT64";
      case "boolean":
        return "BOOL";
      case "timestamp":
        return "TIMESTAMP";
      case "json":
        return "JSON";
      case "text":
        return "STRING";
    }
  }

  quoteIdentifier(id: string): string {
    // BigQuery escapes identifiers with backticks; a literal backtick inside
    // an identifier must be doubled. Without this, an identifier containing a
    // backtick (e.g. a column name propagated from a Firestore document key)
    // would break out of the quoting and enable DDL injection.
    return "`" + id.replace(/`/g, "``") + "`";
  }
}

/** Shared BigQuery dialect singleton. */
export const bigqueryDialect: SqlDialect = new BigQueryDialect();

// ---------------------------------------------------------------------------
// Storage Write API loader (kept loose so `@google-cloud/bigquery-storage`
// stays an OPTIONAL peer dep)
// ---------------------------------------------------------------------------

type StorageNs = {
  managedwriter: {
    WriterClient: new (opts?: any) => any;
    JSONWriter: new (params: { connection: any; protoDescriptor: any }) => any;
    DefaultStream: any;
  };
  adapt: {
    convertBigQuerySchemaToStorageTableSchema(schema: any): any;
    convertStorageSchemaToProto2Descriptor(
      schema: any,
      scope: string,
      ...opts: any[]
    ): any;
    withChangeType(): any;
    withChangeSequenceNumber(): any;
  };
};

let storageNsCache: StorageNs | null = null;
async function loadStorageNs(): Promise<StorageNs> {
  if (storageNsCache) return storageNsCache;
  // Lazy dynamic import so the library does not pull `@google-cloud/bigquery-storage`
  // unless this adapter actually writes rows — works in Node ESM, Node CJS, and Bun.
  try {
    const mod: any = await import("@google-cloud/bigquery-storage");
    const resolved = mod?.managedwriter ? mod : (mod?.default ?? mod);
    storageNsCache = resolved as StorageNs;
    return storageNsCache;
  } catch (err: any) {
    throw new Error(
      `Failed to load "@google-cloud/bigquery-storage". Please install it alongside "@google-cloud/bigquery":\n` +
        `  npm install @google-cloud/bigquery @google-cloud/bigquery-storage\n` +
        `Original error: ${err?.message ?? String(err)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Format `__sync_version` (Firestore commit timestamp in microseconds since
 * epoch) as the 16-character hex string required by `_CHANGE_SEQUENCE_NUMBER`.
 *
 * BigQuery compares sequence numbers lexicographically, so a fixed-width hex
 * representation is mandatory for correct ordering.
 */
function formatChangeSequenceNumber(version: unknown): string {
  let n: bigint;
  if (typeof version === "bigint") n = version;
  else if (typeof version === "number") n = BigInt(version);
  else if (typeof version === "string") n = BigInt(version);
  else n = 0n;
  if (n < 0n) n = 0n;
  return n.toString(16).padStart(16, "0");
}

/**
 * Returns true when the Storage Write append failed with a transient gRPC
 * status (UNAVAILABLE, DEADLINE_EXCEEDED, INTERNAL, ABORTED). Caller can
 * safely retry these.
 */
function isRetryableStorageError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: number };
  // gRPC codes: 4=DEADLINE_EXCEEDED, 10=ABORTED, 13=INTERNAL, 14=UNAVAILABLE
  return e.code === 4 || e.code === 10 || e.code === 13 || e.code === 14;
}

async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries = 6,
  baseMs = 200,
): Promise<T> {
  let attempt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      return await fn();
    } catch (err) {
      attempt++;
      if (!isRetryableStorageError(err) || attempt > maxRetries) throw err;
      const cap = baseMs * Math.pow(2, attempt);
      const delay = Math.random() * cap;
      await new Promise((res) => setTimeout(res, delay));
    }
  }
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

/**
 * Minimal structural shape of `@google-cloud/bigquery`'s `BigQuery` client
 * actually used by the adapter (`.dataset(...)` and `.query(...)`).
 *
 * Why structural and not just `BigQuery`: TypeScript treats classes with
 * private fields nominally. When a consumer's `node_modules` ends up with
 * a *second* copy of `@google-cloud/bigquery` (very common in workspace
 * setups, peer-dep dedup misses, monorepo nesting), the `BigQuery` they
 * import is *technically* a different type than the one this library's
 * `BigQuery` references — even though they are runtime-identical — and
 * assignment fails with `Types have separate declarations of a private
 * property '_universeDomain'`.
 *
 * Accepting a structural superset sidesteps the duplicate-install issue
 * without giving up type safety on the methods we actually call.
 */
export interface BigQueryLike {
  dataset(datasetId: string): {
    table(tableName: string): any;
    [key: string]: any;
  };
  query(options: { query: string; params?: unknown[] } | string): Promise<any>;
}

export interface BigQueryTransformContext {
  /** Target BigQuery table name. */
  tableName: string;
  /** Primary key column name for the table (empty string if unknown on raw insertRows). */
  primaryKey: string;
}

export interface BigQueryAdapterOptions {
  /** GCP project id that owns the dataset. */
  projectId: string;
  /** BigQuery dataset id. */
  datasetId: string;
  /**
   * BigQuery client used for DDL operations (createTable, addColumns,
   * getMetadata, executeRaw). Storage Write only handles inserts.
   *
   * Typed as the structural {@link BigQueryLike} (a superset satisfied by
   * `BigQuery` from `@google-cloud/bigquery`) to avoid TypeScript nominal
   * mismatches when the consumer's project ends up with two copies of
   * Pass `new BigQuery({...})` (or a lazy factory `() => new BigQuery({...})`)
   * from your own install — it satisfies this shape structurally.
   */
  bigquery: OrFactory<BigQueryLike | BigQuery>;
  /**
   * Optional pre-built Storage Write `WriterClient`. When omitted a new
   * one is created lazily on first use.
   */
  writerClient?: any;
  /**
   * Value passed to `OPTIONS(max_staleness = ...)` on `createTable`.
   *
   * **Why this matters**: in BigQuery CDC mode, Storage Write API rows
   * land in a delta buffer. They become visible to queries only after a
   * MERGE applies them to the base table. Two paths exist:
   *
   * - **Background MERGE** — runs periodically in the background, paid
   *   for as part of CDC pricing, and never blocks your readers.
   * - **Read-time MERGE** — every `SELECT` query merges the delta on the
   *   fly before returning. Always-fresh reads but every query pays for
   *   the merge work.
   *
   * `max_staleness` is the tolerated lag between a write and what reads
   * see. Setting it tells BigQuery: "background MERGE is fine if reads
   * are at most this stale". When the threshold is exceeded, the next
   * read triggers a one-shot merge.
   *
   * **The default `INTERVAL 0` means "always read-time merge"** — every
   * query forces a full merge of pending CDC writes. That makes reads
   * dramatically slower and more expensive on busy tables, so this
   * library defaults to a 15 minute window in production.
   *
   * Recommended:
   * - `INTERVAL 15 MINUTE` in production (good cost/freshness trade-off).
   * - `INTERVAL 1 MINUTE` in dev for quick visibility.
   * - Set to `null` to omit the option entirely (only do this when you
   *   know what you are doing — you'll likely hit slow & expensive reads).
   *
   * @default "INTERVAL 15 MINUTE"
   */
  maxStaleness?: string | null;
  /**
   * Optional per-adapter row transformation hook invoked right before
   * BigQuery Storage Write normalization (`normalizeRow`) on `insertRows` and
   * `upsertRows`.
   *
   * Lets you reshape, enrich, or coerce fields specifically for BigQuery
   * without affecting Pub/Sub payloads or sibling adapters (e.g. Meilisearch).
   * Returned values can use native JS types (`Date`, Firestore `Timestamp`,
   * plain objects/arrays for `JSON` columns, `bigint`, etc.).
   */
  transformDoc?: (
    row: Record<string, unknown>,
    context: BigQueryTransformContext,
  ) => Record<string, unknown>;
}

export class SchemaTypeMismatchError extends Error {
  constructor(
    readonly tableName: string,
    readonly column: string,
    readonly existingType: string,
    readonly desiredType: string,
  ) {
    super(
      `Schema drift detected on \`${tableName}\`: column \`${column}\` has ` +
        `type ${existingType} in BigQuery but the current Zod schema maps ` +
        `it to ${desiredType}. BigQuery cannot safely convert between these ` +
        `types — to resolve, either (a) keep the BigQuery type and add a ` +
        `transform in your repo to coerce values, (b) rename the field in ` +
        `your Zod schema (creates a new column), or (c) drop & recreate ` +
        `the table.`,
    );
    this.name = "SchemaTypeMismatchError";
  }
}

/**
 * BigQuery implementation of {@link SqlAdapter} using the Storage Write API
 * in CDC mode. See module-level docstring for the rationale.
 */
export class BigQueryAdapter implements SqlAdapter {
  readonly name = "bigquery";
  private readonly bigquery: BigQueryLike;
  private readonly projectId: string;
  private readonly datasetId: string;
  private readonly maxStaleness: string | null;
  private readonly transformDoc?: (
    row: Record<string, unknown>,
    context: BigQueryTransformContext,
  ) => Record<string, unknown>;
  private writerClient: any;
  /** Cache of `{ writer, primaryKey, timestampColumns, jsonColumns, knownColumns, columnTypes, repeatedColumns }` per table name. */
  private readonly writers = new Map<
    string,
    {
      writer: any;
      primaryKey: string;
      timestampColumns?: Set<string>;
      jsonColumns?: Set<string>;
      knownColumns?: Set<string>;
      columnTypes?: Map<string, string>;
      repeatedColumns?: Set<string>;
      requiredColumns?: Set<string>;
    }
  >();

  constructor(options: BigQueryAdapterOptions) {
    this.bigquery = lazyProxy(options.bigquery);
    this.projectId = options.projectId;
    this.datasetId = options.datasetId;
    this.maxStaleness =
      options.maxStaleness === undefined
        ? "INTERVAL 15 MINUTE"
        : options.maxStaleness;
    this.transformDoc = options.transformDoc;
    this.writerClient = options.writerClient;
  }

  get dialect(): SqlDialect {
    return bigqueryDialect;
  }

  // -------- SyncAdapter implementation ------------------------------------

  async targetExists(targetName: string): Promise<boolean> {
    return this.tableExists(targetName);
  }

  async upsert(
    targetName: string,
    items: Record<string, unknown>[],
    primaryKey: string,
  ): Promise<void> {
    return this.upsertRows(targetName, items, primaryKey);
  }

  async delete(
    targetName: string,
    primaryKey: string,
    ids: string[],
  ): Promise<void> {
    return this.deleteRows(targetName, primaryKey, ids);
  }

  async ensureTarget(options: {
    targetName: string;
    primaryKey: string;
    schema?: z.ZodObject<any>;
    exclude?: string[];
    columnMap?: Record<string, string>;
  }): Promise<void> {
    if (!options.schema) return;
    const { targetName, primaryKey, schema, exclude, columnMap } = options;
    const columns = zodSchemaToColumns(schema, this.dialect, {
      primaryKey,
      exclude,
      columnMap,
    });
    const exists = await this.tableExists(targetName);
    if (!exists) {
      await this.createTable({ tableName: targetName, columns });
    } else {
      const existing = await this.getTableColumnsMetadata(targetName);
      const missing: typeof columns = [];
      const dropNotNullCols: string[] = [];
      for (const col of columns) {
        const existingMeta = existing.get(col.name);
        if (existingMeta === undefined) {
          missing.push(col);
          continue;
        }
        if (!isBigQueryTypeCompatible(existingMeta.type, col.sqlType)) {
          throw new SchemaTypeMismatchError(
            targetName,
            col.name,
            existingMeta.type,
            col.sqlType,
          );
        }
        if (existingMeta.required && !col.isPrimaryKey) {
          dropNotNullCols.push(col.name);
        }
      }
      if (missing.length > 0) {
        await this.addColumns(targetName, missing);
      }
      if (dropNotNullCols.length > 0) {
        const qi = (id: string) => this.dialect.quoteIdentifier(id);
        for (const colName of dropNotNullCols) {
          await this.bigquery.query({
            query: `ALTER TABLE ${this.fqn(targetName)} ALTER COLUMN ${qi(colName)} DROP NOT NULL;`,
          });
        }
      }
      if (missing.length > 0 || dropNotNullCols.length > 0) {
        await this.onSchemaChange?.(targetName);
      }
    }
  }

  async healthCheck(options: {
    targetName: string;
    primaryKey: string;
    schema?: z.ZodObject<any>;
    repoConfig?: RepoSyncConfig<string>;
  }): Promise<SyncHealthResult> {
    const { targetName, primaryKey, schema, repoConfig } = options;
    if (!schema) {
      return {
        healthy: false,
        targetName,
        targetExists: false,
        error: "No Zod schema attached to repository",
      };
    }
    try {
      const exists = await this.tableExists(targetName);
      if (!exists) {
        return {
          healthy: false,
          targetName,
          targetExists: false,
          error: `Table \`${targetName}\` does not exist`,
        };
      }
      const actualCols = await this.getTableColumns(targetName);
      const expectedCols = zodSchemaToColumns(schema, this.dialect, {
        primaryKey,
        exclude: repoConfig?.exclude,
        columnMap: repoConfig?.columnMap as Record<string, string> | undefined,
      });
      const actualSet = new Set(actualCols);
      const expectedSet = new Set(expectedCols.map((c) => c.name));
      const missing = expectedCols.filter((c) => !actualSet.has(c.name));
      const extra = actualCols.filter((c) => !expectedSet.has(c));
      const matched = expectedCols.filter((c) => actualSet.has(c.name));
      const healthy = missing.length === 0;

      return {
        healthy,
        targetName,
        targetExists: true,
        error: healthy
          ? null
          : `Missing columns: ${missing.map((c) => c.name).join(", ")}`,
        details: {
          expected: expectedCols.map((c) => ({
            name: c.name,
            type: c.sqlType,
            nullable: c.nullable,
            isPrimaryKey: c.isPrimaryKey,
          })),
          actual: actualCols,
          matched: matched.map((c) => c.name),
          missing: missing.map((c) => ({ name: c.name, type: c.sqlType })),
          extra,
        },
      };
    } catch (e: any) {
      return {
        healthy: false,
        targetName,
        targetExists: false,
        error: e?.message ?? String(e),
      };
    }
  }

  // -------- DDL (delegated to @google-cloud/bigquery) ----------------------

  async tableExists(tableName: string): Promise<boolean> {
    const [exists] = await this.dataset.table(tableName).exists();
    return exists;
  }

  async getTableColumns(tableName: string): Promise<string[]> {
    const [metadata] = await this.dataset.table(tableName).getMetadata();
    const fields: Array<{ name: string }> = metadata.schema?.fields ?? [];
    return fields.map((f) => f.name);
  }

  private async getTableColumnsMetadata(
    tableName: string,
  ): Promise<Map<string, { type: string; required: boolean }>> {
    const [metadata] = await this.dataset.table(tableName).getMetadata();
    const fields: Array<{ name: string; type: string; mode?: string }> =
      metadata.schema?.fields ?? [];
    const result = new Map<string, { type: string; required: boolean }>();
    for (const f of fields) {
      result.set(f.name, {
        type: normalizeBigQueryType(f.type),
        required: String(f.mode ?? "").toUpperCase() === "REQUIRED",
      });
    }
    return result;
  }

  async getTableColumnsWithTypes(
    tableName: string,
  ): Promise<Map<string, string>> {
    const meta = await this.getTableColumnsMetadata(tableName);
    const result = new Map<string, string>();
    for (const [name, info] of meta) {
      result.set(name, info.type);
    }
    return result;
  }

  async createTable(table: SqlTableDef): Promise<void> {
    const qi = (id: string) => this.dialect.quoteIdentifier(id);
    const pk = table.columns.find((c) => c.isPrimaryKey)?.name;
    if (!pk) {
      throw new Error(
        `BigQueryAdapter requires a primary key on table \`${table.tableName}\` ` +
          `(Storage Write CDC mode needs PRIMARY KEY NOT ENFORCED).`,
      );
    }
    const cols = table.columns
      .map((c) => {
        const notNull = c.name === pk ? " NOT NULL" : "";
        return `  ${qi(c.name)} ${c.sqlType}${notNull}`;
      })
      .join(",\n");

    const opts: string[] = [];
    if (this.maxStaleness !== null) {
      opts.push(`max_staleness = ${this.maxStaleness}`);
    }
    const optionsClause =
      opts.length > 0 ? `\nOPTIONS(${opts.join(", ")})` : "";

    const ddl =
      `CREATE TABLE IF NOT EXISTS ${this.fqn(table.tableName)} (\n${cols},\n` +
      `  PRIMARY KEY (${qi(pk)}) NOT ENFORCED\n)` +
      `\nCLUSTER BY ${qi(pk)}` +
      `${optionsClause};`;

    await this.bigquery.query({ query: ddl });
  }

  async addColumns(tableName: string, columns: SqlColumn[]): Promise<void> {
    const qi = (id: string) => this.dialect.quoteIdentifier(id);
    for (const c of columns) {
      const stmt = `ALTER TABLE ${this.fqn(tableName)} ADD COLUMN ${qi(c.name)} ${c.sqlType};`;
      await this.bigquery.query({ query: stmt });
    }
  }

  async executeRaw(sql: string): Promise<void> {
    await this.bigquery.query({ query: sql });
  }

  /**
   * Invalidate the cached writer for a table. Called by the worker after
   * `addColumns` so the next append rebuilds the proto descriptor against
   * the new schema.
   */
  onSchemaChange(tableName: string): void {
    const cached = this.writers.get(tableName);
    if (cached) {
      try {
        cached.writer.close();
      } catch {
        // ignore — connection may already be torn down
      }
      this.writers.delete(tableName);
    }
  }

  // -------- Inserts (Storage Write API) -----------------------------------

  async insertRows(
    tableName: string,
    rows: Record<string, unknown>[],
  ): Promise<void> {
    if (rows.length === 0) return;
    // Plain inserts have no PK matching, but in CDC mode every row needs a
    // _CHANGE_TYPE. We treat them as UPSERT.
    const writer = await this.getOrCreateWriter(tableName);
    const meta = this.writers.get(tableName);
    const resolvedPk = meta?.primaryKey ?? "";
    const cdc = rows.map((row) => {
      const syncVersion = row[SYNC_VERSION_COLUMN];
      let targetRow = row;
      if (typeof this.transformDoc === "function") {
        targetRow = this.transformDoc(row, {
          tableName,
          primaryKey: resolvedPk,
        });
        if (
          syncVersion !== undefined &&
          !(SYNC_VERSION_COLUMN in targetRow)
        ) {
          targetRow = { ...targetRow, [SYNC_VERSION_COLUMN]: syncVersion };
        }
      }
      return {
        ...this.normalizeRow(
          targetRow,
          meta?.timestampColumns,
          meta?.jsonColumns,
          meta?.knownColumns,
          meta?.columnTypes,
          meta?.repeatedColumns,
          resolvedPk,
        ),
        _CHANGE_TYPE: "UPSERT",
        _CHANGE_SEQUENCE_NUMBER: formatChangeSequenceNumber(
          targetRow[SYNC_VERSION_COLUMN] ?? syncVersion,
        ),
      };
    });
    await this.appendWithRetry(tableName, writer, cdc, resolvedPk);
  }

  async upsertRows(
    tableName: string,
    rows: Record<string, unknown>[],
    primaryKey: string,
  ): Promise<void> {
    if (rows.length === 0) return;
    const writer = await this.getOrCreateWriter(tableName, primaryKey);
    const meta = this.writers.get(tableName);
    const cdc = rows.map((row) => {
      const syncVersion = row[SYNC_VERSION_COLUMN];
      let targetRow = row;
      if (typeof this.transformDoc === "function") {
        targetRow = this.transformDoc(row, { tableName, primaryKey });
        if (
          syncVersion !== undefined &&
          !(SYNC_VERSION_COLUMN in targetRow)
        ) {
          targetRow = { ...targetRow, [SYNC_VERSION_COLUMN]: syncVersion };
        }
      }
      return {
        ...this.normalizeRow(
          targetRow,
          meta?.timestampColumns,
          meta?.jsonColumns,
          meta?.knownColumns,
          meta?.columnTypes,
          meta?.repeatedColumns,
          primaryKey,
        ),
        _CHANGE_TYPE: "UPSERT",
        _CHANGE_SEQUENCE_NUMBER: formatChangeSequenceNumber(
          targetRow[SYNC_VERSION_COLUMN] ?? syncVersion,
        ),
      };
    });
    await this.appendWithRetry(tableName, writer, cdc, primaryKey);
  }

  async deleteRows(
    tableName: string,
    primaryKey: string,
    ids: string[],
  ): Promise<void> {
    if (ids.length === 0) return;
    const writer = await this.getOrCreateWriter(tableName, primaryKey);
    // Storage Write CDC requires a value for every NOT-NULL column (the PK)
    // and a `_CHANGE_TYPE`. Other columns may be omitted; missing values are
    // interpreted as NULL. We pass the maximum sequence number so the DELETE
    // wins over any concurrent UPSERT for the same key — tombstones from the
    // queue carry no `__sync_version` of their own.
    const cdc = ids.map((id) => ({
      [primaryKey]: id,
      _CHANGE_TYPE: "DELETE",
      _CHANGE_SEQUENCE_NUMBER: "ffffffffffffffff",
    }));
    await this.appendWithRetry(tableName, writer, cdc, primaryKey);
  }

  // -------- Internal helpers ----------------------------------------------

  private get dataset() {
    return this.bigquery.dataset(this.datasetId);
  }

  private fqn(tableName: string): string {
    // Escape backticks in both identifier parts to prevent DDL/DML injection
    // (BigQuery doubles backticks to embed a literal one).
    const esc = (s: string) => s.replace(/`/g, "``");
    return `\`${esc(this.datasetId)}.${esc(tableName)}\``;
  }

  /** ISO 8601 timestamp pattern (e.g. 2026-03-29T20:59:27.394Z) */
  private static readonly ISO_TIMESTAMP_RE =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

  /** Numeric epoch-milliseconds string pattern */
  private static readonly NUMERIC_STRING_RE = /^-?\d+(?:\.\d+)?$/;

  /** BigQuery valid TIMESTAMP bounds: 0001-01-01T00:00:00Z .. 9999-12-31T23:59:59.999999Z */
  private static readonly MIN_BQ_TIMESTAMP_MICROS = -62_135_596_800_000_000n;
  private static readonly MAX_BQ_TIMESTAMP_MICROS = 253_402_300_799_999_999n;

  private static formatBoundedMicros(micros: bigint): string | null {
    if (
      micros < BigQueryAdapter.MIN_BQ_TIMESTAMP_MICROS ||
      micros > BigQueryAdapter.MAX_BQ_TIMESTAMP_MICROS
    ) {
      return null;
    }
    return micros.toString();
  }

  /**
   * Convert a Date into the epoch-microseconds string required by the Storage
   * Write API for TIMESTAMP columns (`null` if out of BigQuery's 0001..9999 range).
   *
   * The JSONWriter encodes through protobuf and a TIMESTAMP field is an
   * `int64`. Passing an ISO string would make `Long.fromString` throw
   * `interior hyphen` on the `-` characters.
   */
  private static toEpochMicros(d: Date): string | null {
    const ms = d.getTime();
    if (!Number.isFinite(ms)) return null;
    return BigQueryAdapter.formatBoundedMicros(BigInt(Math.trunc(ms)) * 1000n);
  }

  /**
   * Coerce any Firestore/JS timestamp representation accepted by
   * `ZodFirestoreTimestamp` (Date, Firestore Timestamp, `{ _seconds, _nanoseconds }`,
   * `{ seconds, nanoseconds }`, ISO string, epoch-ms number, numeric epoch-ms string)
   * into an epoch-microseconds string for Storage Write `TIMESTAMP` columns.
   *
   * Returns `null` when the value cannot be interpreted as a valid timestamp.
   */
  private static coerceTimestampValue(
    value: unknown,
    isKnownTimestampColumn: boolean,
  ): string | null {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime())
        ? null
        : BigQueryAdapter.toEpochMicros(value);
    }

    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const obj = value as Record<string, unknown>;
      // Exact microsecond extraction from { seconds, nanoseconds } or { _seconds, _nanoseconds }
      const sec =
        typeof obj["seconds"] === "number"
          ? obj["seconds"]
          : typeof obj["_seconds"] === "number"
            ? obj["_seconds"]
            : null;
      const nsec =
        typeof obj["nanoseconds"] === "number"
          ? obj["nanoseconds"]
          : typeof obj["_nanoseconds"] === "number"
            ? obj["_nanoseconds"]
            : null;
      if (
        sec !== null &&
        nsec !== null &&
        Number.isFinite(sec) &&
        Number.isFinite(nsec)
      ) {
        const micros =
          BigInt(Math.trunc(sec)) * 1_000_000n +
          BigInt(Math.floor(nsec / 1_000));
        return BigQueryAdapter.formatBoundedMicros(micros);
      }

      if (typeof obj["toDate"] === "function") {
        const d = (obj as { toDate(): Date }).toDate();
        if (d instanceof Date && !Number.isNaN(d.getTime())) {
          return BigQueryAdapter.toEpochMicros(d);
        }
      }
      return null;
    }

    if (typeof value === "number" && isKnownTimestampColumn) {
      if (!Number.isFinite(value)) return null;
      return BigQueryAdapter.formatBoundedMicros(
        BigInt(Math.trunc(value)) * 1000n,
      );
    }

    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed) return null;
      if (
        isKnownTimestampColumn &&
        BigQueryAdapter.NUMERIC_STRING_RE.test(trimmed)
      ) {
        const num = Number(trimmed);
        if (Number.isFinite(num)) {
          return BigQueryAdapter.formatBoundedMicros(
            BigInt(Math.trunc(num)) * 1000n,
          );
        }
      }
      const d = new Date(trimmed);
      if (!Number.isNaN(d.getTime())) {
        return BigQueryAdapter.toEpochMicros(d);
      }
    }

    return null;
  }

  /**
   * Convert a valid timestamp/date representation to integer days since
   * 1970-01-01 UTC for BigQuery `DATE` columns (`TYPE_INT32` in Storage Write),
   * or `null` when invalid.
   */
  private static coerceDateDays(value: unknown): number | null {
    const microsStr = BigQueryAdapter.coerceTimestampValue(value, false);
    if (microsStr === null) return null;
    const micros = BigInt(microsStr);
    const dayMicros = 86_400_000_000n;
    const days =
      micros >= 0n
        ? micros / dayMicros
        : (micros - dayMicros + 1n) / dayMicros;
    return Number(days);
  }

  /**
   * Convert a valid timestamp/date representation to `"YYYY-MM-DD HH:MM:SS.mmm"`
   * for BigQuery `DATETIME` columns (`TYPE_STRING` in Storage Write),
   * or `null` when invalid.
   */
  private static coerceDatetimeString(value: unknown): string | null {
    const microsStr = BigQueryAdapter.coerceTimestampValue(value, false);
    if (microsStr === null) return null;
    const ms = Number(BigInt(microsStr) / 1000n);
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return null;
    return d.toISOString().replace("T", " ").replace("Z", "");
  }

  /**
   * Validate/normalize a single non-null field value against a known BigQuery
   * column type. Incompatible runtime types on legacy documents fall back to
   * `null` rather than guessing lossy coercions or crashing protobuf encoding
   * for the entire batch.
   */
  private static normalizeTypedColumnValue(
    value: unknown,
    colType: string,
    isRepeated: boolean,
  ): unknown {
    if (value === null || value === undefined) return null;

    if (isRepeated) {
      if (!Array.isArray(value)) return null;
      return value
        .map((item) =>
          BigQueryAdapter.normalizeTypedColumnValue(item, colType, false),
        )
        .filter((item) => item !== null);
    }

    switch (colType) {
      case "JSON":
        return BigQueryAdapter.normalizeJsonColumnValue(value);

      case "TIMESTAMP":
        return BigQueryAdapter.coerceTimestampValue(value, true);

      case "DATE":
        return BigQueryAdapter.coerceDateDays(value);

      case "DATETIME":
        return BigQueryAdapter.coerceDatetimeString(value);

      case "STRING":
      case "GEOGRAPHY":
      case "TIME":
        return typeof value === "string" ? value : null;

      case "FLOAT64":
        return typeof value === "number" && Number.isFinite(value)
          ? value
          : null;

      case "INT64": {
        if (typeof value === "number") {
          return Number.isFinite(value) && Number.isInteger(value)
            ? value
            : null;
        }
        if (typeof value === "bigint") {
          return value >= -9223372036854775808n &&
            value <= 9223372036854775807n
            ? value.toString()
            : null;
        }
        return null;
      }

      case "NUMERIC":
      case "BIGNUMERIC": {
        if (typeof value === "number") {
          return Number.isFinite(value) ? value.toString() : null;
        }
        if (typeof value === "bigint") {
          return value.toString();
        }
        return null;
      }

      case "BOOL":
        return typeof value === "boolean" ? value : null;

      case "BYTES": {
        if (Buffer.isBuffer(value)) return value;
        if (value instanceof Uint8Array) return Buffer.from(value);
        if (typeof value === "string") return value;
        return null;
      }

      default:
        return value;
    }
  }

  /**
   * Encode any runtime value into a valid RFC 8259 JSON text string for a
   * BigQuery `JSON` column in Storage Write API.
   */
  private static normalizeJsonColumnValue(value: unknown): string | null {
    if (value === null || value === undefined) return null;

    if (typeof value === "string") {
      const trimmed = value.trim();
      if (
        (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]"))
      ) {
        try {
          JSON.parse(trimmed);
          return value;
        } catch {
          // Not pre-serialized JSON — fall through and encode as JSON string literal
        }
      }
      return JSON.stringify(value);
    }

    if (typeof value === "boolean") {
      return value ? "true" : "false";
    }

    if (typeof value === "number") {
      return Number.isFinite(value) ? JSON.stringify(value) : null;
    }

    if (typeof value === "bigint") {
      return value.toString();
    }

    // Object / Array / Date / Timestamp / GeoPoint → normalize nested leaves then stringify
    const normalized = serializeValue(value, { stringifyArrays: false });
    return normalized === null ? null : JSON.stringify(normalized);
  }

  /** Convert JS values into shapes accepted by JSONWriter. */
  private normalizeRow(
    row: Record<string, unknown>,
    timestampColumns?: Set<string>,
    jsonColumns?: Set<string>,
    knownColumns?: Set<string>,
    columnTypes?: Map<string, string>,
    repeatedColumns?: Set<string>,
    primaryKey?: string,
  ): Record<string, unknown> {
    let sourceRow = row;

    // Safety net: if a JSON column was previously flattened without a schema
    // into `col__subkey` entries, reassemble those subkeys under `col`.
    if (jsonColumns && jsonColumns.size > 0) {
      let needsReassembly = false;
      for (const k of Object.keys(row)) {
        const sepIdx = k.indexOf("__");
        if (sepIdx > 0) {
          const rootCol = k.slice(0, sepIdx);
          if (jsonColumns.has(rootCol) && row[rootCol] === undefined) {
            needsReassembly = true;
            break;
          }
        }
      }

      if (needsReassembly) {
        const subset: Record<string, unknown> = {};
        const passthrough: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(row)) {
          const sepIdx = k.indexOf("__");
          const rootCol = sepIdx > 0 ? k.slice(0, sepIdx) : "";
          if (rootCol && jsonColumns.has(rootCol) && row[rootCol] === undefined) {
            subset[k] = v;
          } else {
            passthrough[k] = v;
          }
        }
        const reassembled = unflattenDocument(subset);
        sourceRow = { ...passthrough, ...reassembled };
      }
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(sourceRow)) {
      if (v === undefined) continue;
      // Drop legacy / out-of-schema fields not present in the BigQuery table so
      // stale V1 Firestore keys never pollute or break Storage Write batches.
      if (knownColumns && !knownColumns.has(k)) continue;
      if (v === null) {
        out[k] = null;
        continue;
      }

      // Never null out a non-null primary key value
      if (primaryKey && k === primaryKey) {
        out[k] = typeof v === "string" ? v : String(v);
        continue;
      }

      const colType = columnTypes?.get(k);
      if (colType !== undefined) {
        const isRepeated = Boolean(repeatedColumns?.has(k));
        out[k] = BigQueryAdapter.normalizeTypedColumnValue(
          v,
          colType,
          isRepeated,
        );
        continue;
      }

      const isTimestampCol = Boolean(timestampColumns?.has(k));
      const isJsonCol = Boolean(jsonColumns?.has(k));

      if (isJsonCol) {
        out[k] = BigQueryAdapter.normalizeJsonColumnValue(v);
        continue;
      }

      if (isTimestampCol) {
        out[k] = BigQueryAdapter.coerceTimestampValue(v, true);
        continue;
      }

      if (v instanceof Date) {
        // TIMESTAMP column (when metadata wasn't preloaded) → int64 epoch micros
        out[k] = BigQueryAdapter.toEpochMicros(v);
      } else if (
        typeof v === "string" &&
        this.shouldCoerceTimestamp(k, v, timestampColumns)
      ) {
        // Fallback ISO heuristic only when column metadata is unavailable
        const micros = BigQueryAdapter.coerceTimestampValue(v, false);
        out[k] = micros ?? v;
      } else if (typeof v === "object") {
        // Timestamp / GeoPoint / nested objects & arrays
        const normalized = serializeValue(v, { stringifyArrays: false });
        out[k] =
          typeof normalized === "string"
            ? normalized
            : JSON.stringify(normalized);
      } else if (typeof v === "bigint") {
        out[k] = v.toString();
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  /**
   * Decide whether a string value should be coerced to an epoch-micros
   * timestamp.
   *
   * When the destination table's column types are known (writer already
   * built from table metadata), coerce **only** when the column is actually
   * TIMESTAMP/DATETIME/DATE. This prevents a business string that merely
   * looks like an ISO date (a log line, a slug, a formatted id) from being
   * silently rewritten — and avoids type-mismatch write errors on STRING
   * columns (issue #15).
   *
   * When column types are unavailable (e.g. a writer injected directly, or
   * metadata not yet fetched), fall back to the ISO-shape heuristic so
   * behaviour is unchanged.
   */
  private shouldCoerceTimestamp(
    column: string,
    value: string,
    timestampColumns?: Set<string>,
  ): boolean {
    if (timestampColumns) return timestampColumns.has(column);
    return BigQueryAdapter.ISO_TIMESTAMP_RE.test(value);
  }

  private async appendWithRetry(
    tableName: string,
    initialWriter: any,
    rows: Record<string, unknown>[],
    primaryKey?: string,
  ): Promise<void> {
    let activeWriter: any = initialWriter;
    const requiredCols = this.writers.get(tableName)?.requiredColumns;

    if (requiredCols && requiredCols.size > 0) {
      let hasMissingRequired = false;
      for (const row of rows) {
        for (const reqCol of requiredCols) {
          if (row[reqCol] === null || row[reqCol] === undefined) {
            hasMissingRequired = true;
            break;
          }
        }
        if (hasMissingRequired) break;
      }

      if (hasMissingRequired) {
        const validRows: Record<string, unknown>[] = [];
        let firstMissingCol = "";
        let skippedCount = 0;
        for (const row of rows) {
          let missingCol: string | undefined;
          for (const reqCol of requiredCols) {
            if (row[reqCol] === null || row[reqCol] === undefined) {
              missingCol = reqCol;
              break;
            }
          }
          if (missingCol) {
            skippedCount++;
            if (!firstMissingCol) firstMissingCol = missingCol;
          } else {
            validRows.push(row);
          }
        }

        if (validRows.length > 0) {
          await this.appendWithRetry(
            tableName,
            activeWriter,
            validRows,
            primaryKey,
          );
        }
        throw new Error(
          `BigQueryAdapter: missing REQUIRED (NOT NULL) column "${firstMissingCol}" on table "${tableName}" (${skippedCount} invalid row(s) isolated; ${validRows.length} valid row(s) persisted).`,
        );
      }
    }

    await withRetry(async () => {
      if (!activeWriter) {
        activeWriter = await this.getOrCreateWriter(tableName, primaryKey);
      }

      let pending: any;
      try {
        pending = activeWriter.appendRows(rows);
      } catch (encodeErr) {
        // Synchronous error before any gRPC call (e.g. protobuf row encoding
        // failure on a custom REQUIRED column). When batching >1 row with a
        // real JSONWriter, isolate valid rows in memory so healthy rows in the
        // batch are still written before surfacing the offending row's error.
        if (
          rows.length > 1 &&
          typeof activeWriter?._encoder?.encodeRows === "function"
        ) {
          const validRows: Record<string, unknown>[] = [];
          let firstBadRowErr: unknown = encodeErr;
          for (const row of rows) {
            try {
              activeWriter._encoder.encodeRows([row]);
              validRows.push(row);
            } catch (rowErr) {
              firstBadRowErr ??= rowErr;
            }
          }
          if (validRows.length > 0) {
            const partialPending = activeWriter.appendRows(validRows);
            await partialPending.getResult();
          }
          throw firstBadRowErr;
        }
        throw encodeErr;
      }

      try {
        await pending.getResult();
      } catch (err) {
        // On stream/server errors (schema drift, broken connection) drop the
        // cached writer so the next retry or call rebuilds a fresh stream.
        this.onSchemaChange(tableName);
        activeWriter = null;
        throw err;
      }
    });
  }

  private async getOrCreateWriter(
    tableName: string,
    primaryKey?: string,
  ): Promise<any> {
    const cached = this.writers.get(tableName);
    if (cached) {
      if (primaryKey && cached.primaryKey !== primaryKey) {
        // PK changed — invalidate and rebuild
        this.onSchemaChange(tableName);
      } else {
        return cached.writer;
      }
    }

    const ns = await loadStorageNs();
    if (!this.writerClient) {
      this.writerClient = new ns.managedwriter.WriterClient({
        projectId: this.projectId,
      });
    }

    const [metadata] = await this.dataset.table(tableName).getMetadata();
    const bqSchema = { fields: metadata.schema?.fields ?? [] };
    if (!primaryKey) {
      // Try to recover PK from table constraints if available
      const tableConstraintsPK =
        metadata.tableConstraints?.primaryKey?.columns?.[0];
      primaryKey = tableConstraintsPK ?? bqSchema.fields[0]?.name;
    }

    const storageSchema =
      ns.adapt.convertBigQuerySchemaToStorageTableSchema(bqSchema);
    const protoDescriptor = ns.adapt.convertStorageSchemaToProto2Descriptor(
      storageSchema,
      "Row",
      ns.adapt.withChangeType(),
      ns.adapt.withChangeSequenceNumber(),
    );

    // Track which columns are actually TIMESTAMP-like so `normalizeRow` only
    // coerces ISO-looking strings when the destination column expects a
    // timestamp — a business string that merely *looks* like an ISO date must
    // not be silently converted to epoch micros (see issue #15).
    const timestampColumns = new Set<string>(
      (bqSchema.fields as Array<{ name: string; type?: string }>)
        .filter((f) =>
          ["TIMESTAMP", "DATETIME", "DATE"].includes(
            String(f.type ?? "").toUpperCase(),
          ),
        )
        .map((f) => f.name),
    );

    const jsonColumns = new Set<string>(
      (bqSchema.fields as Array<{ name: string; type?: string }>)
        .filter((f) => String(f.type ?? "").toUpperCase() === "JSON")
        .map((f) => f.name),
    );

    const knownColumns =
      bqSchema.fields.length > 0
        ? new Set<string>(
            (bqSchema.fields as Array<{ name: string }>).map((f) => f.name),
          )
        : undefined;

    const columnTypes = new Map<string, string>();
    const repeatedColumns = new Set<string>();
    const requiredColumns = new Set<string>();
    for (const f of bqSchema.fields as Array<{
      name: string;
      type?: string;
      mode?: string;
    }>) {
      if (f.type) {
        columnTypes.set(f.name, normalizeBigQueryType(String(f.type)));
      }
      const mode = String(f.mode ?? "").toUpperCase();
      if (mode === "REPEATED") {
        repeatedColumns.add(f.name);
      } else if (mode === "REQUIRED") {
        requiredColumns.add(f.name);
      }
    }

    const destinationTable = `projects/${this.projectId}/datasets/${this.datasetId}/tables/${tableName}`;
    // Pass `DefaultStream` as `streamId` (not `streamType`): the `_default`
    // stream is implicit on every table, so the client must short-circuit to
    // `${destinationTable}/streams/_default` instead of calling
    // `createWriteStream({ type: DEFAULT })` which BigQuery rejects with
    // `Unable to create a stream with type TYPE_UNSPECIFIED`.
    const connection = await this.writerClient.createStreamConnection({
      streamId: ns.managedwriter.DefaultStream,
      destinationTable,
    });

    const writer = new ns.managedwriter.JSONWriter({
      connection,
      protoDescriptor,
    });

    this.writers.set(tableName, {
      writer,
      primaryKey: primaryKey ?? "",
      timestampColumns,
      jsonColumns,
      knownColumns,
      columnTypes: columnTypes.size > 0 ? columnTypes : undefined,
      repeatedColumns: repeatedColumns.size > 0 ? repeatedColumns : undefined,
      requiredColumns: requiredColumns.size > 0 ? requiredColumns : undefined,
    });
    return writer;
  }

  /** Close all open writer connections. Useful for graceful shutdown. */
  async close(): Promise<void> {
    for (const { writer } of this.writers.values()) {
      try {
        writer.close();
      } catch {
        /* ignore */
      }
    }
    this.writers.clear();
    if (this.writerClient && typeof this.writerClient.close === "function") {
      try {
        this.writerClient.close();
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Lazy factory helper for creating a {@link BigQueryAdapter} (mirrors {@link defineMeilisearchAdapter}).
 * Accepts either options directly or a factory `() => BigQueryAdapterOptions` evaluated only on first write/DDL use.
 */
export function defineBigQueryAdapter(
  options: OrFactory<BigQueryAdapterOptions>,
): () => BigQueryAdapter {
  const factory = () =>
    new BigQueryAdapter(typeof options === "function" ? options() : options);
  (factory as any).adapterName = "bigquery";
  return factory;
}
