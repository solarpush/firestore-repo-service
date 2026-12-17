import { plugin } from "bun";
import { describe, expect, spyOn, test } from "bun:test";
import * as bqStorage from "@google-cloud/bigquery-storage";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { BigQueryAdapter, defineBigQueryAdapter } from "../../src/sync/adapters/bigquery";
import { defineMeilisearchAdapter, MeilisearchAdapter } from "../../src/sync/adapters/meilisearch";
import { createFirestoreSync } from "../../src/sync/create-sync";
import { lazyProxy } from "../../src/sync/lazy";
import type { SyncAdapter } from "../../src/sync/types";
import { createSyncWorker } from "../../src/sync/worker";

plugin({
  name: "raw-js-as-text-lazy-adapters-test",
  setup(build) {
    build.onLoad({ filter: /\.raw\.js$/ }, (args) => ({
      contents: `export default ${JSON.stringify(
        readFileSync(args.path, "utf8"),
      )};`,
      loader: "js",
    }));
  },
});

const { createRepositoryConfig, createRepositoryMapping, createServers } =
  await import("../../src/index");

const userSchema = z.object({
  docId: z.string(),
  email: z.string(),
  name: z.string(),
});

function createTestRepos() {
  return createRepositoryMapping(
    () => {
      throw new Error("Firestore DB must not be resolved during sync setup");
    },
    {
      users: createRepositoryConfig(userSchema)({
        path: "users",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: ["email"] as const,
        documentKey: "docId",
      }),
      auditLogs: createRepositoryConfig(userSchema)({
        path: "audit_logs",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: [] as const,
        documentKey: "docId",
      }),
    },
  );
}

function createMockSyncDeps(onPubsubInit?: () => void) {
  const registeredTriggers: Record<string, any> = {};
  const registeredWorkers: Record<string, any> = {};

  return {
    registeredTriggers,
    registeredWorkers,
    deps: {
      firestoreTriggers: {
        onDocumentWritten: (optsOrPath: any, handler?: any) => {
          const path =
            typeof optsOrPath === "string" ? optsOrPath : optsOrPath.document;
          const fn = handler ?? optsOrPath;
          registeredTriggers[path] = fn;
          return fn;
        },
      } as any,
      pubsubHandler: {
        onMessagePublished: (optsOrTopic: any, handler?: any) => {
          const topic =
            typeof optsOrTopic === "string" ? optsOrTopic : optsOrTopic.topic;
          const fn = handler ?? optsOrTopic;
          registeredWorkers[topic] = fn;
          return fn;
        },
      } as any,
      pubsub: () => {
        onPubsubInit?.();
        return {
          topic: () => ({
            publishMessage: async () => "msg-id",
            exists: async () => [true] as [boolean],
            create: async () => {},
          }),
        };
      },
    },
  };
}

