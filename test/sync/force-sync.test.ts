/**
 * Production hardening tests for Sync `force-sync` (`src/sync/admin.ts`)
 * and `SyncQueue` (`src/sync/queue.ts`).
 */

import { describe, expect, mock, test } from "bun:test";
import { FieldPath } from "firebase-admin/firestore";
import { z } from "zod";
import { createadminsyncServer } from "../../src/sync/admin";
import { SYNC_VERSION_COLUMN } from "../../src/sync/constants";
import { SyncQueue } from "../../src/sync/queue";
import type { RepoSyncConfig, SyncAdapter, SyncEvent } from "../../src/sync/types";
import { createSyncWorker } from "../../src/sync/worker";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

interface MockDoc {
  id: string;
  data: () => Record<string, unknown>;
}

function makeDocs(count: number, prefix = "doc"): MockDoc[] {
  return Array.from({ length: count }, (_, i) => {
    const id = `${prefix}-${String(i).padStart(4, "0")}`;
    return {
      id,
      data: () => ({ docId: id, name: `Item ${i}`, index: i }),
    };
  });
}

interface MockCollectionOptions {
  withOrderBy?: boolean;
  onOrderBy?: (field: unknown) => void;
  onPageGet?: (pageIndex: number, cursorId: string | null) => Promise<void> | void;
}

function createMockCollectionRef(docs: MockDoc[], opts: MockCollectionOptions = {}) {
  const { withOrderBy = true, onOrderBy, onPageGet } = opts;
  let pageCalls = 0;

  const makeQuery = (pageSize: number, startAfterDoc: MockDoc | null) => {
    const q: any = {
      limit(n: number) {
        return makeQuery(n, startAfterDoc);
      },
      startAfter(doc: MockDoc) {
        return makeQuery(pageSize, doc);
      },
      async get() {
        const currentCall = pageCalls++;
        const cursorId = startAfterDoc ? startAfterDoc.id : null;
        if (onPageGet) {
          await onPageGet(currentCall, cursorId);
        }
        const startIdx = startAfterDoc
          ? docs.findIndex((d) => d.id === startAfterDoc.id) + 1
          : 0;
        const slice = docs.slice(startIdx, startIdx + pageSize);
        return {
          empty: slice.length === 0,
          docs: slice,
        };
      },
    };
    return q;
  };

  const ref: any = {
    path: "users",
    limit(n: number) {
      return makeQuery(n, null);
    },
  };

  if (withOrderBy) {
    ref.orderBy = (field: unknown) => {
      onOrderBy?.(field);
      return {
        limit(n: number) {
          return makeQuery(n, null);
        },
      };
    };
  }

  return ref;
}

function createMockAdapter(
  name: string,
  onUpsert?: (
    targetName: string,
    items: Record<string, unknown>[],
    primaryKey: string,
    callIndex: number,
  ) => Promise<void> | void,
): SyncAdapter & {
  upsertCalls: Array<{
    targetName: string;
    items: Record<string, unknown>[];
    primaryKey: string;
  }>;
} {
  let callIndex = 0;
  const adapter: any = {
    name,
    upsertCalls: [],
    targetExists: mock(async () => true),
    upsert: mock(
      async (
        targetName: string,
        items: Record<string, unknown>[],
        primaryKey: string,
      ) => {
        const idx = callIndex++;
        if (onUpsert) {
          await onUpsert(targetName, items, primaryKey, idx);
        }
        adapter.upsertCalls.push({ targetName, items, primaryKey });
      },
    ),
    delete: mock(async () => {}),
  };
  return adapter;
}

function createFakeRes() {
  let statusCode = 200;
  const headers: Record<string, string> = {};
  let rawBody = "";

  const res: any = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    set(key: string, value: string) {
      headers[key.toLowerCase()] = value;
      return res;
    },
    send(body: string) {
      rawBody = body;
    },
    json(data: unknown) {
      headers["content-type"] = "application/json";
      rawBody = JSON.stringify(data);
    },
    end() {},
  };

  return {
    res,
    get statusCode() {
      return statusCode;
    },
    get headers() {
      return headers;
    },
    get body() {
      return rawBody;
    },
    json<T = any>(): T {
      return JSON.parse(rawBody) as T;
    },
  };
}

const userSchema = z.object({
  docId: z.string(),
  name: z.string(),
  index: z.number(),
});

