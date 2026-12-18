import { plugin } from "bun";
import { describe, expect, spyOn, test } from "bun:test";
import * as bqStorage from "@google-cloud/bigquery-storage";
import { readFileSync } from "node:fs";
import { z } from "zod";
import {
  BigQueryAdapter,
  bigqueryDialect,
} from "../../src/sync/adapters/bigquery";
import { createFirestoreSync } from "../../src/sync/create-sync";
import {
  zodSchemaToColumns,
  zodTypeToLogical,
} from "../../src/sync/schema-mapper";
import { serializeDocument } from "../../src/sync/serializer";

plugin({
  name: "raw-js-as-text-legacy-null-fallback-test",
  setup(build) {
    build.onLoad({ filter: /\.raw\.js$/ }, (args) => ({
      contents: `export default ${JSON.stringify(
        readFileSync(args.path, "utf8"),
      )};`,
      loader: "js",
    }));
  },
});

const { createRepositoryConfig, createRepositoryMapping } = await import(
  "../../src/index"
);

const ZodFirestoreTimestamp = z.union([
  z.date(),
  z.object({ seconds: z.number(), nanoseconds: z.number() }),
  z.object({ _seconds: z.number(), _nanoseconds: z.number() }),
]);

const storageMod: any = (bqStorage as any).managedwriter
  ? bqStorage
  : ((bqStorage as any).default ?? bqStorage);

/**
 * Parse a `CREATE TABLE` DDL produced by BigQueryAdapter into BigQuery field
 * metadata `{ name, type, mode }` so the real `@google-cloud/bigquery-storage`
 * `JSONWriter` + `JSONEncoder` validates every row through protobufjs.
 */
