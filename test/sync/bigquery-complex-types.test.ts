import { extendZodWithOpenApi } from "@asteasolutions/zod-to-openapi";
import { adapt } from "@google-cloud/bigquery-storage";
// @ts-ignore — internal encoder used to verify real protobuf serialization
import { JSONEncoder } from "@google-cloud/bigquery-storage/build/src/managedwriter/encoder.js";
import { plugin } from "bun";
import { describe, expect, test } from "bun:test";
import { Timestamp } from "firebase-admin/firestore";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { createRepositoryConfig, createRepositoryMapping } from "../../src/index";
import {
  BigQueryAdapter,
  bigqueryDialect,
} from "../../src/sync/adapters/bigquery";
import { MeilisearchAdapter } from "../../src/sync/adapters/meilisearch";
import { createFirestoreSync } from "../../src/sync/create-sync";
import {
  zodSchemaToColumns,
  zodTypeToLogical,
} from "../../src/sync/schema-mapper";
import {
  serializeDocument,
  unflattenDocument,
} from "../../src/sync/serializer";

plugin({
  name: "raw-js-as-text-complex-sync-test",
  setup(build) {
    build.onLoad({ filter: /\.raw\.js$/ }, (args) => ({
      contents: `export default ${JSON.stringify(
        readFileSync(args.path, "utf8"),
      )};`,
      loader: "js",
    }));
  },
});

extendZodWithOpenApi(z);

// ---------------------------------------------------------------------------
// Realistic V2 ZodFirestoreTimestamp (exact shape used in consumer models)
// ---------------------------------------------------------------------------

const FIRESTORE_TIMESTAMP_MIN_MS = -62135596800000;
const FIRESTORE_TIMESTAMP_MAX_MS = 253402300799999;
const FIRESTORE_TIMESTAMP_MIN_SECONDS = -62135596800;
const FIRESTORE_TIMESTAMP_MAX_SECONDS = 253402300799;
const NUMERIC_STRING_RE = /^-?\d+(?:\.\d+)?$/;

function parseStringToMillis(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = NUMERIC_STRING_RE.test(trimmed)
    ? Number(trimmed)
    : new Date(trimmed).getTime();
  if (
    !Number.isFinite(ms) ||
    ms < FIRESTORE_TIMESTAMP_MIN_MS ||
    ms > FIRESTORE_TIMESTAMP_MAX_MS
  ) {
    return null;
  }
  return ms;
}

const secondsSchema = z
  .number()
  .int()
  .min(FIRESTORE_TIMESTAMP_MIN_SECONDS)
  .max(FIRESTORE_TIMESTAMP_MAX_SECONDS);

const nanosecondsSchema = z.number().int().min(0).max(999_999_999);

const ZodFirestoreTimestamp = z
  .union([
    z.instanceof(Timestamp).openapi({
      type: "string",
      format: "date-time",
      description: "Firestore Timestamp instance",
    }),
    z
      .instanceof(Date)
      .refine(
        (d) =>
          !Number.isNaN(d.getTime()) &&
          d.getTime() >= FIRESTORE_TIMESTAMP_MIN_MS &&
          d.getTime() <= FIRESTORE_TIMESTAMP_MAX_MS,
        { message: "Invalid Date or out of Firestore Timestamp range" },
      )
      .openapi({ type: "string", format: "date-time" }),
    z
      .number()
      .finite()
      .min(FIRESTORE_TIMESTAMP_MIN_MS)
      .max(FIRESTORE_TIMESTAMP_MAX_MS),
    z.object({
      _seconds: secondsSchema,
      _nanoseconds: nanosecondsSchema,
    }),
    z.object({
      seconds: secondsSchema,
      nanoseconds: nanosecondsSchema,
    }),
    z
      .string()
      .min(1)
      .refine((s) => parseStringToMillis(s) !== null, {
        message:
          "Invalid date string or epoch milliseconds out of Firestore Timestamp range",
      }),
  ])
  .transform((v): Timestamp => {
    if (v instanceof Timestamp) return v;
    if (v instanceof Date) return Timestamp.fromDate(v);
    if (typeof v === "number") return Timestamp.fromMillis(v);
    if (typeof v === "string")
      return Timestamp.fromMillis(parseStringToMillis(v)!);
    if ("_seconds" in v) return new Timestamp(v._seconds, v._nanoseconds);
    return new Timestamp(v.seconds, v.nanoseconds);
  })
  .openapi("FirestoreTimestamp", {
    type: "string",
    format: "date-time",
    description: "Timestamp (Firestore)",
    "x-firestore-timestamp": true,
  } as any);