function createServerWithWorker(opts: {
  repos: Record<string, any>;
  adapters: SyncAdapter[];
  batchSize?: number;
  repoConfigs?: Record<string, RepoSyncConfig<string> | undefined>;
  dlqMessages?: Array<{ topic: string; payload: any }>;
}) {
  const dlqMessages = opts.dlqMessages ?? [];
  const mockPubsub = {
    topic: (topicName: string) => ({
      create: async () => {},
      exists: async () => [true] as [boolean],
      publishMessage: async (msg: any) => {
        dlqMessages.push({ topic: topicName, payload: msg });
      },
    }),
  };

  const worker = createSyncWorker(opts.repos, {
    deps: {
      pubsubHandler: { onMessagePublished: () => {} } as any,
      pubsub: mockPubsub as any,
    },
    adapters: opts.adapters,
    batchSize: opts.batchSize ?? 100,
    flushIntervalMs: 0,
    autoMigrate: false,
    repos: opts.repoConfigs ?? {},
  });

  const handler = createadminsyncServer(
    opts.repos,
    opts.adapters,
    worker.queues,
    worker.handleMessage,
    {
      featuresFlag: { manualSync: true, healthCheck: true },
    },
    opts.repoConfigs ?? {},
    mockPubsub as any,
  );

  return { worker, handler, dlqMessages };
}

// ---------------------------------------------------------------------------
// 1. Backpressure: per-page flushing
// ---------------------------------------------------------------------------

describe("force-sync backpressure (per-page flush)", () => {
  test("flushes at the end of EACH page before reading the next page", async () => {
    const docs = makeDocs(1200); // 3 pages: 500, 500, 200
    const timeline: string[] = [];
    let workerRef: ReturnType<typeof createSyncWorker> | null = null;
    let queueSizesAtPageRead: number[] = [];

    const collRef = createMockCollectionRef(docs, {
      onPageGet(pageIndex) {
        timeline.push(`read-page-${pageIndex}`);
        const q = workerRef?.queues.get("users:bigquery");
        queueSizesAtPageRead.push(q ? q.size : 0);
      },
    });

    const adapter = createMockAdapter("bigquery", async (_t, items, _pk, idx) => {
      await new Promise((r) => setTimeout(r, 5));
      timeline.push(`flush-${idx}(${items.length})`);
    });

    const { worker, handler } = createServerWithWorker({
      repos: {
        users: { schema: userSchema, _systemKeys: ["docId"], _isGroup: false, ref: collRef },
      },
      adapters: [adapter],
      batchSize: 1000, // larger than page size 500 so ONLY end-of-page flush triggers
    });
    workerRef = worker;

    const fakeRes = createFakeRes();
    await handler(
      {
        method: "POST",
        url: "/users/force-sync",
        headers: { accept: "application/json" },
      },
      fakeRes.res,
    );

    expect(fakeRes.statusCode).toBe(200);
    expect(fakeRes.json()).toEqual({
      repo: "users",
      table: "users",
      scanned: 1200,
      synced: 1200,
      errors: 0,
    });

    // Each page must flush completely BEFORE the next page is read
    expect(timeline).toEqual([
      "read-page-0",
      "flush-0(500)",
      "read-page-1",
      "flush-1(500)",
      "read-page-2",
      "flush-2(200)",
    ]);
    // Queue is completely drained (size === 0) before every subsequent page read
    expect(queueSizesAtPageRead).toEqual([0, 0, 0]);
    expect(adapter.upsertCalls.map((c) => c.items.length)).toEqual([500, 500, 200]);

    await worker.shutdown();
  });

  test("waits for slow mid-page auto-flushes to finish before reading page 2", async () => {
    const docs = makeDocs(700); // 2 pages: 500, 200
    let flushedBeforePage2 = 0;
    let totalFlushed = 0;

    const collRef = createMockCollectionRef(docs, {
      onPageGet(pageIndex) {
        if (pageIndex === 1) {
          flushedBeforePage2 = totalFlushed;
        }
      },
    });

    const adapter = createMockAdapter("bigquery", async (_t, items) => {
      await new Promise((r) => setTimeout(r, 5));
      totalFlushed += items.length;
    });

    const { worker, handler } = createServerWithWorker({
      repos: {
        users: { schema: userSchema, _systemKeys: ["docId"], _isGroup: false, ref: collRef },
      },
      adapters: [adapter],
      batchSize: 100, // 5 batches on page 1 (4 mid-page auto-flushes + 1 end-of-page)
    });

    const fakeRes = createFakeRes();
    await handler(
      {
        method: "POST",
        url: "/users/force-sync",
        headers: { accept: "application/json" },
      },
      fakeRes.res,
    );

    expect(fakeRes.statusCode).toBe(200);
    expect(flushedBeforePage2).toBe(500);
    expect(fakeRes.json()).toMatchObject({ scanned: 700, synced: 700, errors: 0 });

    await worker.shutdown();
  });
});