describe("lazyProxy & lazy sync adapters", () => {
  test("lazyProxy binds methods, forwards property mutations & ES private fields, and preserves instanceof", () => {
    class StatefulClient {
      #secret: string;
      lazyConn: { connected: boolean } | undefined;

      constructor(secret: string) {
        this.#secret = secret;
      }

      connectAndRead(): string {
        if (!this.lazyConn) {
          this.lazyConn = { connected: true };
        }
        if (!this.lazyConn.connected) {
          throw new Error("lazyConn was not persisted on instance");
        }
        return this.#secret;
      }
    }

    let factoryCalls = 0;
    let rawInstance: StatefulClient | undefined;
    const proxied = lazyProxy(() => {
      factoryCalls++;
      rawInstance = new StatefulClient("s3cr3t");
      return rawInstance;
    });

    // Not instantiated until first access
    expect(factoryCalls).toBe(0);

    // Direct instance short-circuits without wrapping
    const direct = new StatefulClient("direct");
    expect(lazyProxy(direct)).toBe(direct);

    // Method call mutating `this.lazyConn` and reading `#secret`
    expect(proxied.connectAndRead()).toBe("s3cr3t");
    expect(factoryCalls).toBe(1);
    expect(rawInstance?.lazyConn).toEqual({ connected: true });

    // External set trap forwards onto the underlying instance
    proxied.lazyConn = { connected: false };
    expect(rawInstance?.lazyConn).toEqual({ connected: false });

    // `in` and `instanceof` work transparently
    expect("connectAndRead" in proxied).toBe(true);
    expect(proxied instanceof StatefulClient).toBe(true);
  });

  test("BigQueryAdapter works identically as a lazy factory () => new BigQueryAdapter(...) without pre-built writerClient", async () => {
    const storageMod: any = (bqStorage as any).managedwriter
      ? bqStorage
      : ((bqStorage as any).default ?? bqStorage);

    const streamConnections: any[] = [];
    const appendedBatches: Record<string, unknown>[][] = [];

    const connSpy = spyOn(
      storageMod.managedwriter.WriterClient.prototype,
      "createStreamConnection",
    ).mockImplementation(async function (opts: any) {
      streamConnections.push(opts);
      return {
        onSchemaUpdated: () => ({ off: () => {} }),
        close: () => {},
      };
    });

    const closeClientSpy = spyOn(
      storageMod.managedwriter.WriterClient.prototype,
      "close",
    ).mockImplementation(() => {});

    const appendSpy = spyOn(
      storageMod.managedwriter.JSONWriter.prototype,
      "appendRows",
    ).mockImplementation(function (rows: Record<string, unknown>[]) {
      appendedBatches.push(rows);
      return { getResult: async () => ({}) };
    });

    const closeWriterSpy = spyOn(
      storageMod.managedwriter.JSONWriter.prototype,
      "close",
    ).mockImplementation(() => {});

    try {
      const repos = createTestRepos();
      const { deps, registeredWorkers } = createMockSyncDeps();

      let bqFactoryCalls = 0;
      let bqInstance: BigQueryAdapter | undefined;

      const fakeBigQuery = {
        dataset: () => ({
          table: () => ({
            exists: async () => [true] as [boolean],
            getMetadata: async () => [
              {
                schema: {
                  fields: [
                    { name: "docId", type: "STRING" },
                    { name: "email", type: "STRING" },
                    { name: "name", type: "STRING" },
                    { name: "__sync_version", type: "INT64" },
                  ],
                },
              },
            ],
          }),
        }),
        query: async () => {},
      };

      const sync = createFirestoreSync(repos, {
        deps,
        adapters: [
          () => {
            bqFactoryCalls++;
            bqInstance = new BigQueryAdapter({
              projectId: "demo-proj",
              datasetId: "analytics",
              bigquery: fakeBigQuery,
              // Intentionally omit `writerClient` so `getOrCreateWriter` lazily sets `this.writerClient = ...`
            });
            return bqInstance;
          },
        ],
        admin: {
          featuresFlag: { healthCheck: true },
        },
        repos: {
          users: { adapters: ["bigquery"] },
        },
      });

      // Zero adapter instantiation at module-load time (even with admin + per-repo adapters filter)
      expect(bqFactoryCalls).toBe(0);

      const workerFn = registeredWorkers["firestore-sync-users"];
      expect(workerFn).toBeDefined();

      // First flush triggers lazy instantiation + lazy `this.writerClient = new WriterClient(...)`
      await workerFn({
        data: {
          message: {
            json: {
              operation: "UPSERT",
              repoName: "users",
              docId: "u1",
              data: { docId: "u1", email: "a@b.co", name: "Alice" },
              timestamp: 1700000000000,
              version: 1700000000000,
            },
          },
        },
      });

      expect(bqFactoryCalls).toBe(1);
      expect(streamConnections.length).toBe(1);
      expect(appendedBatches.length).toBe(1);
      expect(appendedBatches[0]?.[0]).toMatchObject({
        docId: "u1",
        email: "a@b.co",
        name: "Alice",
        _CHANGE_TYPE: "UPSERT",
      });

      // Second flush reuses cached writer & writerClient on the real BigQueryAdapter instance
      await workerFn({
        data: {
          message: {
            json: {
              operation: "DELETE",
              repoName: "users",
              docId: "u1",
              data: null,
              timestamp: 1700000001000,
              version: 1700000001000,
            },
          },
        },
      });

      expect(bqFactoryCalls).toBe(1);
      expect(streamConnections.length).toBe(1);
      expect(appendedBatches.length).toBe(2);
      expect(appendedBatches[1]?.[0]).toMatchObject({
        docId: "u1",
        _CHANGE_TYPE: "DELETE",
      });

      await sync.shutdown();
      await bqInstance?.close();
    } finally {
      connSpy.mockRestore();
      closeClientSpy.mockRestore();
      appendSpy.mockRestore();
      closeWriterSpy.mockRestore();
    }
  });

  test("MeilisearchAdapter lazy factory with { host, apiKey } defers secret reading at module load and persists lazy _client", async () => {
    const repos = createTestRepos();
    let pubsubInitCalls = 0;
    const { deps, registeredWorkers } = createMockSyncDeps(() => {
      pubsubInitCalls++;
    });

    // Simulate Firebase `defineSecret("MEILISEARCH_API_KEY").value()` which throws at module-load / discovery time
    let secretMounted = false;
    const readMeiliSecret = () => {
      if (!secretMounted) {
        throw new Error(
          "MEILISEARCH_API_KEY.value() accessed before runtime secret mount!",
        );
      }
      return "meili-runtime-secret";
    };

    let bqFactoryCalls = 0;
    let meiliFactoryCalls = 0;

    createFirestoreSync(repos, {
      deps,
      adapters: [
        () => {
          bqFactoryCalls++;
          return {
            name: "bigquery",
            targetExists: async () => true,
            upsert: async () => {},
            delete: async () => {},
          };
        },
        () => {
          meiliFactoryCalls++;
          // No `client` passed — `this._client` starts null and is assigned lazily in `resolveClient()`
          return new MeilisearchAdapter({
            host: "http://meili.internal:7700",
            apiKey: readMeiliSecret(),
          });
        },
      ],
      admin: {
        featuresFlag: { healthCheck: true, manualSync: true, configCheck: true },
      },
      repos: {
        auditLogs: { adapters: ["bigquery"] },
        users: { adapters: ["bigquery", "meilisearch"] },
      },
    });

    // Neither factory nor pubsub nor secret is touched during module load / cold start of unrelated functions
    expect(bqFactoryCalls).toBe(0);
    expect(meiliFactoryCalls).toBe(0);
    expect(pubsubInitCalls).toBe(0);

    // Mount secret for worker runtime and intercept HTTP requests made by the real `meilisearch` SDK
    secretMounted = true;
    const capturedRequests: Array<{ url: string; auth: string | null; body: any }> = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      (async (input: any, init?: any) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : String(input?.url ?? input);
        const headers = new Headers(init?.headers ?? input?.headers);
        const rawBody = init?.body ? JSON.parse(String(init.body)) : null;
        capturedRequests.push({
          url,
          auth: headers.get("authorization"),
          body: rawBody,
        });
        return new Response(
          JSON.stringify({ taskUid: 1, indexUid: "users", status: "enqueued" }),
          { status: 202, headers: { "content-type": "application/json" } },
        );
      }) as any,
    );

    try {
      const usersWorker = registeredWorkers["firestore-sync-users"];
      await usersWorker({
        data: {
          message: {
            json: {
              operation: "UPSERT",
              repoName: "users",
              docId: "u42",
              data: { docId: "u42", email: "lazy@meili.dev", name: "Lazy" },
              timestamp: 1700000000000,
              version: 1700000000000,
            },
          },
        },
      });

      // Second flush reuses cached `this._client` without re-running factory
      await usersWorker({
        data: {
          message: {
            json: {
              operation: "UPSERT",
              repoName: "users",
              docId: "u43",
              data: { docId: "u43", email: "lazy2@meili.dev", name: "Lazy2" },
              timestamp: 1700000001000,
              version: 1700000001000,
            },
          },
        },
      });

      expect(bqFactoryCalls).toBe(1);
      expect(meiliFactoryCalls).toBe(1);
      expect(capturedRequests.length).toBe(2);
      expect(capturedRequests[0]?.url).toContain("/indexes/users/documents");
      expect(capturedRequests[0]?.auth).toBe("Bearer meili-runtime-secret");
      expect(capturedRequests[0]?.body).toEqual([
        {
          docId: "u42",
          email: "lazy@meili.dev",
          name: "Lazy",
          __sync_version: 1700000000000,
        },
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("createSyncWorker standalone and array-returning adapter factory () => [a, b] stay lazy until first runtime access", async () => {
    const repos = createTestRepos();
    let pubsubCalls = 0;
    const { deps } = createMockSyncDeps(() => {
      pubsubCalls++;
    });

    // 1. Standalone createSyncWorker does not invoke adapter factory at module-load time
    let standaloneAdapterInits = 0;
    const upsertedStandalone: any[] = [];
    const worker = createSyncWorker(repos, {
      deps: { pubsubHandler: deps.pubsubHandler, pubsub: deps.pubsub },
      adapters: [
        () => {
          standaloneAdapterInits++;
          return {
            name: "bigquery",
            targetExists: async () => true,
            upsert: async (_t, rows) => {
              upsertedStandalone.push(...rows);
            },
            delete: async () => {},
          };
        },
      ],
    });

    expect(standaloneAdapterInits).toBe(0);
    expect(pubsubCalls).toBe(0);

    await worker.handleMessage({
      operation: "UPSERT",
      repoName: "users",
      docId: "u1",
      data: { docId: "u1", email: "x@y.z", name: "X" },
      timestamp: 1,
      version: 1,
    });
    await worker.shutdown();

    expect(standaloneAdapterInits).toBe(1);
    expect(upsertedStandalone.length).toBe(1);

    // 2. createFirestoreSync with `adapter: () => [bq, meili]` memoizes and shares instances across worker + admin
    let arrayFactoryCalls = 0;
    const flushedAdapters: string[] = [];
    const makeMock = (name: string): SyncAdapter => ({
      name,
      targetExists: async () => true,
      upsert: async () => {
        flushedAdapters.push(name);
      },
      delete: async () => {},
    });

    const sync = createFirestoreSync(repos, {
      deps,
      adapter: () => {
        arrayFactoryCalls++;
        return [makeMock("bigquery"), makeMock("meilisearch")];
      },
      admin: {
        featuresFlag: { healthCheck: true },
      },
    });

    expect(arrayFactoryCalls).toBe(0);

    await sync.handleMessage({
      operation: "UPSERT",
      repoName: "users",
      docId: "u2",
      data: { docId: "u2", email: "x@y.z", name: "X" },
      timestamp: 2,
      version: 2,
    });
    await sync.shutdown();

    // Hit admin dashboard to verify it shares the same memoized array factory without re-invoking it
    let adminStatus = 0;
    let adminBody = "";
    await sync.adminHandler!(
      { method: "GET", url: "/", headers: {} },
      {
        status(code: number) {
          adminStatus = code;
          return this;
        },
        set() {
          return this;
        },
        send(body: string) {
          adminBody = body;
        },
      },
    );

    expect(arrayFactoryCalls).toBe(1);
    expect(flushedAdapters.sort()).toEqual(["bigquery", "meilisearch"]);
    expect(adminStatus).toBe(200);
    expect(adminBody).toContain("bigquery");
    expect(adminBody).toContain("meilisearch");
  });

  test("defineMeilisearchAdapter / servers.meilisearchAdapter & defineBigQueryAdapter isolate secrets across per-repo workers and admin dashboard", async () => {
    const repos = createTestRepos();
    const { deps, registeredWorkers } = createMockSyncDeps();
    const servers = createServers(repos, {});

    // Meilisearch secret is NOT mounted on `sync_auditLogs` or `adminsync` dashboard!
    let meiliSecretMounted = false;
    let meiliFactoryInvoked = 0;
    let bqClientFactoryInvoked = 0;
    const bqQueries: string[] = [];

    const sync = servers.sync({
      deps,
      adapters: [
        defineBigQueryAdapter(() => ({
          projectId: "demo-proj",
          datasetId: "analytics",
          bigquery: () => {
            bqClientFactoryInvoked++;
            return {
              dataset: () => ({
                table: () => ({
                  exists: async () => [false] as [boolean],
                  getMetadata: async () => [{ schema: { fields: [] } }],
                }),
              }),
              query: async (q: { query: string }) => {
                bqQueries.push(q.query);
              },
            };
          },
        })),
        servers.meilisearchAdapter(() => {
          meiliFactoryInvoked++;
          if (!meiliSecretMounted) {
            throw new Error("MEILISEARCH_API_KEY not mounted on this function");
          }
          return {
            host: "http://meili.internal:7700",
            apiKey: "mounted-key",
            indexesSettings: {
              users: {
                searchableAttributes: ["docId", "email", "name"],
              },
            },
          };
        }),
      ],
      admin: {
        featuresFlag: { healthCheck: true, manualSync: true },
      },
      repos: {
        auditLogs: { adapters: ["bigquery"] },
        users: { adapters: ["bigquery", "meilisearch"] },
      },
    });

    // 1. Visiting GET /adminsync/ dashboard reads `adapter.name` for badges WITHOUT instantiating MeilisearchAdapter
    let dashBody = "";
    await sync.adminHandler!(
      { method: "GET", url: "/", headers: {} },
      {
        status() {
          return this;
        },
        set() {
          return this;
        },
        send(b: string) {
          dashBody = b;
        },
      },
    );
    expect(dashBody).toContain("bigquery");
    expect(dashBody).toContain("meilisearch");
    expect(meiliFactoryInvoked).toBe(0);
    expect(bqClientFactoryInvoked).toBe(0);

    // 2. GET /auditLogs/health (BigQuery-only repo) touches BigQuery lazily and STILL never invokes Meilisearch factory
    let healthStatus = 0;
    await sync.adminHandler!(
      {
        method: "GET",
        url: "/auditLogs/health",
        headers: { accept: "application/json" },
      },
      {
        status(c: number) {
          healthStatus = c;
          return this;
        },
        set() {
          return this;
        },
        send() {},
      },
    );
    expect(healthStatus).toBe(200);
    expect(bqClientFactoryInvoked).toBe(1);
    expect(meiliFactoryInvoked).toBe(0);

    // 3. Direct lazy option factories on instances (`apiKey: () => ...`, `client: () => ...`)
    const standaloneBq = defineBigQueryAdapter({
      projectId: "p",
      datasetId: "d",
      bigquery: () => ({
        dataset: () => ({ table: () => ({ exists: async () => [true] as [boolean], getMetadata: async () => [{}] }) }),
        query: async () => {},
      }),
    });
    const standaloneMeili = defineMeilisearchAdapter<typeof repos>({
      host: () => "http://localhost:7700",
      apiKey: () => {
        if (!meiliSecretMounted) throw new Error("secret read too early");
        return "ok";
      },
    });
    expect(lazyProxy(standaloneBq).name).toBe("bigquery");
    expect(lazyProxy(standaloneMeili).name).toBe("meilisearch");
    // Constructing MeilisearchAdapter directly with lazy `apiKey: () => ...` does not call the factory until client resolution
    const directLazyMeili = standaloneMeili();
    expect(directLazyMeili.name).toBe("meilisearch");
    expect(registeredWorkers["firestore-sync-auditLogs"]).toBeDefined();
  });
});