// ---------------------------------------------------------------------------
// 1. Schema Mapper — ZodPipe, ZodUnion, ZodLiteral, ZodFirestoreTimestamp
// ---------------------------------------------------------------------------

describe("schema-mapper — complex Zod types & ZodFirestoreTimestamp", () => {
  test("maps ZodFirestoreTimestamp (and nullable/optional/union variants) to TIMESTAMP", () => {
    expect(zodTypeToLogical(ZodFirestoreTimestamp)).toBe("timestamp");
    expect(zodTypeToLogical(ZodFirestoreTimestamp.optional())).toBe("timestamp");
    expect(zodTypeToLogical(ZodFirestoreTimestamp.nullable())).toBe("timestamp");
    expect(
      zodTypeToLogical(z.union([ZodFirestoreTimestamp, z.null()])),
    ).toBe("timestamp");

    const cols = zodSchemaToColumns(
      z.object({
        docId: z.string(),
        createdAt: ZodFirestoreTimestamp,
        deletedAt: z.union([ZodFirestoreTimestamp, z.null()]),
        rawTsObj: z.object({ _seconds: z.number(), _nanoseconds: z.number() }),
      }),
      bigqueryDialect,
      { primaryKey: "docId" },
    );

    const byName = new Map(cols.map((c) => [c.name, c]));
    expect(byName.get("createdAt")?.sqlType).toBe("TIMESTAMP");
    expect(byName.get("createdAt")?.nullable).toBe(false);
    expect(byName.get("deletedAt")?.sqlType).toBe("TIMESTAMP");
    expect(byName.get("deletedAt")?.nullable).toBe(true);
    // Raw Timestamp object must NOT be flattened into rawTsObj___seconds
    expect(byName.get("rawTsObj")?.sqlType).toBe("TIMESTAMP");
    expect(byName.has("rawTsObj___seconds")).toBe(false);
  });

  test("maps ZodPipe (.transform, z.preprocess, .pipe) accurately", () => {
    expect(
      zodTypeToLogical(z.string().transform((s) => s.trim().toUpperCase())),
    ).toBe("string");
    expect(
      zodTypeToLogical(
        z.preprocess((v) => String(v), z.enum(["draft", "published"])),
      ),
    ).toBe("string");
    expect(
      zodTypeToLogical(z.string().pipe(z.number())),
    ).toBe("number");
  });

  test("types ZodLiteral and homogeneous ZodUnion according to literal values", () => {
    expect(zodTypeToLogical(z.literal("fixed"))).toBe("string");
    expect(zodTypeToLogical(z.literal(42))).toBe("number");
    expect(zodTypeToLogical(z.literal(100n))).toBe("bigint");
    expect(zodTypeToLogical(z.literal(true))).toBe("boolean");

    expect(
      zodTypeToLogical(
        z.union([z.literal("ehpad"), z.literal("residence"), z.null()]),
      ),
    ).toBe("string");
    expect(
      zodTypeToLogical(z.union([z.literal(10), z.literal(20)])),
    ).toBe("number");
    expect(
      zodTypeToLogical(z.union([z.string(), z.number()])),
    ).toBe("json");
  });

  test("flattens single-branch nullable union ZodObject & piped ZodObject, keeps discriminatedUnion/record/GeoPoint as JSON", () => {
    const complexSchema = z.object({
      docId: z.string(),
      status: z.union([z.literal("open"), z.literal("closed"), z.null()]),
      office: z.union([
        z.object({
          city: z.string().transform((s) => s.trim()),
          openedAt: ZodFirestoreTimestamp,
        }),
        z.null(),
      ]),
      preprocessedMeta: z.preprocess(
        (v) => v,
        z.object({ version: z.literal(2) }),
      ),
      geo: z.object({ _latitude: z.number(), _longitude: z.number() }),
      eventPayload: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("click"), x: z.number() }),
        z.object({ kind: z.literal("navigate"), url: z.string() }),
      ]),
      labels: z.record(z.string(), z.string()),
    });

    const cols = zodSchemaToColumns(complexSchema, bigqueryDialect, {
      primaryKey: "docId",
    });
    const byName = new Map(cols.map((c) => [c.name, c]));

    expect(byName.get("status")).toMatchObject({
      sqlType: "STRING",
      nullable: true,
    });
    expect(byName.get("office__city")).toMatchObject({
      sqlType: "STRING",
      nullable: true,
    });
    expect(byName.get("office__openedAt")).toMatchObject({
      sqlType: "TIMESTAMP",
      nullable: true,
    });
    expect(byName.get("preprocessedMeta__version")).toMatchObject({
      sqlType: "FLOAT64",
      nullable: false,
    });
    expect(byName.get("geo")?.sqlType).toBe("JSON");
    expect(byName.has("geo___latitude")).toBe(false);
    expect(byName.get("eventPayload")?.sqlType).toBe("JSON");
    expect(byName.get("labels")?.sqlType).toBe("JSON");
  });
});