// ---------------------------------------------------------------------------
// 2. Accurate flush error reporting (mid-page auto-flush + end-of-page flush)
// ---------------------------------------------------------------------------

describe("force-sync accurate flush error reporting", () => {
  test("captures mid-page auto-flush failures (not missed by end-of-page flush)", async () => {
    const docs = makeDocs(500);
    const collRef = createMockCollectionRef(docs);
    const dlqMessages: Array<{ topic: string; payload: any }> = [];

    // batchSize = 100 -> 5 batches. Batch #1 (0-indexed, docs 100..199) fails mid-page!
    const adapter = createMockAdapter("bigquery", async (_t, _items, _pk, callIndex) => {
      if (callIndex === 1) {
        throw new Error("BigQuery mid-page quota exceeded");
      }
    });

    const { worker, handler } = createServerWithWorker({
      repos: {
        users: { schema: userSchema, _systemKeys: ["docId"], _isGroup: false, ref: collRef },
      },
      adapters: [adapter],
      batchSize: 100,
      dlqMessages,
    });

    const fakeRes = createFakeRes();
    await handler(
      {
        method: "POST",
        url: "/users/force-sync",
        headers: { accept: "application/json" },
      },
      fakeRes.res,
    );

    expect(fakeRes.statusCode).toBe(200);
    const body = fakeRes.json();
    expect(body.scanned).toBe(500);
    expect(body.synced).toBe(400);
    expect(body.errors).toBe(100);
    expect(body.errorSamples).toHaveLength(1);
    expect(body.errorSamples[0]).toContain("bigquery");
    expect(body.errorSamples[0]).toContain("BigQuery mid-page quota exceeded");
    expect(dlqMessages).toHaveLength(100);

    await worker.shutdown();
  });

  test("captures end-of-page flush failures accurately", async () => {
    const docs = makeDocs(250); // batchSize=100 -> 2 auto-flushes (200) + 1 end-of-page flush (50)
    const collRef = createMockCollectionRef(docs);

    const adapter = createMockAdapter("meilisearch", async (_t, _items, _pk, callIndex) => {
      if (callIndex === 2) {
        throw new Error("Meilisearch end-of-page 503");
      }
    });

    const { worker, handler } = createServerWithWorker({
      repos: {
        users: { schema: userSchema, _systemKeys: ["docId"], _isGroup: false, ref: collRef },
      },
      adapters: [adapter],
      batchSize: 100,
    });

    const fakeRes = createFakeRes();
    await handler(
      {
        method: "POST",
        url: "/users/force-sync",
        headers: { accept: "application/json" },
      },
      fakeRes.res,
    );

    expect(fakeRes.statusCode).toBe(200);
    const body = fakeRes.json();
    expect(body.scanned).toBe(250);
    expect(body.synced).toBe(200);
    expect(body.errors).toBe(50);
    expect(body.errorSamples).toHaveLength(1);
    expect(body.errorSamples[0]).toContain("Meilisearch end-of-page 503");

    await worker.shutdown();
  });

  test("reports synced: 0 and errors: N (capped errorSamples: 5) when every batch fails", async () => {
    const docs = makeDocs(600); // 6 batches of 100 across 2 pages (500 + 100)
    const collRef = createMockCollectionRef(docs);

    const adapter = createMockAdapter("bigquery", async (_t, _items, _pk, idx) => {
      throw new Error(`Batch ${idx} failed`);
    });

    const { worker, handler } = createServerWithWorker({
      repos: {
        users: { schema: userSchema, _systemKeys: ["docId"], _isGroup: false, ref: collRef },
      },
      adapters: [adapter],
      batchSize: 100,
    });

    const fakeRes = createFakeRes();
    await handler(
      {
        method: "POST",
        url: "/users/force-sync",
        headers: { accept: "application/json" },
      },
      fakeRes.res,
    );

    expect(fakeRes.statusCode).toBe(200);
    const body = fakeRes.json();
    expect(body.scanned).toBe(600);
    expect(body.synced).toBe(0);
    expect(body.errors).toBe(600);
    expect(body.errorSamples).toHaveLength(5);
    expect(body.errorSamples[0]).toContain("Batch 0 failed");

    await worker.shutdown();
  });

  test("second force-sync run does not inherit previous run errors (baseline isolation)", async () => {
    const docs = makeDocs(150);
    let shouldFail = true;

    const adapter = createMockAdapter("bigquery", async () => {
      if (shouldFail) throw new Error("Temporary outage");
    });

    const { worker, handler } = createServerWithWorker({
      repos: {
        users: {
          schema: userSchema,
          _systemKeys: ["docId"],
          _isGroup: false,
          ref: createMockCollectionRef(docs),
        },
      },
      adapters: [adapter],
      batchSize: 100,
    });

    // Run 1: fails completely
    const res1 = createFakeRes();
    await handler(
      { method: "POST", url: "/users/force-sync", headers: { accept: "application/json" } },
      res1.res,
    );
    expect(res1.json()).toMatchObject({ scanned: 150, synced: 0, errors: 150 });

    // Run 2: adapter recovered
    shouldFail = false;
    const res2 = createFakeRes();
    await handler(
      { method: "POST", url: "/users/force-sync", headers: { accept: "application/json" } },
      res2.res,
    );
    expect(res2.json()).toEqual({
      repo: "users",
      table: "users",
      scanned: 150,
      synced: 150,
      errors: 0,
    });

    await worker.shutdown();
  });

  test("multi-adapter run surfaces partial adapter failure without false errors: 0", async () => {
    const docs = makeDocs(20);
    const bqAdapter = createMockAdapter("bigquery");
    const meiliAdapter = createMockAdapter("meilisearch", async () => {
      throw new Error("Meili unavailable");
    });

    const { worker, handler } = createServerWithWorker({
      repos: {
        users: {
          schema: userSchema,
          _systemKeys: ["docId"],
          _isGroup: false,
          ref: createMockCollectionRef(docs),
        },
      },
      adapters: [bqAdapter, meiliAdapter],
      batchSize: 100,
    });

    const fakeRes = createFakeRes();
    await handler(
      { method: "POST", url: "/users/force-sync", headers: { accept: "application/json" } },
      fakeRes.res,
    );

    const body = fakeRes.json();
    expect(body.scanned).toBe(20);
    expect(body.synced).toBe(0);
    expect(body.errors).toBe(20);
    expect(body.errorSamples[0]).toContain("[meilisearch]");
    expect(body.errorSamples[0]).toContain("Meili unavailable");
    expect(bqAdapter.upsertCalls).toHaveLength(1);

    await worker.shutdown();
  });

  test("SyncQueue.flushWithReport() and getStats() track outcomes while flush() keeps void return", async () => {
    let call = 0;
    const adapter = createMockAdapter("bigquery", async () => {
      if (call++ === 0) throw new Error("First batch boom");
    });

    const queue = new SyncQueue({
      adapter,
      tableName: "users",
      primaryKey: "docId",
      batchSize: 2,
      flushIntervalMs: 0,
      onFlushError: async () => {},
    });

    const makeEvt = (id: string): SyncEvent => ({
      operation: "UPSERT",
      repoName: "users",
      docId: id,
      data: { docId: id },
      timestamp: new Date().toISOString(),
    });

    // Enqueue 1 (below batchSize) then 3 more -> flushWithReport sees all remaining
    queue.enqueue(makeEvt("a"));
    const report1 = await queue.flushWithReport();
    expect(report1.flushed).toBe(0);
    expect(report1.failed).toBe(1);
    expect(report1.errors).toEqual(["First batch boom"]);

    queue.enqueue(makeEvt("b"));
    const flushReturn = await queue.flush();
    expect(flushReturn).toBeUndefined();

    const stats = queue.getStats();
    expect(stats.flushedEvents).toBe(1);
    expect(stats.failedEvents).toBe(1);
    expect(stats.flushedBatches).toBe(1);
    expect(stats.failedBatches).toBe(1);
    expect(stats.recentErrors).toHaveLength(1);
    expect(stats.recentErrors[0]!.message).toBe("First batch boom");
  });
});