function parseFieldsFromDDL(
  ddl: string,
): Array<{ name: string; type: string; mode: string }> {
  const bodyMatch = ddl.match(/\(([\s\S]*)\)\s*CLUSTER BY/);
  if (!bodyMatch) throw new Error(`Could not parse DDL: ${ddl}`);
  const lines = bodyMatch[1]!
    .split(",\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("PRIMARY KEY"));
  return lines.map((line) => {
    const m = line.match(/^`([^`]+)`\s+([A-Z0-9]+)(\s+NOT NULL)?$/);
    if (!m) throw new Error(`Could not parse column line: ${line}`);
    return {
      name: m[1]!,
      type: m[2]!,
      mode: m[3] ? "REQUIRED" : "NULLABLE",
    };
  });
}

const legacyAwareSchema = z.object({
  docId: z.string(),
  label: z.string(),
  price: z.number(),
  quota: z.bigint(),
  active: z.boolean(),
  createdAt: ZodFirestoreTimestamp,
  profile: z.object({
    city: z.string(),
    zip: z.string(),
  }),
  tags: z.array(z.string()),
});

describe("BigQueryAdapter null-fallback on legacy documents with schema mismatches", () => {
  test("live trigger -> worker AND admin force-sync persist legacy docs with NULL on mismatched columns (0 batch errors, 0 DLQ)", async () => {
    const tables = new Map<
      string,
      Array<{ name: string; type: string; mode: string }>
    >();
    const appendedRows: Record<string, unknown>[] = [];
    const dlqMessages: any[] = [];

    // Spy on WriterClient connection & low-level Writer.prototype.appendRows
    // while keeping the REAL `JSONWriter` + `JSONEncoder.encodeRows()` active!
    const connSpy = spyOn(
      storageMod.managedwriter.WriterClient.prototype,
      "createStreamConnection",
    ).mockImplementation(async () => ({
      onSchemaUpdated: () => ({ off: () => {} }),
      close: () => {},
    }));

    const closeClientSpy = spyOn(
      storageMod.managedwriter.WriterClient.prototype,
      "close",
    ).mockImplementation(() => {});

    // Intercept at `JSONWriter.prototype.appendRows` AFTER calling `this._encoder.encodeRows(rows)`
    // so every row goes through real protobufjs encoding!
    const origAppendRows =
      storageMod.managedwriter.JSONWriter.prototype.appendRows;
    const appendSpy = spyOn(
      storageMod.managedwriter.JSONWriter.prototype,
      "appendRows",
    ).mockImplementation(function (this: any, rows: Record<string, unknown>[]) {
      const encoded = this._encoder.encodeRows(rows);
      expect(encoded.length).toBe(rows.length);
      appendedRows.push(...rows);
      return { getResult: async () => ({}) };
    });
    void origAppendRows;

    const closeWriterSpy = spyOn(
      storageMod.managedwriter.JSONWriter.prototype,
      "close",
    ).mockImplementation(() => {});

    try {
      const fakeBigQuery = {
        dataset: () => ({
          table: (name: string) => ({
            exists: async () => [tables.has(name)] as [boolean],
            getMetadata: async () => [
              {
                schema: { fields: tables.get(name) ?? [] },
                tableConstraints: { primaryKey: { columns: ["docId"] } },
              },
            ],
          }),
        }),
        query: async (opts: { query: string }) => {
          const m = opts.query.match(
            /CREATE TABLE IF NOT EXISTS `[^.]+\.([^`]+)`/,
          );
          if (m) {
            tables.set(m[1]!, parseFieldsFromDDL(opts.query));
          }
        },
      };

      // Mock Firestore collection for `force-sync` containing a clean doc + several
      // badly corrupted legacy V1 docs in the SAME batch
      const firestoreDocs = [
        {
          id: "clean-1",
          data: () => ({
            docId: "clean-1",
            label: '{"keptAsValidString":true}',
            price: 49.9,
            quota: 500,
            active: true,
            createdAt: { _seconds: 1700000000, _nanoseconds: 0 },
            profile: { city: "Lyon", zip: "69001" },
            tags: ["pro", "verified"],
          }),
        },
        {
          // Legacy doc 1: NO `docId` field in doc.data(), wrong scalar types across every column,
          // obsolete V1 fields, and string where nested `profile` object is now expected
          id: "legacy-no-docid",
          data: () => ({
            label: 612345678, // number in STRING -> null
            price: "N/A", // string in FLOAT64 -> null
            quota: "unlimited", // string in INT64 -> null
            active: "true", // string in BOOL -> null
            createdAt: "nc", // invalid string in TIMESTAMP -> null
            profile: "12 rue Victor Hugo", // string instead of { city, zip } -> dropped, profile__city/zip omitted (NULL)
            oldObsoleteV1Field: { anything: [1, 2, 3] }, // unknown field -> dropped
          }),
        },
        {
          // Legacy doc 2: object & array in STRING column, float in INT64, number in BOOL,
          // out-of-range year +55840 timestamp (micros stored as ms), missing required fields
          id: "legacy-objects-in-scalars",
          data: () => ({
            docId: "legacy-objects-in-scalars",
            label: { fr: "Ancien format i18n", en: "Old i18n" }, // object in STRING -> null
            price: { amount: 10, currency: "EUR" }, // object in FLOAT64 -> null
            quota: 3.14159, // non-integer float in INT64 -> null
            active: 1, // number in BOOL -> null
            createdAt: 1700000000000000, // year +55840 (out of BigQuery 0001..9999 bounds) -> null
            profile: {
              city: ["Paris", "75"], // array in nested STRING -> null
              zip: 75001, // number in nested STRING -> null
            },
          }),
        },
      ];

      const mockCollRef = {
        orderBy: () => mockCollRef,
        limit: () => mockCollRef,
        startAfter: () => mockCollRef,
        get: async () => ({
          empty: false,
          docs: firestoreDocs,
        }),
      };

      const repos = createRepositoryMapping(
        () =>
          ({
            collection: () => mockCollRef,
            collectionGroup: () => mockCollRef,
            doc: () => ({}),
          }) as any,
        {
          accounts: createRepositoryConfig(legacyAwareSchema)({
            path: "accounts",
            isGroup: false,
            foreignKeys: ["docId"] as const,
            queryKeys: [] as const,
            documentKey: "docId",
          }),
        },
      );

      const registeredTriggers: Record<string, any> = {};
      const registeredWorkers: Record<string, any> = {};
      const publishedByTrigger: any[] = [];

      const bqAdapter = new BigQueryAdapter({
        projectId: "demo-proj",
        datasetId: "sync_ds",
        bigquery: fakeBigQuery,
      });

      const sync = createFirestoreSync(repos, {
        deps: {
          firestoreTriggers: {
            onDocumentWritten: (optsOrPath: any, handler?: any) => {
              const p =
                typeof optsOrPath === "string"
                  ? optsOrPath
                  : optsOrPath.document;
              const fn = handler ?? optsOrPath;
              registeredTriggers[p] = fn;
              return fn;
            },
          } as any,
          pubsubHandler: {
            onMessagePublished: (optsOrTopic: any, handler?: any) => {
              const t =
                typeof optsOrTopic === "string" ? optsOrTopic : optsOrTopic.topic;
              const fn = handler ?? optsOrTopic;
              registeredWorkers[t] = fn;
              return fn;
            },
          } as any,
          pubsub: () => ({
            topic: (name: string) => ({
              publishMessage: async (msg: any) => {
                if (name.endsWith("-dlq")) {
                  dlqMessages.push(msg.json);
                } else {
                  publishedByTrigger.push(msg.json);
                }
                return "msg-1";
              },
              exists: async () => [true] as [boolean],
              create: async () => {},
            }),
          }),
        },
        adapters: [() => bqAdapter],
        autoMigrate: true,
        batchSize: 100,
        admin: {
          featuresFlag: { manualSync: true, healthCheck: true },
        },
      });

      // --- Part A: Admin `POST /accounts/force-sync` with mixed clean + corrupted batch ---
      let forceSyncStatus = 0;
      let forceSyncBody = "";
      await sync.adminHandler!(
        {
          method: "POST",
          url: "/accounts/force-sync",
          headers: { accept: "application/json" },
        },
        {
          status(code: number) {
            forceSyncStatus = code;
            return this;
          },
          set() {
            return this;
          },
          send(b: string) {
            forceSyncBody = b;
          },
        },
      );

      expect(forceSyncStatus).toBe(200);
      const report = JSON.parse(forceSyncBody);
      expect(report).toEqual({
        repo: "accounts",
        table: "accounts",
        scanned: 3,
        synced: 3,
        errors: 0,
      });
      expect(dlqMessages).toHaveLength(0);
      expect(appendedRows).toHaveLength(3);

      // Clean doc preserved intact
      const cleanRow = appendedRows.find((r) => r["docId"] === "clean-1")!;
      expect(cleanRow).toMatchObject({
        docId: "clean-1",
        label: '{"keptAsValidString":true}',
        price: 49.9,
        quota: 500,
        active: true,
        createdAt: "1700000000000000",
        profile__city: "Lyon",
        profile__zip: "69001",
        tags: '["pro","verified"]',
        _CHANGE_TYPE: "UPSERT",
      });

      // Legacy doc 1: recovered docId from doc.id, bad fields nulled out, extra fields stripped
      const legacy1 = appendedRows.find(
        (r) => r["docId"] === "legacy-no-docid",
      )!;
      expect(legacy1).toBeDefined();
      expect(legacy1["label"]).toBeNull();
      expect(legacy1["price"]).toBeNull();
      expect(legacy1["quota"]).toBeNull();
      expect(legacy1["active"]).toBeNull();
      expect(legacy1["createdAt"]).toBeNull();
      expect(legacy1["oldObsoleteV1Field"]).toBeUndefined();

      // Legacy doc 2: objects/arrays in scalar columns nulled out
      const legacy2 = appendedRows.find(
        (r) => r["docId"] === "legacy-objects-in-scalars",
      )!;
      expect(legacy2).toBeDefined();
      expect(legacy2["label"]).toBeNull();
      expect(legacy2["price"]).toBeNull();
      expect(legacy2["quota"]).toBeNull();
      expect(legacy2["active"]).toBeNull();
      expect(legacy2["createdAt"]).toBeNull();
      expect(legacy2["profile__city"]).toBeNull();
      expect(legacy2["profile__zip"]).toBeNull();

      // --- Part B: Real-time Firestore trigger -> PubSub worker on an old doc without docId ---
      const triggerFn = registeredTriggers["accounts/{docId}"];
      const workerFn = registeredWorkers["firestore-sync-accounts"];
      await triggerFn({
        data: {
          before: { exists: true, id: "live-legacy-1", data: () => ({}) },
          after: {
            exists: true,
            id: "live-legacy-1",
            data: () => ({
              // No `docId` inside doc.data()!
              label: ["array-in-string"],
              price: "free",
              active: true,
              createdAt: "2026-05-01T12:00:00.000Z",
            }),
          },
        },
      });

      expect(publishedByTrigger).toHaveLength(1);
      await workerFn({
        data: { message: { json: publishedByTrigger[0] } },
      });

      expect(dlqMessages).toHaveLength(0);
      expect(appendedRows).toHaveLength(4);
      const liveRow = appendedRows[3]!;
      expect(liveRow["docId"]).toBe("live-legacy-1");
      expect(liveRow["label"]).toBeNull();
      expect(liveRow["price"]).toBeNull();
      expect(liveRow["active"]).toBe(true);
      expect(liveRow["createdAt"]).toBe(
        String(BigInt(Date.parse("2026-05-01T12:00:00.000Z")) * 1000n),
      );

      await sync.shutdown();
      await bqAdapter.close();
    } finally {
      connSpy.mockRestore();
      closeClientSpy.mockRestore();
      appendSpy.mockRestore();
      closeWriterSpy.mockRestore();
    }
  });

  test("handles pre-existing DATE, DATETIME, NUMERIC/BIGNUMERIC columns with null fallback AND isolates valid rows if a custom REQUIRED column fails protobuf encoding", async () => {
    const appendedBatches: Record<string, unknown>[][] = [];

    const connSpy = spyOn(
      storageMod.managedwriter.WriterClient.prototype,
      "createStreamConnection",
    ).mockImplementation(async () => ({
      onSchemaUpdated: () => ({ off: () => {} }),
      close: () => {},
    }));
    const closeClientSpy = spyOn(
      storageMod.managedwriter.WriterClient.prototype,
      "close",
    ).mockImplementation(() => {});
    const appendSpy = spyOn(
      storageMod.managedwriter.JSONWriter.prototype,
      "appendRows",
    ).mockImplementation(function (this: any, rows: Record<string, unknown>[]) {
      this._encoder.encodeRows(rows);
      appendedBatches.push(rows);
      return { getResult: async () => ({}) };
    });
    const closeWriterSpy = spyOn(
      storageMod.managedwriter.JSONWriter.prototype,
      "close",
    ).mockImplementation(() => {});

    try {
      const fakeBigQuery = {
        dataset: () => ({
          table: () => ({
            exists: async () => [true] as [boolean],
            getMetadata: async () => [
              {
                schema: {
                  fields: [
                    { name: "docId", type: "STRING", mode: "REQUIRED" },
                    { name: "birthDate", type: "DATE", mode: "NULLABLE" },
                    { name: "localDt", type: "DATETIME", mode: "NULLABLE" },
                    { name: "amount", type: "NUMERIC", mode: "NULLABLE" },
                  ],
                },
                tableConstraints: { primaryKey: { columns: ["docId"] } },
              },
            ],
          }),
        }),
        query: async () => {},
      };

      const adapter = new BigQueryAdapter({
        projectId: "p",
        datasetId: "d",
        bigquery: fakeBigQuery,
      });

      await adapter.upsertRows(
        "invoices",
        [
          {
            docId: "inv-ok",
            birthDate: "2026-01-02T00:00:00.000Z",
            localDt: new Date("2026-01-02T15:30:45.123Z"),
            amount: 123.45,
          },
          {
            docId: "inv-bad-types",
            birthDate: "not-a-date",
            localDt: "invalid",
            amount: "N/A",
          },
        ],
        "docId",
      );

      expect(appendedBatches).toHaveLength(1);
      expect(appendedBatches[0]?.[0]).toMatchObject({
        docId: "inv-ok",
        birthDate: Math.floor(Date.parse("2026-01-02T00:00:00.000Z") / 86_400_000),
        localDt: "2026-01-02 15:30:45.123",
        amount: "123.45",
      });
      expect(appendedBatches[0]?.[1]).toMatchObject({
        docId: "inv-bad-types",
        birthDate: null,
        localDt: null,
        amount: null,
      });

      // Now test row-level isolation when a manually-created BigQuery table has
      // a custom `REQUIRED` (NOT NULL) column and 1 row in a multi-row batch lacks a PK/required field
      appendedBatches.length = 0;
      await expect(
        adapter.upsertRows(
          "invoices",
          [
            { docId: "ok-1", amount: 10 },
            // Missing REQUIRED `docId` -> protobuf2 REQUIRED field encode error on this single row
            { amount: 20 },
            { docId: "ok-2", amount: 30 },
          ],
          "docId",
        ),
      ).rejects.toThrow();

      // Despite the 1 unencodable row, the 2 valid rows in the batch WERE written to BigQuery!
      expect(appendedBatches).toHaveLength(1);
      expect(appendedBatches[0]?.map((r) => r["docId"])).toEqual([
        "ok-1",
        "ok-2",
      ]);

      await adapter.close();
    } finally {
      connSpy.mockRestore();
      closeClientSpy.mockRestore();
      appendSpy.mockRestore();
      closeWriterSpy.mockRestore();
    }
  });

  test("nested sub-objects containing docId (e.g. localPartner.docId) are NOT marked isPrimaryKey/NOT NULL, do not collide on columnMap/exclude, and self-heal existing REQUIRED columns", async () => {
    const workshopSchema = z.object({
      docId: z.string(),
      name: z.string(),
      localPartner: z
        .object({
          docId: z.string(),
          name: z.string(),
        })
        .optional(),
      billingEntity: z.object({
        docId: z.string(),
        siret: z.string(),
      }),
    });

    // 1. Default mapping: ONLY root `docId` is PK; nested `localPartner__docId` & `billingEntity__docId` are non-PK
    const colsDefault = zodSchemaToColumns(workshopSchema, bigqueryDialect, {
      primaryKey: "docId",
    });
    expect(colsDefault.filter((c) => c.isPrimaryKey).map((c) => c.name)).toEqual([
      "docId",
    ]);
    const partnerIdCol = colsDefault.find(
      (c) => c.name === "localPartner__docId",
    )!;
    expect(partnerIdCol.isPrimaryKey).toBe(false);
    expect(partnerIdCol.nullable).toBe(true);

    const billingIdCol = colsDefault.find(
      (c) => c.name === "billingEntity__docId",
    )!;
    expect(billingIdCol.isPrimaryKey).toBe(false);

    // 2. With `columnMap: { docId: "workshop_id" }` and `exclude: ["name"]`:
    //    nested `localPartner.docId` must NOT collide with `workshop_id` or overwrite PK,
    //    and `localPartner.name` must NOT be dropped by root `exclude: ["name"]`.
    const columnMap = { docId: "workshop_id" };
    const exclude = ["name"];
    const colsMapped = zodSchemaToColumns(workshopSchema, bigqueryDialect, {
      primaryKey: "workshop_id",
      columnMap,
      exclude,
    });
    expect(colsMapped.filter((c) => c.isPrimaryKey).map((c) => c.name)).toEqual([
      "workshop_id",
    ]);
    expect(colsMapped.map((c) => c.name)).toContain("localPartner__docId");
    expect(colsMapped.map((c) => c.name)).toContain("localPartner__name");
    expect(colsMapped.map((c) => c.name)).not.toContain("name");

    const serialized = serializeDocument(
      {
        docId: "w-1",
        name: "Root Workshop",
        localPartner: { docId: "partner-99", name: "Partner Org" },
        billingEntity: { docId: "bill-42", siret: "12345678900011" },
      },
      { schema: workshopSchema, columnMap, exclude },
    );
    expect(serialized).toEqual({
      workshop_id: "w-1",
      localPartner__docId: "partner-99",
      localPartner__name: "Partner Org",
      billingEntity__docId: "bill-42",
      billingEntity__siret: "12345678900011",
    });

    // 3. End-to-end DDL + real JSONWriter protobuf write for workshops WITHOUT `localPartner`,
    //    PLUS automatic `ALTER COLUMN ... DROP NOT NULL` self-healing on a previously affected table
    const executedSql: string[] = [];
    const tables = new Map<
      string,
      Array<{ name: string; type: string; mode: string }>
    >();
    const appendedRows: Record<string, unknown>[] = [];

    const connSpy = spyOn(
      storageMod.managedwriter.WriterClient.prototype,
      "createStreamConnection",
    ).mockImplementation(async () => ({
      onSchemaUpdated: () => ({ off: () => {} }),
      close: () => {},
    }));
    const closeClientSpy = spyOn(
      storageMod.managedwriter.WriterClient.prototype,
      "close",
    ).mockImplementation(() => {});
    const appendSpy = spyOn(
      storageMod.managedwriter.JSONWriter.prototype,
      "appendRows",
    ).mockImplementation(function (this: any, rows: Record<string, unknown>[]) {
      this._encoder.encodeRows(rows);
      appendedRows.push(...rows);
      return { getResult: async () => ({}) };
    });
    const closeWriterSpy = spyOn(
      storageMod.managedwriter.JSONWriter.prototype,
      "close",
    ).mockImplementation(() => {});

    try {
      const fakeBigQuery = {
        dataset: () => ({
          table: (t: string) => ({
            exists: async () => [tables.has(t)] as [boolean],
            getMetadata: async () => [
              {
                schema: { fields: tables.get(t) ?? [] },
                tableConstraints: { primaryKey: { columns: ["docId"] } },
              },
            ],
          }),
        }),
        query: async ({ query }: { query: string }) => {
          executedSql.push(query);
          const createMatch = query.match(
            /CREATE TABLE IF NOT EXISTS `[^.]+\.([^`]+)`/,
          );
          if (createMatch) {
            tables.set(createMatch[1]!, parseFieldsFromDDL(query));
          }
          const dropNotNullMatch = query.match(
            /ALTER TABLE `[^.]+\.([^`]+)` ALTER COLUMN `([^`]+)` DROP NOT NULL;/,
          );
          if (dropNotNullMatch) {
            const fields = tables.get(dropNotNullMatch[1]!);
            const col = fields?.find((f) => f.name === dropNotNullMatch[2]);
            if (col) col.mode = "NULLABLE";
          }
        },
      };

      const bq = new BigQueryAdapter({
        projectId: "proj",
        datasetId: "sync_ds",
        bigquery: fakeBigQuery,
      });

      // Fresh table creation: only `docId` is REQUIRED (`NOT NULL`)
      await bq.ensureTarget({
        targetName: "preventionWorkshops",
        primaryKey: "docId",
        schema: workshopSchema,
      });
      const createdFields = tables.get("preventionWorkshops")!;
      expect(
        createdFields.filter((f) => f.mode === "REQUIRED").map((f) => f.name),
      ).toEqual(["docId"]);

      // Workshop WITHOUT `localPartner` writes cleanly with 0 errors
      await bq.upsertRows(
        "preventionWorkshops",
        [{ docId: "w-no-partner", name: "Atelier Solo" }],
        "docId",
      );
      expect(appendedRows).toHaveLength(1);
      expect(appendedRows[0]?.["docId"]).toBe("w-no-partner");

      // Simulate an already-created table from 3.0.27 where `localPartner__docId` had `REQUIRED`
      tables.set(
        "invoicesPro",
        createdFields.map((f) =>
          f.name === "localPartner__docId" ? { ...f, mode: "REQUIRED" } : { ...f },
        ),
      );
      await bq.ensureTarget({
        targetName: "invoicesPro",
        primaryKey: "docId",
        schema: workshopSchema,
      });
      expect(executedSql).toContain(
        "ALTER TABLE `sync_ds.invoicesPro` ALTER COLUMN `localPartner__docId` DROP NOT NULL;",
      );
      await bq.upsertRows(
        "invoicesPro",
        [{ docId: "inv-no-partner", name: "Facture Sans Partenaire" }],
        "docId",
      );
      expect(appendedRows).toHaveLength(2);

      await bq.close();
    } finally {
      connSpy.mockRestore();
      closeClientSpy.mockRestore();
      appendSpy.mockRestore();
      closeWriterSpy.mockRestore();
    }
  });

  test("maps numeric TypeScript enums to FLOAT64, digit-string enums to STRING, mixed enums & empty passthrough z.object({}) to JSON", () => {
    enum NumericStatus {
      Draft = 0,
      Sent = 1,
      Paid = 2,
    }
    enum StringRole {
      Admin = "ADMIN",
      User = "USER",
    }
    enum MixedEnum {
      None = 0,
      All = "ALL",
    }

    expect(zodTypeToLogical(z.nativeEnum(NumericStatus))).toBe("number");
    expect(zodTypeToLogical(z.enum(NumericStatus))).toBe("number");
    expect(zodTypeToLogical(z.nativeEnum(StringRole))).toBe("string");
    expect(zodTypeToLogical(z.enum(["0", "1"]))).toBe("string");
    expect(zodTypeToLogical(z.nativeEnum(MixedEnum))).toBe("json");

    const schema = z.object({
      docId: z.string(),
      status: z.nativeEnum(NumericStatus),
      freeform: z.object({}).passthrough(),
    });

    const cols = zodSchemaToColumns(schema, bigqueryDialect, {
      primaryKey: "docId",
    });
    expect(cols.find((c) => c.name === "status")?.sqlType).toBe("FLOAT64");
    expect(cols.find((c) => c.name === "freeform")?.sqlType).toBe("JSON");

    const serialized = serializeDocument(
      {
        docId: "d-1",
        status: NumericStatus.Paid,
        freeform: { dynamicKey: 123, nested: { ok: true } },
      },
      { schema },
    );
    expect(serialized).toEqual({
      docId: "d-1",
      status: 2,
      freeform: JSON.stringify({ dynamicKey: 123, nested: { ok: true } }),
    });
  });
});