// ---------------------------------------------------------------------------
// 2. Serializer — raw Timestamps + schema-aware flattening
// ---------------------------------------------------------------------------

describe("serializeDocument — raw Timestamps & schema-aware complex types", () => {
  const schema = z.object({
    docId: z.string(),
    createdAt: ZodFirestoreTimestamp,
    legacyAt: ZodFirestoreTimestamp,
    address: z.union([
      z.object({
        city: z.string(),
        meta: z.record(z.string(), z.unknown()),
      }),
      z.null(),
    ]),
    payload: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("invoice"),
        issuedAt: ZodFirestoreTimestamp,
        amount: z.number(),
      }),
      z.object({
        kind: z.literal("note"),
        text: z.string(),
      }),
    ]),
    tagsMap: z.record(z.string(), z.boolean()),
    events: z.array(
      z.object({
        label: z.string(),
        at: ZodFirestoreTimestamp,
      }),
    ),
  });

  test("serializes raw {_seconds,_nanoseconds} / {seconds,nanoseconds} and keeps JSON columns unshredded", () => {
    const tsInstance = Timestamp.fromDate(new Date("2026-05-01T12:00:00.000Z"));
    const doc = {
      docId: "d1",
      createdAt: tsInstance,
      legacyAt: { _seconds: 1700000000, _nanoseconds: 500_000_000 },
      address: {
        city: "Lyon",
        meta: { floor: 3, badge: "A" },
      },
      payload: {
        kind: "invoice",
        issuedAt: { seconds: 1700000100, nanoseconds: 0 },
        amount: 199.5,
      },
      tagsMap: { vip: true, archived: false },
      events: [{ label: "created", at: tsInstance }],
    };

    const flat = serializeDocument(doc, { schema });

    expect(flat["docId"]).toBe("d1");
    expect(flat["createdAt"]).toBe("2026-05-01T12:00:00.000Z");
    expect(flat["legacyAt"]).toBe(
      new Date(1700000000 * 1000 + 500).toISOString(),
    );
    // True nested ZodObject is flattened
    expect(flat["address__city"]).toBe("Lyon");
    // Nested z.record inside nested ZodObject stays as JSON leaf!
    expect(flat["address__meta"]).toBe(JSON.stringify({ floor: 3, badge: "A" }));
    expect(flat).not.toHaveProperty("address__meta__floor");
    // Discriminated union & top-level z.record stay as JSON leaves with normalized nested timestamps
    expect(flat["payload"]).toBe(
      JSON.stringify({
        kind: "invoice",
        issuedAt: new Date(1700000100 * 1000).toISOString(),
        amount: 199.5,
      }),
    );
    expect(flat).not.toHaveProperty("payload__kind");
    expect(flat["tagsMap"]).toBe(JSON.stringify({ vip: true, archived: false }));
    expect(flat).not.toHaveProperty("tagsMap__vip");
    // Array of objects normalizes inner Timestamp instances to ISO strings
    expect(flat["events"]).toBe(
      JSON.stringify([{ label: "created", at: "2026-05-01T12:00:00.000Z" }]),
    );

    // Every serialized key matches a BigQuery column from zodSchemaToColumns
    const cols = zodSchemaToColumns(schema, bigqueryDialect, {
      primaryKey: "docId",
    });
    const colSet = new Set(cols.map((c) => c.name));
    for (const key of Object.keys(flat)) {
      expect(colSet.has(key)).toBe(true);
    }

    // Compatible with Meilisearch unflattenDocument
    const unflattened = unflattenDocument(flat);
    expect(unflattened).toEqual({
      docId: "d1",
      createdAt: "2026-05-01T12:00:00.000Z",
      legacyAt: new Date(1700000000 * 1000 + 500).toISOString(),
      address: {
        city: "Lyon",
        meta: { floor: 3, badge: "A" },
      },
      payload: {
        kind: "invoice",
        issuedAt: new Date(1700000100 * 1000).toISOString(),
        amount: 199.5,
      },
      tagsMap: { vip: true, archived: false },
      events: [{ label: "created", at: "2026-05-01T12:00:00.000Z" }],
    });
  });
});