// ---------------------------------------------------------------------------
// 3. Concurrency lock per repo (HTTP 409) & release in finally
// ---------------------------------------------------------------------------

describe("force-sync per-repo concurrency lock", () => {
  test("returns 409 for overlapping force-sync on same repo (JSON & HTML), allows other repos, and releases lock after finish", async () => {
    let releaseRead!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let readStarted!: () => void;
    const readStartedPromise = new Promise<void>((resolve) => {
      readStarted = resolve;
    });

    let usersRunCount = 0;
    const usersRef = createMockCollectionRef(makeDocs(3), {
      async onPageGet() {
        usersRunCount++;
        if (usersRunCount === 1) {
          readStarted();
          await gate;
        }
      },
    });
    const postsRef = createMockCollectionRef(makeDocs(2, "post"));
    const adapter = createMockAdapter("bigquery");

    const { worker, handler } = createServerWithWorker({
      repos: {
        users: { schema: userSchema, _systemKeys: ["docId"], _isGroup: false, ref: usersRef },
        posts: { schema: userSchema, _systemKeys: ["docId"], _isGroup: false, ref: postsRef },
      },
      adapters: [adapter],
    });

    // Start run 1 on users (blocks inside get())
    const res1 = createFakeRes();
    const run1 = handler(
      { method: "POST", url: "/users/force-sync", headers: { accept: "application/json" } },
      res1.res,
    );
    await readStartedPromise;

    // Overlapping JSON request on same repo -> 409
    const resConflictJson = createFakeRes();
    await handler(
      { method: "POST", url: "/users/force-sync", headers: { accept: "application/json" } },
      resConflictJson.res,
    );
    expect(resConflictJson.statusCode).toBe(409);
    expect(resConflictJson.json().error).toContain("already running");

    // Overlapping HTML request on same repo -> 409 HTML
    const resConflictHtml = createFakeRes();
    await handler(
      { method: "POST", url: "/users/force-sync", headers: { accept: "text/html" } },
      resConflictHtml.res,
    );
    expect(resConflictHtml.statusCode).toBe(409);
    expect(resConflictHtml.body).toContain("Already Running");

    // Concurrent request on DIFFERENT repo (`posts`) succeeds immediately
    const resPosts = createFakeRes();
    await handler(
      { method: "POST", url: "/posts/force-sync", headers: { accept: "application/json" } },
      resPosts.res,
    );
    expect(resPosts.statusCode).toBe(200);
    expect(resPosts.json()).toMatchObject({ repo: "posts", scanned: 2, synced: 2, errors: 0 });

    // Finish run 1
    releaseRead();
    await run1;
    expect(res1.statusCode).toBe(200);
    expect(res1.json()).toMatchObject({ repo: "users", scanned: 3, synced: 3, errors: 0 });

    // Subsequent run on `users` succeeds (lock was released)
    const resAfter = createFakeRes();
    await handler(
      { method: "POST", url: "/users/force-sync", headers: { accept: "application/json" } },
      resAfter.res,
    );
    expect(resAfter.statusCode).toBe(200);
    expect(resAfter.json()).toMatchObject({ repo: "users", scanned: 3, synced: 3, errors: 0 });

    await worker.shutdown();
  });

  test("releases lock in finally even when Firestore read throws a fatal error", async () => {
    let shouldThrow = true;
    const usersRef = createMockCollectionRef(makeDocs(2), {
      async onPageGet() {
        if (shouldThrow) {
          const err: any = new Error("Permission denied");
          err.code = 7; // non-transient
          throw err;
        }
      },
    });
    const adapter = createMockAdapter("bigquery");

    const { worker, handler } = createServerWithWorker({
      repos: {
        users: { schema: userSchema, _systemKeys: ["docId"], _isGroup: false, ref: usersRef },
      },
      adapters: [adapter],
    });

    const res1 = createFakeRes();
    await handler(
      { method: "POST", url: "/users/force-sync", headers: { accept: "application/json" } },
      res1.res,
    );
    expect(res1.statusCode).toBe(500);

    shouldThrow = false;
    const res2 = createFakeRes();
    await handler(
      { method: "POST", url: "/users/force-sync", headers: { accept: "application/json" } },
      res2.res,
    );
    expect(res2.statusCode).toBe(200);
    expect(res2.json()).toMatchObject({ scanned: 2, synced: 2, errors: 0 });

    await worker.shutdown();
  });
});

// ---------------------------------------------------------------------------
// 4. Explicit orderBy(FieldPath.documentId()) & pageReadStartedAt version
// ---------------------------------------------------------------------------

describe("force-sync ordering and version stamping", () => {
  test("calls orderBy(FieldPath.documentId()) and stamps version from pageReadStartedAt (before read)", async () => {
    const orderedFields: unknown[] = [];
    const readStarts: number[] = [];
    const readEnds: number[] = [];

    const collRef = createMockCollectionRef(makeDocs(505), {
      onOrderBy(field) {
        orderedFields.push(field);
      },
      async onPageGet() {
        readStarts.push(Date.now());
        await new Promise((r) => setTimeout(r, 25));
        readEnds.push(Date.now());
      },
    });

    const adapter = createMockAdapter("bigquery");
    const { worker, handler } = createServerWithWorker({
      repos: {
        users: { schema: userSchema, _systemKeys: ["docId"], _isGroup: false, ref: collRef },
      },
      adapters: [adapter],
      batchSize: 500,
    });

    const fakeRes = createFakeRes();
    await handler(
      { method: "POST", url: "/users/force-sync", headers: { accept: "application/json" } },
      fakeRes.res,
    );

    expect(fakeRes.statusCode).toBe(200);
    expect(orderedFields).toHaveLength(1);
    expect(orderedFields[0]).toEqual(FieldPath.documentId());

    // Page 1 rows (500) must carry version <= readStarts[0] (or right at it) and strictly < readEnds[0]
    const page1Rows = adapter.upsertCalls[0]!.items;
    const page2Rows = adapter.upsertCalls[1]!.items;
    expect(page1Rows).toHaveLength(500);
    expect(page2Rows).toHaveLength(5);

    const v1 = Number(page1Rows[0]![SYNC_VERSION_COLUMN]);
    const v2 = Number(page2Rows[0]![SYNC_VERSION_COLUMN]);

    expect(v1).toBeLessThanOrEqual(readStarts[0]!);
    expect(v1).toBeLessThan(readEnds[0]!);
    // Every doc in page 1 shares the same pageReadStartedAt version
    expect(Number(page1Rows[499]![SYNC_VERSION_COLUMN])).toBe(v1);

    // Page 2 gets a strictly newer pageReadStartedAt captured right before page 2 read
    expect(v2).toBeGreaterThanOrEqual(readEnds[0]!);
    expect(v2).toBeLessThanOrEqual(readStarts[1]!);
    expect(v2).toBeLessThan(readEnds[1]!);

    await worker.shutdown();
  });

  test("stays compatible with lightweight collection mocks without .orderBy()", async () => {
    const collRef = createMockCollectionRef(makeDocs(3), { withOrderBy: false });
    const adapter = createMockAdapter("bigquery");

    const { worker, handler } = createServerWithWorker({
      repos: {
        users: { schema: userSchema, _systemKeys: ["docId"], _isGroup: false, ref: collRef },
      },
      adapters: [adapter],
    });

    const fakeRes = createFakeRes();
    await handler(
      { method: "POST", url: "/users/force-sync", headers: { accept: "application/json" } },
      fakeRes.res,
    );

    expect(fakeRes.statusCode).toBe(200);
    expect(fakeRes.json()).toMatchObject({ scanned: 3, synced: 3, errors: 0 });

    await worker.shutdown();
  });
});