// ---------------------------------------------------------------------------
// 3. End-to-end autoMigrate: true (zero per-repo config) + Storage Write + transformDoc
// ---------------------------------------------------------------------------

describe("End-to-end autoMigrate: true + BigQuery Storage Write & per-adapter transformDoc", () => {
  const orderSchema = z.object({
    docId: z.string(),
    status: z.union([z.literal("pending"), z.literal("paid")]),
    createdAt: ZodFirestoreTimestamp,
    paidAt: z.union([ZodFirestoreTimestamp, z.null()]),
    customer: z.union([
      z.object({
        name: z.string().transform((v) => v.trim()),
        since: ZodFirestoreTimestamp,
      }),
      z.null(),
    ]),
    metadata: z.record(z.string(), z.unknown()),
    flexibleJson: z.any(),
  });

  /**
   * Parse a `CREATE TABLE` DDL produced by BigQueryAdapter into BigQuery field
   * metadata `{ name, type, mode }` so the test exercises real protobuf encoding
   * via `@google-cloud/bigquery-storage`'s `JSONEncoder`.
   */
  function parseFieldsFromDDL(
    ddl: string,
  ): Array<{ name: string; type: string; mode: string }> {
    const fields: Array<{ name: string; type: string; mode: string }> = [];
    for (const line of ddl.split("\n")) {
      const m = line.match(/^\s*`([^`]+)`\s+([A-Z0-9]+)(\s+NOT NULL)?\s*,?$/);
      if (m) {
        fields.push({
          name: m[1]!,
          type: m[2]!,
          mode: m[3] ? "REQUIRED" : "NULLABLE",
        });
      }
    }
    return fields;
  }

  test("zero-config autoMigrate creates clean BigQuery DDL, encodes all Timestamp/JSON shapes, and isolates per-adapter transformDoc", async () => {
    const executedQueries: string[] = [];
    const tables = new Map<
      string,
      Array<{ name: string; type: string; mode: string }>
    >();
    const appendedBigQueryRows: Record<string, unknown>[] = [];
    const indexedMeiliDocs: Record<string, unknown>[] = [];
    const transformContexts: Array<{ adapter: string; target: string; pk: string }> = [];

    const fakeBigQuery: any = {
      dataset: () => ({
        table: (tableName: string) => ({
          exists: async () => [tables.has(tableName)],
          getMetadata: async () => {
            const fields = tables.get(tableName) ?? [];
            return [
              {
                schema: { fields },
                tableConstraints: { primaryKey: { columns: ["docId"] } },
              },
            ];
          },
        }),
      }),
      query: async (opts: { query: string }) => {
        executedQueries.push(opts.query);
        const tableMatch = opts.query.match(
          /CREATE TABLE IF NOT EXISTS `[^.]+\.([^`]+)`/,
        );
        if (tableMatch) {
          tables.set(tableMatch[1]!, parseFieldsFromDDL(opts.query));
        }
      },
    };

    const bqAdapter = new BigQueryAdapter({
      projectId: "test-proj",
      datasetId: "sync_ds",
      bigquery: fakeBigQuery,
      transformDoc: (row, ctx) => {
        transformContexts.push({
          adapter: "bigquery",
          target: ctx.tableName,
          pk: ctx.primaryKey,
        });
        return {
          ...row,
          // Even if transformDoc injects a raw Timestamp or plain object, BigQueryAdapter normalizes it
          metadata:
            typeof row["metadata"] === "string"
              ? { ...JSON.parse(row["metadata"] as string), source: "bq" }
              : row["metadata"],
        };
      },
    });

    // Wire a real protobuf JSONEncoder against the auto-migrated table schema
    (bqAdapter as any).getOrCreateWriter = async (
      tableName: string,
      primaryKey?: string,
    ) => {
      const fields = tables.get(tableName) ?? [];
      const protoDescriptor = adapt.convertStorageSchemaToProto2Descriptor(
        adapt.convertBigQuerySchemaToStorageTableSchema({ fields }),
        "Row",
        adapt.withChangeType(),
        adapt.withChangeSequenceNumber(),
      );
      const encoder = new JSONEncoder({ protoDescriptor });
      const writer = {
        appendRows: (rows: Record<string, unknown>[]) => {
          // Real protobuf encoding check — throws on any type/format mismatch!
          const encoded = encoder.encodeRows(rows);
          expect(encoded.length).toBe(rows.length);
          appendedBigQueryRows.push(...rows);
          return { getResult: async () => undefined };
        },
        close: () => {},
      };
      (bqAdapter as any).writers.set(tableName, {
        writer,
        primaryKey: primaryKey ?? "docId",
        timestampColumns: new Set(
          fields.filter((f) => f.type === "TIMESTAMP").map((f) => f.name),
        ),
        jsonColumns: new Set(
          fields.filter((f) => f.type === "JSON").map((f) => f.name),
        ),
        knownColumns:
          fields.length > 0 ? new Set(fields.map((f) => f.name)) : undefined,
      });
      return writer;
    };

    const meiliAdapter = new MeilisearchAdapter({
      client: {
        getIndex: async () => ({}),
        createIndex: async () => ({}),
        index: () => ({
          addDocuments: async (docs: any[]) => {
            indexedMeiliDocs.push(...docs);
          },
          deleteDocuments: async () => ({}),
          getStats: async () => ({}),
          getRawInfo: async () => ({}),
          updateSettings: async () => ({}),
        }),
      },
      transformDoc: (doc, ctx) => {
        transformContexts.push({
          adapter: "meilisearch",
          target: ctx.targetName,
          pk: ctx.primaryKey,
        });
        return { ...doc, meiliOnlyTag: "indexed" };
      },
    });

    // Zero-DB lazy repository mapping (db factory should NOT even be called by triggers/worker!)
    let dbFactoryCalled = false;
    const repos = createRepositoryMapping(
      () => {
        dbFactoryCalled = true;
        throw new Error("Firestore DB should not be resolved by sync triggers/worker");
      },
      {
        orders: createRepositoryConfig(orderSchema)({
          path: "orders",
          isGroup: false,
          foreignKeys: ["docId"] as const,
          queryKeys: ["status"] as const,
          documentKey: "docId",
        }),
      },
    );

    const registeredTriggers: Record<string, any> = {};
    const registeredWorkers: Record<string, any> = {};
    const publishedMessages: any[] = [];

    createFirestoreSync(repos, {
      deps: {
        firestoreTriggers: {
          onDocumentWritten: (path: any, handler: any) => {
            const p = typeof path === "string" ? path : path.document;
            registeredTriggers[p] = handler;
            return handler;
          },
        } as any,
        pubsubHandler: {
          onMessagePublished: (topic: any, handler: any) => {
            const t = typeof topic === "string" ? topic : topic.topic;
            registeredWorkers[t] = handler;
            return handler;
          },
        } as any,
        pubsub: {
          topic: () => ({
            publishMessage: async (msg: any) => {
              publishedMessages.push(msg.json);
            },
            exists: async () => [true],
            create: async () => {},
          }),
        },
      },
      adapters: [bqAdapter, meiliAdapter],
      autoMigrate: true,
      batchSize: 50,
      flushIntervalMs: 0,
      // Notice: NO `repos: { ... }` manual config at all!
    });

    expect(dbFactoryCalled).toBe(false);
    expect(registeredTriggers["orders/{docId}"]).toBeDefined();
    expect(registeredWorkers["firestore-sync-orders"]).toBeDefined();

    // Simulate Firestore writes exercising complex types, diverse timestamp representations,
    // AND legacy V1 out-of-schema fields still present on old Firestore documents
    const writeDocs = [
      // Doc 1: Firestore Timestamp instance + nested object + boolean in JSON column + legacy V1 fields
      {
        docId: "ord-1",
        status: "paid",
        createdAt: Timestamp.fromDate(new Date("2026-04-10T08:30:00.123Z")),
        paidAt: { _seconds: 1775810000, _nanoseconds: 456_000 },
        customer: {
          name: "Alice",
          since: new Date("2020-01-15T00:00:00.000Z"),
          oldCustomerV1Flag: true,
        },
        metadata: { channel: "web", coupon: { code: "SPRING" } },
        flexibleJson: true,
        oldV1Field: "legacy",
        oldV1Nested: {
          x: 1,
          deep: { at: Timestamp.fromDate(new Date("2022-01-01T00:00:00.000Z")) },
        },
        "old.v1-weird$key": [1, "two", false],
        toString: "legacy-prototype-collision-name",
      },
      // Doc 2: Extreme dates (0001-01-01 negative epoch ms & 9999-12-31 > MAX_SAFE_INTEGER micros) + raw string in JSON column
      {
        docId: "ord-2",
        status: "pending",
        createdAt: FIRESTORE_TIMESTAMP_MIN_MS, // -62135596800000 (0001-01-01T00:00:00.000Z)
        paidAt: String(FIRESTORE_TIMESTAMP_MAX_MS), // "253402300799999" (9999-12-31T23:59:59.999Z)
        customer: null,
        metadata: { retries: 2 },
        flexibleJson: "plain-unquoted-string",
        oldV1Field: "still-in-prod-firestore",
      },
    ];

    for (const d of writeDocs) {
      await registeredTriggers["orders/{docId}"]({
        data: {
          before: { exists: false },
          after: { id: d.docId, exists: true, data: () => d },
        },
      });
    }

    expect(publishedMessages).toHaveLength(2);
    for (const msg of publishedMessages) {
      await registeredWorkers["firestore-sync-orders"]({
        data: { message: { json: msg } },
      });
    }

    expect(dbFactoryCalled).toBe(false);

    // 1. Verify clean BigQuery DDL created by autoMigrate
    expect(executedQueries).toHaveLength(1);
    const createdFields = new Map(
      (tables.get("orders") ?? []).map((f) => [f.name, f.type]),
    );
    expect(createdFields.get("docId")).toBe("STRING");
    expect(createdFields.get("status")).toBe("STRING");
    expect(createdFields.get("createdAt")).toBe("TIMESTAMP");
    expect(createdFields.get("paidAt")).toBe("TIMESTAMP");
    expect(createdFields.get("customer__name")).toBe("STRING");
    expect(createdFields.get("customer__since")).toBe("TIMESTAMP");
    expect(createdFields.get("metadata")).toBe("JSON");
    expect(createdFields.get("flexibleJson")).toBe("JSON");
    expect(createdFields.get("__sync_version")).toBe("INT64");

    // 2. Verify BigQuery Storage Write encoded rows
    expect(appendedBigQueryRows).toHaveLength(2);
    const bqRow1 = appendedBigQueryRows[0]!;
    expect(bqRow1["docId"]).toBe("ord-1");
    expect(bqRow1["createdAt"]).toBe(
      String(BigInt(Date.parse("2026-04-10T08:30:00.123Z")) * 1000n),
    );
    expect(bqRow1["customer__name"]).toBe("Alice");
    expect(bqRow1["customer__since"]).toBe(
      String(BigInt(Date.parse("2020-01-15T00:00:00.000Z")) * 1000n),
    );
    // transformDoc added source: "bq" and normalizeRow JSON-encoded it
    expect(JSON.parse(bqRow1["metadata"] as string)).toEqual({
      channel: "web",
      coupon: { code: "SPRING" },
      source: "bq",
    });
    // Boolean in JSON column became valid JSON text "true" (did not crash JSONEncoder!)
    expect(bqRow1["flexibleJson"]).toBe("true");
    // Legacy V1 out-of-schema fields are strictly stripped before JSONEncoder / Storage Write
    expect(Object.prototype.hasOwnProperty.call(bqRow1, "oldV1Field")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(bqRow1, "oldV1Nested")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(bqRow1, "oldV1Nested__x")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(bqRow1, "customer__oldCustomerV1Flag")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(bqRow1, "old.v1-weird$key")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(bqRow1, "toString")).toBe(false);

    const bqRow2 = appendedBigQueryRows[1]!;
    expect(bqRow2["createdAt"]).toBe(
      String(BigInt(FIRESTORE_TIMESTAMP_MIN_MS) * 1000n),
    );
    expect(bqRow2["paidAt"]).toBe(
      String(BigInt(FIRESTORE_TIMESTAMP_MAX_MS) * 1000n),
    );
    // Raw string in JSON column became valid RFC 8259 JSON string literal
    expect(bqRow2["flexibleJson"]).toBe('"plain-unquoted-string"');

    // 3. Verify Meilisearch received clean unflattened objects & isolated transformDoc
    expect(indexedMeiliDocs).toHaveLength(2);
    expect(indexedMeiliDocs[0]).toMatchObject({
      docId: "ord-1",
      customer: {
        name: "Alice",
        since: "2020-01-15T00:00:00.000Z",
      },
      metadata: { channel: "web", coupon: { code: "SPRING" } },
      meiliOnlyTag: "indexed",
    });
    // BigQuery's transformDoc did NOT leak into Meilisearch
    expect((indexedMeiliDocs[0]!["metadata"] as any).source).toBeUndefined();
    expect(bqRow1["meiliOnlyTag"]).toBeUndefined();

    // Both transformDoc hooks received proper target/PK context
    expect(transformContexts).toContainEqual({
      adapter: "bigquery",
      target: "orders",
      pk: "docId",
    });
    expect(transformContexts).toContainEqual({
      adapter: "meilisearch",
      target: "orders",
      pk: "docId",
    });
  });

  test("BigQueryAdapter reassembles legacy pre-flattened subkeys into JSON columns as a safety net", async () => {
    let capturedRows: Record<string, unknown>[] = [];
    const adapter: any = new BigQueryAdapter({
      bigquery: {
        dataset: () => ({ table: () => ({}) }),
        query: async () => {},
      } as any,
      datasetId: "ds",
      projectId: "proj",
      writerClient: {
        createStreamConnection: async () => ({}),
        close: () => {},
      },
    });

    adapter.writers.set("orders", {
      writer: {
        appendRows: (rows: Record<string, unknown>[]) => {
          capturedRows = rows;
          return { getResult: async () => undefined };
        },
        close: () => {},
      },
      primaryKey: "docId",
      timestampColumns: new Set(["createdAt"]),
      jsonColumns: new Set(["metadata"]),
    });

    // Legacy payload flattened without schema (`metadata__a`, `metadata__nested__b`)
    await adapter.upsertRows(
      "orders",
      [
        {
          docId: "ord-legacy",
          createdAt: { seconds: 1700000000, nanoseconds: 250_000 },
          metadata__a: "hello",
          metadata__nested__b: 42,
        },
      ],
      "docId",
    );

    expect(capturedRows).toHaveLength(1);
    const row = capturedRows[0]!;
    // Exact microsecond preservation: 1700000000s + 250µs
    expect(row["createdAt"]).toBe("1700000000000250");
    expect(JSON.parse(row["metadata"] as string)).toEqual({
      a: "hello",
      nested: { b: 42 },
    });
    expect(row["metadata__a"]).toBeUndefined();
  });
});