// ---------------------------------------------------------------------------
// 5. Dry-run support
// ---------------------------------------------------------------------------

describe("force-sync dryRun mode", () => {
  test("supports ?dryRun=true query param and counts docs without calling handleMessage or adapters", async () => {
    const collRef = createMockCollectionRef(makeDocs(12));
    const adapter = createMockAdapter("bigquery");
    const handleMessageSpy = mock(async () => {});
    const flushSpy = mock(async () => {});
    const queues = new Map<string, any>([["users:bigquery", { flush: flushSpy }]]);

    const handler = createadminsyncServer(
      { users: { schema: userSchema, _systemKeys: ["docId"], _isGroup: false, ref: collRef } },
      adapter,
      queues,
      handleMessageSpy,
      { featuresFlag: { manualSync: true } },
      {},
    );

    const fakeRes = createFakeRes();
    await handler(
      {
        method: "POST",
        url: "/users/force-sync?dryRun=true",
        headers: { accept: "application/json" },
      },
      fakeRes.res,
    );

    expect(fakeRes.statusCode).toBe(200);
    expect(fakeRes.json()).toEqual({
      dryRun: true,
      repo: "users",
      table: "users",
      scanned: 12,
      synced: 0,
      errors: 0,
    });
    expect(handleMessageSpy).not.toHaveBeenCalled();
    expect(flushSpy).not.toHaveBeenCalled();
    expect(adapter.upsertCalls).toHaveLength(0);
  });

  test("supports JSON body { dryRun: true } and form body 'dryRun=true' and validates serialization", async () => {
    const docs = makeDocs(4);
    const adapter = createMockAdapter("bigquery");
    const handleMessageSpy = mock(async () => {});

    const handler = createadminsyncServer(
      {
        users: {
          schema: userSchema,
          _systemKeys: ["docId"],
          _isGroup: false,
          ref: createMockCollectionRef(docs),
        },
      },
      adapter,
      new Map(),
      handleMessageSpy,
      { featuresFlag: { manualSync: true } },
      {
        users: {
          transformDoc: (d) => {
            if (d["docId"] === "doc-0002") {
              throw new Error("Bad doc format");
            }
            return d;
          },
        },
      },
    );

    // JSON body
    const resJson = createFakeRes();
    await handler(
      {
        method: "POST",
        url: "/users/force-sync",
        headers: { accept: "application/json" },
        body: { dryRun: true },
      },
      resJson.res,
    );
    expect(resJson.statusCode).toBe(200);
    expect(resJson.json()).toEqual({
      dryRun: true,
      repo: "users",
      table: "users",
      scanned: 4,
      synced: 0,
      errors: 1,
      errorSamples: ["doc-0002: Bad doc format"],
    });

    // Form-urlencoded body + HTML response
    const resForm = createFakeRes();
    await handler(
      {
        method: "POST",
        url: "/users/force-sync",
        headers: { accept: "text/html" },
        body: "dryRun=true",
      },
      resForm.res,
    );
    expect(resForm.statusCode).toBe(200);
    expect(resForm.body).toContain("Dry run completed with errors");
    expect(resForm.body).toContain("doc-0002: Bad doc format");

    expect(handleMessageSpy).not.toHaveBeenCalled();
    expect(adapter.upsertCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 6. Transient Firestore read retries
// ---------------------------------------------------------------------------

describe("force-sync transient Firestore read retry", () => {
  test("retries transient gRPC codes (14 UNAVAILABLE, 4 DEADLINE_EXCEEDED) up to 3 attempts and succeeds", async () => {
    let attempts = 0;
    const collRef = createMockCollectionRef(makeDocs(5), {
      async onPageGet() {
        attempts++;
        if (attempts === 1) {
          const err: any = new Error("Service unavailable");
          err.code = 14;
          throw err;
        }
        if (attempts === 2) {
          const err: any = new Error("Deadline exceeded");
          err.code = 4;
          throw err;
        }
      },
    });

    const adapter = createMockAdapter("bigquery");
    const { worker, handler } = createServerWithWorker({
      repos: {
        users: { schema: userSchema, _systemKeys: ["docId"], _isGroup: false, ref: collRef },
      },
      adapters: [adapter],
    });

    const fakeRes = createFakeRes();
    await handler(
      { method: "POST", url: "/users/force-sync", headers: { accept: "application/json" } },
      fakeRes.res,
    );

    expect(fakeRes.statusCode).toBe(200);
    expect(attempts).toBe(3);
    expect(fakeRes.json()).toMatchObject({ scanned: 5, synced: 5, errors: 0 });

    await worker.shutdown();
  });

  test("does NOT retry non-transient Firestore errors (e.g. code 7 PERMISSION_DENIED)", async () => {
    let attempts = 0;
    const collRef = createMockCollectionRef(makeDocs(5), {
      async onPageGet() {
        attempts++;
        const err: any = new Error("Permission denied");
        err.code = 7;
        throw err;
      },
    });

    const adapter = createMockAdapter("bigquery");
    const { worker, handler } = createServerWithWorker({
      repos: {
        users: { schema: userSchema, _systemKeys: ["docId"], _isGroup: false, ref: collRef },
      },
      adapters: [adapter],
    });

    const fakeRes = createFakeRes();
    await handler(
      { method: "POST", url: "/users/force-sync", headers: { accept: "application/json" } },
      fakeRes.res,
    );

    expect(fakeRes.statusCode).toBe(500);
    expect(attempts).toBe(1);
    expect(fakeRes.json().error).toBe("Permission denied");

    await worker.shutdown();
  });

  test("fails with 500 after exhausting 3 transient attempts", async () => {
    let attempts = 0;
    const collRef = createMockCollectionRef(makeDocs(5), {
      async onPageGet() {
        attempts++;
        const err: any = new Error("Still unavailable");
        err.code = 14;
        throw err;
      },
    });

    const adapter = createMockAdapter("bigquery");
    const { worker, handler } = createServerWithWorker({
      repos: {
        users: { schema: userSchema, _systemKeys: ["docId"], _isGroup: false, ref: collRef },
      },
      adapters: [adapter],
    });

    const fakeRes = createFakeRes();
    await handler(
      { method: "POST", url: "/users/force-sync", headers: { accept: "application/json" } },
      fakeRes.res,
    );

    expect(fakeRes.statusCode).toBe(500);
    expect(attempts).toBe(3);
    expect(fakeRes.json().error).toBe("Still unavailable");

    await worker.shutdown();
  });
});

// ---------------------------------------------------------------------------
// 7. HTML escaping (reflected XSS prevention)
// ---------------------------------------------------------------------------

describe("sync admin HTML escaping", () => {
  test("escapes unknown repoName in GET /:repoName/health and GET /:repoName/force-sync 404 pages", async () => {
    const adapter = createMockAdapter("bigquery");
    const { worker, handler } = createServerWithWorker({
      repos: {
        users: {
          schema: userSchema,
          _systemKeys: ["docId"],
          _isGroup: false,
          ref: createMockCollectionRef([]),
        },
      },
      adapters: [adapter],
    });

    const xssPayload = '<script>alert("xss")</script>';
    const encoded = encodeURIComponent(xssPayload);

    const healthRes = createFakeRes();
    await handler({ method: "GET", url: `/${encoded}/health`, headers: {} }, healthRes.res);
    expect(healthRes.statusCode).toBe(404);
    expect(healthRes.body).not.toContain("<script>");
    expect(healthRes.body).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");

    const forceSyncRes = createFakeRes();
    await handler({ method: "GET", url: `/${encoded}/force-sync`, headers: {} }, forceSyncRes.res);
    expect(forceSyncRes.statusCode).toBe(404);
    expect(forceSyncRes.body).not.toContain("<script>");
    expect(forceSyncRes.body).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");

    await worker.shutdown();
  });

  test("escapes error messages in POST /:repoName/force-sync 500 HTML page and errorSamples", async () => {
    const errPayload = '<img src=x onerror="alert(1)">';
    const throwingRef = createMockCollectionRef(makeDocs(2), {
      async onPageGet() {
        throw new Error(errPayload);
      },
    });
    const adapter = createMockAdapter("bigquery");

    const { worker, handler } = createServerWithWorker({
      repos: {
        users: { schema: userSchema, _systemKeys: ["docId"], _isGroup: false, ref: throwingRef },
      },
      adapters: [adapter],
    });

    const res500 = createFakeRes();
    await handler(
      { method: "POST", url: "/users/force-sync", headers: { accept: "text/html" } },
      res500.res,
    );
    expect(res500.statusCode).toBe(500);
    expect(res500.body).not.toContain("<img ");
    expect(res500.body).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");

    // Also verify HTML escaping in flush errorSamples on 200 completed-with-errors page
    const failingAdapter = createMockAdapter("bigquery", async () => {
      throw new Error(`<script>evil('x')</script>`);
    });
    const { worker: w2, handler: h2 } = createServerWithWorker({
      repos: {
        users: {
          schema: userSchema,
          _systemKeys: ["docId"],
          _isGroup: false,
          ref: createMockCollectionRef(makeDocs(2)),
        },
      },
      adapters: [failingAdapter],
    });

    const res200 = createFakeRes();
    await h2(
      { method: "POST", url: "/users/force-sync", headers: { accept: "text/html" } },
      res200.res,
    );
    expect(res200.statusCode).toBe(200);
    expect(res200.body).toContain("Completed with errors");
    expect(res200.body).not.toContain("<script>evil");
    expect(res200.body).toContain("&lt;script&gt;evil(&#39;x&#39;)&lt;/script&gt;");

    await worker.shutdown();
    await w2.shutdown();
  });
});
