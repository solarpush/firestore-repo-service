/**
 * Comprehensive unit & integration tests for CRUD post-write lifecycle hooks:
 *   - afterCreate, afterUpdate, afterDelete, afterBatch
 *   - Critical point #1: diff recomputed AFTER rules.update (preWrite mutations)
 *   - Critical point #2: afterBatch invoked ONCE AFTER batch.commit(), plus sequential fallback
 *   - Critical point #3: optional changesNeeded (Partial<T>) follow-up patch & response doc
 *   - Critical point #4: awaited execution, error isolation (onHookError / logger), ALS actor inheritance & withActor
 */

import { plugin } from "bun";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { z } from "zod";

plugin({
  name: "raw-js-as-text-crud-hooks-test",
  setup(build) {
    build.onLoad({ filter: /\.raw\.js$/ }, (args) => ({
      contents: `export default ${JSON.stringify(
        readFileSync(args.path, "utf8"),
      )};`,
      loader: "js",
    }));
  },
});

const {
  applyEffects,
  applyMutations,
  computeDeepDiff,
  createAfterUpdateEffects,
  createBeforeCreateMutations,
  createBeforeUpdateMutations,
  createEffects,
  createMutations,
  createRepositoryConfig,
  createRepositoryMapping,
  createServers,
  withActor,
} = await import("../../src/index");
const { createCrudServer } = await import("../../src/servers/crud/index");
import type {
  CrudAfterBatchContext,
  CrudAfterCreateContext,
  CrudAfterDeleteContext,
  CrudAfterUpdateContext,
  CrudHookErrorContext,
  CrudHookName,
  EffectExecutionResult,
} from "../../src/servers/crud/index";

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const WorkshopSchema = z.object({
  docId: z.string(),
  title: z.string(),
  status: z.enum(["draft", "planPl", "published"]).default("draft"),
  publicationStatus: z
    .enum(["synced", "toRepublish"])
    .nullable()
    .optional(),
  eventCount: z.number().default(0),
  lastNote: z.string().nullable().optional(),
  notified: z.boolean().optional(),
});

const PreventionEventSchema = z.object({
  docId: z.string(),
  documentPath: z.string().optional(),
  workshopId: z.string(),
  title: z.string(),
  status: z
    .enum(["draft", "pending", "accepted", "planPl", "canceled"])
    .default("draft"),
  publicationStatus: z
    .enum(["synced", "toRepublish"])
    .nullable()
    .optional(),
  proId: z.string().nullable().optional(),
  computedTag: z.string().nullable().optional(),
});

type Workshop = z.infer<typeof WorkshopSchema>;
type PreventionEvent = z.infer<typeof PreventionEventSchema>;

// ---------------------------------------------------------------------------
// In-memory Firestore mock (supports root collections, subcollections with
// fixed transit segments, collectionGroup queries, batch.commit ordering,
// and write tracking)
// ---------------------------------------------------------------------------

function createMockDb(options?: {
  onBatchCommit?: () => void;
  failNextUpdateOnPath?: (path: string, data: Record<string, unknown>) => Error | null;
}) {
  const store = new Map<string, Record<string, unknown>>();
  let autoIdSeq = 0;
  let updateCallCount = 0;

  const makeSnap = (path: string) => {
    const id = path.split("/").pop()!;
    const val = store.get(path);
    return {
      id,
      exists: val !== undefined,
      ref: makeDocRef(path),
      data: () => (val ? structuredClone(val) : undefined),
    };
  };

  const makeDocRef = (path: string): any => {
    const id = path.split("/").pop()!;
    return {
      id,
      path,
      async get() {
        return makeSnap(path);
      },
      async set(data: Record<string, unknown>, opts?: { merge?: boolean }) {
        const existing = store.get(path);
        if (opts?.merge && existing) {
          store.set(path, { ...existing, ...structuredClone(data) });
        } else {
          store.set(path, structuredClone(data));
        }
      },
      async update(data: Record<string, unknown>) {
        updateCallCount++;
        const maybeErr = options?.failNextUpdateOnPath?.(path, data);
        if (maybeErr) throw maybeErr;
        const existing = store.get(path);
        if (!existing) {
          throw new Error(`Document not found at ${path}`);
        }
        store.set(path, { ...existing, ...structuredClone(data) });
      },
      async delete() {
        store.delete(path);
      },
      collection(subName: string) {
        return makeCollectionRef(`${path}/${subName}`);
      },
    };
  };

  const buildQuery = (
    matchFn: (path: string) => boolean,
    filters: Array<{ field: string; op: string; val: unknown }> = [],
    lim?: number,
  ): any => ({
    where(field: string, op: string, val: unknown) {
      return buildQuery(matchFn, [...filters, { field, op, val }], lim);
    },
    orderBy() {
      return buildQuery(matchFn, filters, lim);
    },
    limit(n: number) {
      return buildQuery(matchFn, filters, n);
    },
    async get() {
      let docs = Array.from(store.keys())
        .filter(matchFn)
        .map((k) => makeSnap(k));
      for (const f of filters) {
        docs = docs.filter((d) => {
          const v = (d.data() as Record<string, unknown> | undefined)?.[f.field];
          if (f.op === "==") return v === f.val;
          return true;
        });
      }
      if (lim !== undefined) docs = docs.slice(0, lim);
      return { docs, empty: docs.length === 0, size: docs.length };
    },
  });

  const makeCollectionRef = (colPath: string): any => {
    const prefix = `${colPath}/`;
    const matchDirect = (k: string) =>
      k.startsWith(prefix) && !k.slice(prefix.length).includes("/");
    const q = buildQuery(matchDirect);
    return {
      path: colPath,
      doc(id?: string) {
        const resolvedId = id ?? `auto_${++autoIdSeq}`;
        return makeDocRef(`${colPath}/${resolvedId}`);
      },
      async add(data: Record<string, unknown>) {
        const id = `auto_${++autoIdSeq}`;
        const ref = makeDocRef(`${colPath}/${id}`);
        await ref.set(data);
        return ref;
      },
      where: q.where,
      orderBy: q.orderBy,
      limit: q.limit,
      get: q.get,
    };
  };

  const db: any = {
    collection(name: string) {
      return makeCollectionRef(name);
    },
    collectionGroup(collectionId: string) {
      return buildQuery((k) => {
        const parts = k.split("/");
        return parts.length >= 2 && parts[parts.length - 2] === collectionId;
      });
    },
    doc(fullPath: string) {
      return makeDocRef(fullPath);
    },
    batch() {
      const ops: Array<() => Promise<void>> = [];
      return {
        set(ref: any, data: Record<string, unknown>, opts?: { merge?: boolean }) {
          ops.push(() => ref.set(data, opts));
        },
        update(ref: any, data: Record<string, unknown>) {
          ops.push(() => ref.update(data));
        },
        delete(ref: any) {
          ops.push(() => ref.delete());
        },
        async commit() {
          for (const fn of ops) await fn();
          options?.onBatchCommit?.();
        },
      };
    },
  };

  return {
    db,
    store,
    getUpdateCallCount: () => updateCallCount,
    resetUpdateCallCount: () => {
      updateCallCount = 0;
    },
  };
}

function makeInvoker(handler: (req: any, res: any) => Promise<void>) {
  return (
    method: string,
    url: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    new Promise<{
      status: number;
      headers: Record<string, string>;
      json: any;
      raw: string;
    }>((resolve, reject) => {
      const payload = body !== undefined ? JSON.stringify(body) : "";
      const req: any = new Readable({
        read() {
          if (payload) this.push(payload);
          this.push(null);
        },
      });
      req.method = method;
      req.url = url;
      req.headers = {
        host: "localhost",
        ...(payload
          ? {
              "content-type": "application/json",
              "content-length": String(Buffer.byteLength(payload)),
            }
          : {}),
        ...headers,
      };

      const resHeaders: Record<string, string> = {};
      const chunks: Buffer[] = [];
      const res: any = {
        statusCode: 200,
        setHeader(k: string, v: string | string[]) {
          resHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
        },
        getHeader(k: string) {
          return resHeaders[k.toLowerCase()];
        },
        removeHeader(k: string) {
          delete resHeaders[k.toLowerCase()];
        },
        writeHead(code: number, hdrs?: Record<string, string>) {
          this.statusCode = code;
          if (hdrs) {
            for (const [k, v] of Object.entries(hdrs)) {
              resHeaders[k.toLowerCase()] = String(v);
            }
          }
          return this;
        },
        write(chunk: any) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          return true;
        },
        end(chunk?: any) {
          if (chunk) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const raw = Buffer.concat(chunks).toString("utf8");
          let parsed: any = null;
          try {
            parsed = raw ? JSON.parse(raw) : null;
          } catch {
            parsed = raw;
          }
          resolve({
            status: this.statusCode,
            headers: resHeaders,
            json: parsed,
            raw,
          });
        },
        on() {
          return this;
        },
        once() {
          return this;
        },
        emit() {
          return false;
        },
      };

      Promise.resolve(handler(req, res)).catch(reject);
    });
}

function createRepos(db: any) {
  return createRepositoryMapping(() => db, {
    workshops: createRepositoryConfig(WorkshopSchema)({
      path: "workshops",
      isGroup: false,
      foreignKeys: ["docId"] as const,
      queryKeys: ["status"] as const,
      documentKey: "docId",
      history: { enabled: true },
    }),
    preventionEvents: createRepositoryConfig(PreventionEventSchema)({
      path: "prevention/prev_rules/prev_workshops/{workshopId}/prev_events",
      isGroup: true,
      foreignKeys: ["docId"] as const,
      queryKeys: ["workshopId", "status"] as const,
      documentKey: "docId",
      pathKey: "documentPath",
      history: { enabled: true },
    }),
  });
}

// ---------------------------------------------------------------------------
// 1. afterCreate
// ---------------------------------------------------------------------------

describe("CRUD Hooks — afterCreate", () => {
  test("awaits afterCreate on root & subcollection, receives full context, and applies changesNeeded", async () => {
    const { db, store, getUpdateCallCount, resetUpdateCallCount } =
      createMockDb();
    const repos = createRepos(db);
    const servers = createServers(repos);

    let rootHookCompleted = false;
    let capturedRootCtx: CrudAfterCreateContext<Workshop> | null = null;
    let capturedSubCtx: CrudAfterCreateContext<PreventionEvent> | null = null;

    const handler = servers.crud({
      basePath: "/api",
      middlewares: [
        async (c, next) => {
          c.set("user" as never, {
            uid: "u-creator",
            email: "creator@ex.com",
          } as never);
          await next();
        },
      ],
      repos: {
        workshops: {
          path: "workshops",
          hooks: {
            afterCreate: async (ctx) => {
              capturedRootCtx = ctx;
              // Simulate async work — must be awaited before HTTP response returns
              await new Promise((r) => setTimeout(r, 15));
              rootHookCompleted = true;
              if (ctx.doc.title === "WithPatch") {
                return {
                  notified: true,
                  lastNote: `created-by-${ctx.user.uid}`,
                  // undefined fields should be stripped safely
                  publicationStatus: undefined,
                };
              }
              return {}; // empty object must NOT trigger an extra update
            },
          },
        },
        preventionEvents: {
          path: "prevention/prev_rules/prev_workshops/{workshopId}/prev_events",
          hooks: {
            afterCreate: async (ctx) => {
              capturedSubCtx = ctx;
              return { computedTag: `${ctx.pathArgs[0]}:${ctx.id}` };
            },
          },
        },
      },
    });

    const invoke = makeInvoker(handler);

    // 1. Root create returning changesNeeded
    resetUpdateCallCount();
    const res1 = await invoke(
      "POST",
      "/api/workshops",
      { title: "WithPatch", status: "draft", eventCount: 0 },
      { "x-trace-id": "trace-42" },
    );

    expect(res1.status).toBe(201);
    expect(rootHookCompleted).toBe(true);
    expect(capturedRootCtx).not.toBeNull();
    expect(capturedRootCtx!.user.uid).toBe("u-creator");
    expect(capturedRootCtx!.pathArgs).toEqual([res1.json.data.docId]);
    expect(capturedRootCtx!.c.req.header("x-trace-id")).toBe("trace-42");
    // Patched fields persisted & returned in HTTP 201 response
    expect(res1.json.data.notified).toBe(true);
    expect(res1.json.data.lastNote).toBe("created-by-u-creator");
    expect(store.get(`workshops/${res1.json.data.docId}`)?.notified).toBe(true);

    // 2. Root create returning empty object -> no extra update after creation
    resetUpdateCallCount();
    const res2 = await invoke("POST", "/api/workshops", {
      title: "NoPatch",
      status: "draft",
      eventCount: 0,
    });
    expect(res2.status).toBe(201);
    // Note: collection.add() does 1 internal docRef.update({ docId }) on create
    expect(getUpdateCallCount()).toBe(1);
    expect(res2.json.data.notified).toBeUndefined();

    // 3. Subcollection with fixed transit segment ("prev_rules") -> pathArgs = [workshopId, docId]
    const res3 = await invoke("POST", "/api/preventionEvents", {
      workshopId: "w-99",
      title: "Session 1",
      status: "draft",
    });
    expect(res3.status).toBe(201);
    const evId = res3.json.data.docId;
    expect(capturedSubCtx).not.toBeNull();
    expect(capturedSubCtx!.id).toBe(evId);
    expect(capturedSubCtx!.pathArgs).toEqual(["w-99", evId]);
    expect(res3.json.data.computedTag).toBe(`w-99:${evId}`);
    expect(
      store.get(
        `prevention/prev_rules/prev_workshops/w-99/prev_events/${evId}`,
      )?.computedTag,
    ).toBe(`w-99:${evId}`);
  });
});

// ---------------------------------------------------------------------------
// 2. afterUpdate & Critical Point #1 (preWrite diff recomputation + changesNeeded)
// ---------------------------------------------------------------------------

describe("CRUD Hooks — afterUpdate & preWrite diff recomputation", () => {
  test("recomputes diff AFTER rules.update (preWrite) and passes finalDiff, body, before, after, pathArgs", async () => {
    const { db, store } = createMockDb();
    const repos = createRepos(db);

    store.set("prevention/prev_rules/prev_workshops/w1/prev_events/ev1", {
      docId: "ev1",
      documentPath: "prevention/prev_rules/prev_workshops/w1/prev_events/ev1",
      workshopId: "w1",
      title: "Atelier Equilibre",
      status: "pending",
      publicationStatus: "synced",
      proId: null,
      computedTag: null,
    });

    let ruleDiffSeen: any = null;
    let capturedCtx: CrudAfterUpdateContext<PreventionEvent> | null = null;
    const triggeredEffects: string[] = [];

    const handler = createCrudServer({
      basePath: "/api",
      middlewares: [
        async (c, next) => {
          c.set("user" as never, { uid: "admin-1", role: "admin" } as never);
          await next();
        },
      ],
      repos: {
        preventionEvents: {
          repo: repos.preventionEvents,
          path: "prevention/prev_rules/prev_workshops/{workshopId}/prev_events",
          rules: {
            update: async ({ body, diff, user }) => {
              ruleDiffSeen = structuredClone(diff);
              if ((user as any)?.role !== "admin") return "Admin only";
              // preWrite mutations: adding status & publicationStatus based on proId
              if (diff.changes.proId) {
                body.status = "accepted";
                body.publicationStatus = "toRepublish";
              }
              return true;
            },
          },
          hooks: {
            afterUpdate: async (ctx) => {
              capturedCtx = ctx;
              if (ctx.diff.changes.status === "accepted") {
                triggeredEffects.push("notify-accepted");
              }
              if (ctx.diff.changes.publicationStatus === "toRepublish") {
                triggeredEffects.push("queue-republish");
              }
              return { computedTag: `accepted-by-${ctx.after.proId}` };
            },
          },
        },
      },
    });

    const invoke = makeInvoker(handler);
    const res = await invoke("PATCH", "/api/preventionEvents/ev1", {
      proId: "pro-77",
    });

    expect(res.status).toBe(200);

    // Initial diff seen by rules.update only contained client-sent proId
    expect(ruleDiffSeen.changes).toEqual({ proId: "pro-77" });

    // Recomputed diff passed to afterUpdate MUST include preWrite mutations!
    expect(capturedCtx).not.toBeNull();
    expect(capturedCtx!.id).toBe("ev1");
    expect(capturedCtx!.pathArgs).toEqual(["w1", "ev1"]);
    expect(capturedCtx!.before.status).toBe("pending");
    expect(capturedCtx!.after.status).toBe("accepted");
    expect(capturedCtx!.after.publicationStatus).toBe("toRepublish");
    expect(capturedCtx!.body).toEqual({
      proId: "pro-77",
      status: "accepted",
      publicationStatus: "toRepublish",
    });
    expect(capturedCtx!.diff.changes).toEqual({
      proId: "pro-77",
      status: "accepted",
      publicationStatus: "toRepublish",
    });
    expect(capturedCtx!.diff.after.status).toBe("accepted");
    expect(capturedCtx!.diff.before.status).toBe("pending");

    // Side effects keyed on preWrite-mutated fields fired!
    expect(triggeredEffects).toEqual(["notify-accepted", "queue-republish"]);

    // changesNeeded returned by afterUpdate patched the doc & is reflected in HTTP response
    expect(res.json.data.computedTag).toBe("accepted-by-pro-77");
    expect(
      store.get("prevention/prev_rules/prev_workshops/w1/prev_events/ev1")
        ?.computedTag,
    ).toBe("accepted-by-pro-77");
  });

  test("does NOT call afterUpdate when rules.update rejects with 403", async () => {
    const { db, store } = createMockDb();
    const repos = createRepos(db);
    store.set("workshops/w1", {
      docId: "w1",
      title: "Locked",
      status: "published",
      eventCount: 0,
    });

    let hookCalled = false;
    const handler = createServers(repos).crud({
      basePath: "/api",
      repos: {
        workshops: {
          path: "workshops",
          rules: {
            update: () => "Cannot edit published workshop",
          },
          hooks: {
            afterUpdate: () => {
              hookCalled = true;
            },
          },
        },
      },
    });

    const res = await makeInvoker(handler)("PATCH", "/api/workshops/w1", {
      title: "Hacked",
    });
    expect(res.status).toBe(403);
    expect(hookCalled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. afterDelete
// ---------------------------------------------------------------------------

describe("CRUD Hooks — afterDelete", () => {
  test("calls afterDelete with pre-delete snapshot & pathArgs, skips on 403", async () => {
    const { db, store } = createMockDb();
    const repos = createRepos(db);

    store.set("prevention/prev_rules/prev_workshops/w2/prev_events/ev-del", {
      docId: "ev-del",
      documentPath:
        "prevention/prev_rules/prev_workshops/w2/prev_events/ev-del",
      workshopId: "w2",
      title: "To Delete",
      status: "draft",
    });
    store.set("workshops/w-keep", {
      docId: "w-keep",
      title: "Protected",
      status: "published",
      eventCount: 1,
    });

    let capturedDelete: CrudAfterDeleteContext<PreventionEvent> | null = null;
    let protectedDeleteCalled = false;

    const handler = createServers(repos).crud({
      basePath: "/api",
      middlewares: [
        async (c, next) => {
          c.set("user" as never, { uid: "mod-1" } as never);
          await next();
        },
      ],
      repos: {
        preventionEvents: {
          path: "prevention/prev_rules/prev_workshops/{workshopId}/prev_events",
          allowDelete: true,
          hooks: {
            afterDelete: async (ctx) => {
              capturedDelete = ctx;
            },
          },
        },
        workshops: {
          path: "workshops",
          allowDelete: true,
          rules: { delete: () => false },
          hooks: {
            afterDelete: () => {
              protectedDeleteCalled = true;
            },
          },
        },
      },
    });

    const invoke = makeInvoker(handler);

    const res1 = await invoke("DELETE", "/api/preventionEvents/ev-del");
    expect(res1.status).toBe(200);
    expect(res1.json.data).toEqual({ deleted: true });
    expect(
      store.has("prevention/prev_rules/prev_workshops/w2/prev_events/ev-del"),
    ).toBe(false);
    expect(capturedDelete).not.toBeNull();
    expect(capturedDelete!.id).toBe("ev-del");
    expect(capturedDelete!.pathArgs).toEqual(["w2", "ev-del"]);
    expect(capturedDelete!.doc.title).toBe("To Delete");
    expect(capturedDelete!.user.uid).toBe("mod-1");

    const res2 = await invoke("DELETE", "/api/workshops/w-keep");
    expect(res2.status).toBe(403);
    expect(protectedDeleteCalled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. afterBatch & Critical Point #2 (post-commit single invocation + fallback)
// ---------------------------------------------------------------------------

describe("CRUD Hooks — afterBatch & sequential fallback", () => {
  test("invokes afterBatch ONCE strictly AFTER batch.commit() with recomputed preWrite diffs, without firing unit hooks", async () => {
    const timeline: string[] = [];
    const { db, store } = createMockDb({
      onBatchCommit: () => timeline.push("batch.commit"),
    });
    const repos = createRepos(db);

    store.set("prevention/prev_rules/prev_workshops/w1/prev_events/e1", {
      docId: "e1",
      documentPath: "prevention/prev_rules/prev_workshops/w1/prev_events/e1",
      workshopId: "w1",
      title: "S1",
      status: "pending",
      proId: null,
    });
    store.set("prevention/prev_rules/prev_workshops/w1/prev_events/e2", {
      docId: "e2",
      documentPath: "prevention/prev_rules/prev_workshops/w1/prev_events/e2",
      workshopId: "w1",
      title: "S2",
      status: "pending",
      proId: null,
    });
    store.set("prevention/prev_rules/prev_workshops/w1/prev_events/e-old", {
      docId: "e-old",
      documentPath: "prevention/prev_rules/prev_workshops/w1/prev_events/e-old",
      workshopId: "w1",
      title: "Old",
      status: "draft",
      proId: null,
    });

    let afterBatchCalls = 0;
    let unitHooksCalled = 0;
    let capturedBatchCtx: CrudAfterBatchContext<PreventionEvent> | null = null;
    let dbCountSeenInHook = -1;

    const handler = createServers(repos).crud({
      basePath: "/api",
      middlewares: [
        async (c, next) => {
          c.set("user" as never, { uid: "batch-user" } as never);
          await next();
        },
      ],
      repos: {
        preventionEvents: {
          path: "prevention/prev_rules/prev_workshops/{workshopId}/prev_events",
          allowDelete: true,
          rules: {
            create: () => true,
            update: ({ body, diff }) => {
              // preWrite mutation inside batch
              if (diff.changes.proId) {
                body.status = "planPl";
              }
              return true;
            },
            delete: () => true,
          },
          hooks: {
            afterCreate: () => {
              unitHooksCalled++;
            },
            afterUpdate: () => {
              unitHooksCalled++;
            },
            afterDelete: () => {
              unitHooksCalled++;
            },
            afterBatch: async (ctx) => {
              timeline.push("afterBatch");
              afterBatchCalls++;
              capturedBatchCtx = ctx;
              // Query Firestore INSIDE afterBatch — must see committed state!
              const currentEvents = await repos.preventionEvents.query.by({
                where: [["workshopId", "==", "w1"]],
              });
              dbCountSeenInHook = currentEvents.length;
              // Verify updated statuses are already persisted in DB
              const e1InDb = currentEvents.find((e) => e.docId === "e1");
              expect(e1InDb?.status).toBe("planPl");
            },
          },
        },
      },
    });

    const res = await makeInvoker(handler)("POST", "/api/preventionEvents/batch", {
      operations: [
        {
          type: "create",
          data: { workshopId: "w1", title: "S3", status: "draft" },
        },
        { type: "update", id: "e1", data: { proId: "p1" } },
        { type: "update", id: "e2", data: { proId: "p2" } },
        { type: "delete", id: "e-old" },
      ],
    });

    expect(res.status).toBe(200);
    // Strictly AFTER batch.commit() and called ONCE
    expect(timeline).toEqual(["batch.commit", "afterBatch"]);
    expect(afterBatchCalls).toBe(1);
    expect(unitHooksCalled).toBe(0);
    // 2 existing updated + 1 created - 1 deleted = 3 docs in DB when afterBatch ran
    expect(dbCountSeenInHook).toBe(3);

    expect(capturedBatchCtx).not.toBeNull();
    expect(capturedBatchCtx!.user.uid).toBe("batch-user");
    expect(capturedBatchCtx!.created).toHaveLength(1);
    expect(capturedBatchCtx!.created[0]!.pathArgs[0]).toBe("w1");
    expect(capturedBatchCtx!.created[0]!.doc.title).toBe("S3");
    expect(capturedBatchCtx!.created[0]!.doc.docId).toBe(
      capturedBatchCtx!.created[0]!.id,
    );
    expect(capturedBatchCtx!.created[0]!.doc.documentPath).toBe(
      `prevention/prev_rules/prev_workshops/w1/prev_events/${capturedBatchCtx!.created[0]!.id}`,
    );

    expect(capturedBatchCtx!.updated).toHaveLength(2);
    expect(capturedBatchCtx!.updated[0]!.pathArgs).toEqual(["w1", "e1"]);
    expect(capturedBatchCtx!.updated[0]!.before.status).toBe("pending");
    expect(capturedBatchCtx!.updated[0]!.after.status).toBe("planPl");
    expect(capturedBatchCtx!.updated[0]!.diff.changes).toEqual({
      proId: "p1",
      status: "planPl",
    });
    expect(capturedBatchCtx!.updated[1]!.diff.changes).toEqual({
      proId: "p2",
      status: "planPl",
    });

    expect(capturedBatchCtx!.deleted).toHaveLength(1);
    expect(capturedBatchCtx!.deleted[0]!.id).toBe("e-old");
    expect(capturedBatchCtx!.deleted[0]!.pathArgs).toEqual(["w1", "e-old"]);
    expect(capturedBatchCtx!.deleted[0]!.doc.title).toBe("Old");
  });

  test("falls back sequentially to unit hooks (with changesNeeded & per-item error isolation) when afterBatch is omitted", async () => {
    const timeline: string[] = [];
    const { db, store } = createMockDb({
      onBatchCommit: () => timeline.push("batch.commit"),
    });
    const repos = createRepos(db);

    store.set("workshops/w1", {
      docId: "w1",
      title: "W1",
      status: "draft",
      eventCount: 0,
    });
    store.set("workshops/w2", {
      docId: "w2",
      title: "W2",
      status: "draft",
      eventCount: 0,
    });
    store.set("workshops/w-del", {
      docId: "w-del",
      title: "WDel",
      status: "draft",
      eventCount: 0,
    });

    const hookErrors: CrudHookErrorContext[] = [];

    const handler = createServers(repos).crud({
      basePath: "/api",
      onHookError: (errCtx) => {
        hookErrors.push(errCtx);
      },
      repos: {
        workshops: {
          path: "workshops",
          allowDelete: true,
          rules: {
            create: () => true,
            update: ({ body, diff }) => {
              if (diff.changes.title === "W2-new") {
                body.status = "planPl";
              }
              return true;
            },
            delete: () => true,
          },
          hooks: {
            afterCreate: async ({ id }) => {
              timeline.push(`afterCreate:${id}`);
              return { lastNote: "patched-on-batch-create" };
            },
            afterUpdate: async ({ id, diff }) => {
              timeline.push(`afterUpdate:${id}`);
              if (id === "w1") {
                throw new Error("boom-on-w1");
              }
              expect(diff.changes.status).toBe("planPl");
              return { lastNote: "patched-on-batch-update" };
            },
            afterDelete: async ({ id }) => {
              timeline.push(`afterDelete:${id}`);
            },
          },
        },
      },
    });

    const res = await makeInvoker(handler)("POST", "/api/workshops/batch", {
      operations: [
        { type: "create", data: { title: "W-new", status: "draft", eventCount: 0 } },
        { type: "update", id: "w1", data: { title: "W1-new" } },
        { type: "update", id: "w2", data: { title: "W2-new" } },
        { type: "delete", id: "w-del" },
      ],
    });

    expect(res.status).toBe(200);
    const createdId = res.json.data.results[0].id;

    // Order: batch.commit first, then unit hooks sequentially
    expect(timeline).toEqual([
      "batch.commit",
      `afterCreate:${createdId}`,
      "afterUpdate:w1",
      "afterUpdate:w2",
      "afterDelete:w-del",
    ]);

    // changesNeeded applied on batch fallback create & update
    expect(store.get(`workshops/${createdId}`)?.lastNote).toBe(
      "patched-on-batch-create",
    );
    expect(store.get("workshops/w2")?.lastNote).toBe("patched-on-batch-update");

    // Error on w1 reported via onHookError without blocking w2 or afterDelete
    expect(hookErrors).toHaveLength(1);
    expect(hookErrors[0]!.hook).toBe("afterUpdate");
    expect(hookErrors[0]!.id).toBe("w1");
    expect((hookErrors[0]!.error as Error).message).toBe("boom-on-w1");
  });

  test("does NOT call hooks on empty batch or rule-rejected batch", async () => {
    const { db, store } = createMockDb();
    const repos = createRepos(db);
    store.set("workshops/w1", {
      docId: "w1",
      title: "W1",
      status: "draft",
      eventCount: 0,
    });

    let afterBatchCalled = false;
    const handler = createServers(repos).crud({
      basePath: "/api",
      repos: {
        workshops: {
          path: "workshops",
          rules: { update: () => "Denied" },
          hooks: {
            afterBatch: () => {
              afterBatchCalled = true;
            },
          },
        },
      },
    });

    const invoke = makeInvoker(handler);

    // Empty batch
    const emptyRes = await invoke("POST", "/api/workshops/batch", {
      operations: [],
    });
    expect(emptyRes.status).toBe(200);
    expect(afterBatchCalled).toBe(false);

    // Rule-rejected batch
    const deniedRes = await invoke("POST", "/api/workshops/batch", {
      operations: [{ type: "update", id: "w1", data: { title: "Nope" } }],
    });
    expect(deniedRes.status).toBe(403);
    expect(afterBatchCalled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 5. Error Isolation & ALS Actor Inheritance (Critical Point #4)
// ---------------------------------------------------------------------------

describe("CRUD Hooks — Error Handling (onHookError / logger) & ALS actor inheritance", () => {
  test("catches hook errors AND secondary changesNeeded update errors without returning HTTP 500", async () => {
    let failSecondUpdate = false;
    const { db, store } = createMockDb({
      failNextUpdateOnPath: (_path, data) => {
        if (failSecondUpdate && data.lastNote === "fail-patch") {
          return new Error("firestore-secondary-patch-failed");
        }
        return null;
      },
    });
    const repos = createRepos(db);
    store.set("workshops/w1", {
      docId: "w1",
      title: "Before",
      status: "draft",
      eventCount: 0,
    });

    const reported: CrudHookErrorContext[] = [];
    const handler = createServers(repos).crud({
      basePath: "/api",
      middlewares: [
        async (c, next) => {
          c.set("user" as never, { uid: "u-err" } as never);
          await next();
        },
      ],
      onHookError: async (ctx) => {
        reported.push(ctx);
      },
      repos: {
        workshops: {
          path: "workshops",
          allowDelete: true,
          hooks: {
            afterCreate: async () => {
              throw new Error("create-hook-crash");
            },
            afterUpdate: async ({ after }) => {
              if (after.title === "TriggerHookThrow") {
                throw new Error("update-hook-crash");
              }
              return { lastNote: "fail-patch" };
            },
            afterDelete: async () => {
              throw new Error("delete-hook-crash");
            },
          },
        },
      },
    });

    const invoke = makeInvoker(handler);

    // 1. afterCreate throws -> still HTTP 201 with created doc
    const r1 = await invoke("POST", "/api/workshops", {
      title: "CreatedOK",
      status: "draft",
      eventCount: 0,
    });
    expect(r1.status).toBe(201);
    expect(r1.json.success).toBe(true);
    expect(r1.json.data.title).toBe("CreatedOK");

    // 2. afterUpdate throws -> still HTTP 200 with updated doc
    const r2 = await invoke("PATCH", "/api/workshops/w1", {
      title: "TriggerHookThrow",
    });
    expect(r2.status).toBe(200);
    expect(r2.json.data.title).toBe("TriggerHookThrow");

    // 3. changesNeeded secondary repo.update throws -> still HTTP 200 with primary updated doc
    failSecondUpdate = true;
    const r3 = await invoke("PATCH", "/api/workshops/w1", {
      title: "PrimarySucceeded",
    });
    expect(r3.status).toBe(200);
    expect(r3.json.data.title).toBe("PrimarySucceeded");

    // 4. afterDelete throws -> still HTTP 200 { deleted: true }
    const r4 = await invoke("DELETE", "/api/workshops/w1");
    expect(r4.status).toBe(200);
    expect(r4.json.data).toEqual({ deleted: true });

    expect(reported.map((r) => [r.hook, (r.error as Error).message])).toEqual([
      ["afterCreate", "create-hook-crash"],
      ["afterUpdate", "update-hook-crash"],
      ["afterUpdate", "firestore-secondary-patch-failed"],
      ["afterDelete", "delete-hook-crash"],
    ]);
    expect(reported[0]!.repoName).toBe("workshops");
    expect(reported[0]!.user?.uid).toBe("u-err");
  });

  test("falls back to HonoServer logger.error when onHookError is not provided", async () => {
    const { db, store } = createMockDb();
    const repos = createRepos(db);
    store.set("workshops/w1", {
      docId: "w1",
      title: "Before",
      status: "draft",
      eventCount: 0,
    });

    const loggedErrors: Array<{ err: unknown; meta: unknown }> = [];
    const customLogger = {
      info() {},
      warn() {},
      debug() {},
      error(err: unknown, meta?: unknown) {
        loggedErrors.push({ err, meta });
        return "corr-1";
      },
    };

    const handler = createServers(repos).crud({
      basePath: "/api",
      logger: customLogger,
      repos: {
        workshops: {
          path: "workshops",
          hooks: {
            afterUpdate: async () => {
              throw new Error("logged-via-hono-logger");
            },
          },
        },
      },
    });

    const res = await makeInvoker(handler)("PATCH", "/api/workshops/w1", {
      title: "After",
    });
    expect(res.status).toBe(200);
    expect(loggedErrors).toHaveLength(1);
    expect((loggedErrors[0]!.err as Error).message).toBe(
      "logged-via-hono-logger",
    );
    expect((loggedErrors[0]!.meta as any).hook).toBe("afterUpdate");
    expect((loggedErrors[0]!.meta as any).repoName).toBe("workshops");
    expect((loggedErrors[0]!.meta as any).id).toBe("w1");
  });

  test("preserves active ALS actor context during hooks and supports withActor override for system writes", async () => {
    const { db, store } = createMockDb();
    const repos = createRepos(db);

    store.set("workshops/w1", {
      docId: "w1",
      title: "Parent Workshop",
      status: "draft",
      eventCount: 1,
    });
    store.set("workshops/w-sys", {
      docId: "w-sys",
      title: "System Target",
      status: "draft",
      eventCount: 0,
    });
    store.set("prevention/prev_rules/prev_workshops/w1/prev_events/e1", {
      docId: "e1",
      documentPath: "prevention/prev_rules/prev_workshops/w1/prev_events/e1",
      workshopId: "w1",
      title: "Event 1",
      status: "draft",
    });

    const handler = createServers(repos).crud({
      basePath: "/api",
      middlewares: [
        async (c, next) => {
          c.set("user" as never, {
            uid: "http-user-99",
            email: "http99@ex.com",
          } as never);
          await next();
        },
      ],
      repos: {
        preventionEvents: {
          path: "prevention/prev_rules/prev_workshops/{workshopId}/prev_events",
          hooks: {
            afterUpdate: async ({ after }) => {
              // 1. Cascading write inherits HTTP actor automatically from ALS
              await repos.workshops.update(after.workshopId, {
                eventCount: 2,
              });

              // 2. Explicit withActor override marks write as "system"
              await withActor(
                { userId: "system", reason: "auto-recalc" },
                async () => {
                  await repos.workshops.update("w-sys", {
                    eventCount: 42,
                  });
                },
              );
            },
          },
        },
      },
    });

    const res = await makeInvoker(handler)(
      "PATCH",
      "/api/preventionEvents/e1",
      { status: "accepted" },
      { "x-history-reason": "user-accepted" },
    );
    expect(res.status).toBe(200);

    // Primary write captured HTTP actor
    expect(
      store.get("prevention/prev_rules/prev_workshops/w1/prev_events/e1")
        ?._historyMeta,
    ).toEqual({
      userId: "http-user-99",
      userEmail: "http99@ex.com",
      reason: "user-accepted",
      comment: null,
      extras: null,
    });

    // Cascading write in afterUpdate inherited HTTP actor automatically
    expect(store.get("workshops/w1")?.eventCount).toBe(2);
    expect(store.get("workshops/w1")?._historyMeta).toEqual({
      userId: "http-user-99",
      userEmail: "http99@ex.com",
      reason: "user-accepted",
      comment: null,
      extras: null,
    });

    // withActor override inside hook wrote system actor
    expect(store.get("workshops/w-sys")?.eventCount).toBe(42);
    expect(store.get("workshops/w-sys")?._historyMeta).toEqual({
      userId: "system",
      userEmail: null,
      reason: "auto-recalc",
      comment: null,
      extras: null,
    });
  });
});

// ---------------------------------------------------------------------------
// 6. Pre-write Mutations (`mutations.ts`) & Post-write Effects (`effects.ts`)
// ---------------------------------------------------------------------------

describe("CRUD Mutations & Effects Helpers + beforeCreate / beforeUpdate / onAfterError", () => {
  test("applyMutations runs field mutations, wildcard '*', respects operations filter, and supports bare functions & MutationRule", async () => {
    const order: string[] = [];
    const mutations = createMutations<PreventionEvent>({
      proId: [
        {
          description: "Set status to accepted on update when proId assigned",
          operations: ["update"],
          mutation: ({ body, diff }) => {
            order.push("proId:update");
            if (diff.changes.proId) {
              body.status = "accepted";
            }
          },
        },
        {
          description: "Default tag on create only",
          operations: ["create"],
          mutation: ({ body }) => {
            order.push("proId:create");
            body.computedTag = "assigned-at-create";
          },
        },
      ],
      "*": [
        ({ body, operation }) => {
          order.push(`wildcard:${operation}`);
          if (body.status === "accepted") {
            body.publicationStatus = "toRepublish";
          }
        },
      ],
    });

    // Create operation: only create-scoped & wildcard mutations run
    const createBody: Partial<PreventionEvent> = {
      workshopId: "w1",
      title: "New",
      proId: "p1",
    };
    const createDiff = computeDeepDiff(
      {} as PreventionEvent,
      createBody,
    );
    await applyMutations(createBody, null, createDiff, mutations, undefined, "create");
    expect(order).toEqual(["proId:create", "wildcard:create"]);
    expect(createBody.computedTag).toBe("assigned-at-create");
    expect(createBody.status).toBeUndefined();

    // Update operation: only update-scoped & wildcard mutations run
    order.length = 0;
    const existing: PreventionEvent = {
      docId: "e1",
      workshopId: "w1",
      title: "Old",
      status: "pending",
      proId: null,
    };
    const updateBody: Partial<PreventionEvent> = { proId: "p2" };
    const updateDiff = computeDeepDiff(existing, updateBody);
    await applyMutations(updateBody, existing, updateDiff, mutations, undefined, "update");
    expect(order).toEqual(["proId:update", "wildcard:update"]);
    expect(updateBody.status).toBe("accepted");
    expect(updateBody.publicationStatus).toBe("toRepublish");
  });

  test("applyEffects isolates per-rule errors, executes wildcard '*', and merges changesNeeded", async () => {
    interface Ctx {
      log: string[];
    }
    const effects = createEffects<PreventionEvent, Ctx>({
      status: [
        {
          description: "Failing notification effect",
          rule: ({ diff }) => diff.changes.status === "accepted",
          handler: async () => {
            throw new Error("smtp-down");
          },
        },
        {
          description: "Set computedTag when accepted",
          rule: ({ diff }) => diff.changes.status === "accepted",
          handler: async (ctx) => {
            ctx.log.push("tag-set");
            return { computedTag: "ok" };
          },
        },
        {
          description: "Skipped rule (predicate false)",
          rule: ({ diff }) => diff.changes.status === "canceled",
          handler: async (ctx) => {
            ctx.log.push("should-not-run");
          },
        },
      ],
      "*": [
        {
          description: "Wildcard always checks publicationStatus",
          rule: ({ diff }) => diff.after.publicationStatus === "toRepublish",
          handler: async (ctx) => {
            ctx.log.push("wildcard-republish");
            return { title: "Updated Title" };
          },
        },
      ],
    });

    const diff = computeDeepDiff(
      {
        docId: "e1",
        workshopId: "w1",
        title: "Old",
        status: "pending",
        publicationStatus: "synced",
      } as PreventionEvent,
      { status: "accepted", publicationStatus: "toRepublish" },
    );
    const ctx: Ctx = { log: [] };
    const res = await applyEffects(diff, effects, ctx, { uid: "u1" } as any);

    expect(res.hasErrors).toBe(true);
    expect(res.results).toHaveLength(4);
    expect(res.results[0]).toMatchObject({
      key: "status",
      description: "Failing notification effect",
      isCalled: true,
    });
    expect((res.results[0]!.error as Error).message).toBe("smtp-down");
    expect(res.results[1]).toEqual({
      key: "status",
      description: "Set computedTag when accepted",
      isCalled: true,
      error: null,
    });
    expect(res.results[2]).toEqual({
      key: "status",
      description: "Skipped rule (predicate false)",
      isCalled: false,
      error: null,
    });
    expect(res.results[3]).toEqual({
      key: "*",
      description: "Wildcard always checks publicationStatus",
      isCalled: true,
      error: null,
    });
    expect(ctx.log).toEqual(["tag-set", "wildcard-republish"]);
    expect(res.changesNeeded).toEqual({
      computedTag: "ok",
      title: "Updated Title",
    });
  });

  test("full pipeline: rules -> hooks.beforeCreate / hooks.beforeUpdate -> recomputed diff -> createAfterUpdateEffects -> changesNeeded & batch", async () => {
    const pipeline: string[] = [];
    const { db, store } = createMockDb({
      onBatchCommit: () => pipeline.push("batch.commit"),
    });
    const repos = createRepos(db);

    store.set("prevention/prev_rules/prev_workshops/w1/prev_events/ev1", {
      docId: "ev1",
      documentPath: "prevention/prev_rules/prev_workshops/w1/prev_events/ev1",
      workshopId: "w1",
      title: "Initial",
      status: "pending",
      publicationStatus: "synced",
      proId: null,
      computedTag: null,
    });

    const eventMutations = createMutations<PreventionEvent>({
      title: [
        {
          description: "Trim title on create and update",
          mutation: ({ body }) => {
            if (typeof body.title === "string") {
              body.title = body.title.trim();
            }
          },
        },
      ],
      proId: [
        {
          description: "Auto-accept when proId is set",
          operations: ["update"],
          mutation: ({ body, diff }) => {
            pipeline.push("beforeUpdate:proId");
            if (diff.changes.proId) {
              body.status = "accepted";
              body.publicationStatus = "toRepublish";
            }
          },
        },
      ],
      "*": [
        {
          description: "Default computedTag on create",
          operations: ["create"],
          mutation: ({ body }) => {
            pipeline.push("beforeCreate:*");
            body.computedTag = `auto:${body.title}`;
          },
        },
      ],
    });

    interface EffectCtx {
      diff: CrudAfterUpdateContext<PreventionEvent>["diff"];
      after: PreventionEvent;
    }

    const ruleErrors: EffectExecutionResult[] = [];
    const eventEffects = createEffects<PreventionEvent, EffectCtx>({
      status: [
        {
          description: "Trigger on preWrite-mutated status === accepted",
          rule: ({ diff }) => diff.changes.status === "accepted",
          handler: async ({ after }) => {
            pipeline.push("afterUpdate:effect:status");
            return { computedTag: `effect-accepted:${after.proId}` };
          },
        },
        {
          description: "Non-fatal failing effect reported to onRuleError",
          rule: ({ diff }) => diff.changes.status === "accepted",
          handler: async () => {
            throw new Error("slack-timeout");
          },
        },
      ],
      "*": [
        {
          description: "Wildcard side effect",
          rule: ({ diff }) => diff.changes.publicationStatus === "toRepublish",
          handler: async () => {
            pipeline.push("afterUpdate:effect:*");
          },
        },
      ],
    });

    const handler = createServers(repos).crud({
      basePath: "/api",
      middlewares: [
        async (c, next) => {
          c.set("user" as never, { uid: "u-pipe" } as never);
          await next();
        },
      ],
      repos: {
        preventionEvents: {
          path: "prevention/prev_rules/prev_workshops/{workshopId}/prev_events",
          fieldsConfig: {
            workshopId: ["create"],
            title: ["create", "mutable"],
            status: ["create", "mutable"],
            proId: ["mutable"],
          },
          rules: {
            create: () => {
              pipeline.push("rules.create");
              return true;
            },
            update: () => {
              pipeline.push("rules.update");
              return true;
            },
          },
          hooks: {
            beforeCreate: createBeforeCreateMutations(eventMutations),
            beforeUpdate: createBeforeUpdateMutations(eventMutations),
            afterUpdate: createAfterUpdateEffects(
              eventEffects,
              (ctx) => ({ diff: ctx.diff, after: ctx.after }),
              {
                onRuleError: (r) => {
                  ruleErrors.push(r);
                },
              },
            ),
          },
        },
      },
    });

    const invoke = makeInvoker(handler);

    // 1. POST create -> beforeCreate trims title AND injects computedTag (even though not in createFields)
    const createRes = await invoke("POST", "/api/preventionEvents", {
      workshopId: "w1",
      title: "  Atelier Zen  ",
      status: "draft",
    });
    expect(createRes.status).toBe(201);
    expect(createRes.json.data.title).toBe("Atelier Zen");
    expect(createRes.json.data.computedTag).toBe("auto:Atelier Zen");

    // 2. PATCH update -> rules.update -> beforeUpdate mutates status/publicationStatus -> recomputed diff -> createAfterUpdateEffects fires & patches computedTag!
    pipeline.length = 0;
    const updateRes = await invoke("PATCH", "/api/preventionEvents/ev1", {
      proId: "pro-88",
    });
    expect(updateRes.status).toBe(200);
    expect(pipeline).toEqual([
      "rules.update",
      "beforeUpdate:proId",
      "afterUpdate:effect:status",
      "afterUpdate:effect:*",
    ]);
    expect(updateRes.json.data.status).toBe("accepted");
    expect(updateRes.json.data.publicationStatus).toBe("toRepublish");
    expect(updateRes.json.data.computedTag).toBe("effect-accepted:pro-88");
    expect(ruleErrors).toHaveLength(1);
    expect((ruleErrors[0]!.error as Error).message).toBe("slack-timeout");

    // 3. POST batch -> beforeCreate & beforeUpdate run before batch.commit(), then fallback afterUpdate sees recomputed diff!
    store.set("prevention/prev_rules/prev_workshops/w1/prev_events/ev2", {
      docId: "ev2",
      documentPath: "prevention/prev_rules/prev_workshops/w1/prev_events/ev2",
      workshopId: "w1",
      title: "Batch Target",
      status: "pending",
      publicationStatus: "synced",
      proId: null,
      computedTag: null,
    });
    pipeline.length = 0;
    const batchRes = await invoke("POST", "/api/preventionEvents/batch", {
      operations: [
        {
          type: "create",
          data: { workshopId: "w1", title: "  Batch New  ", status: "draft" },
        },
        { type: "update", id: "ev2", data: { proId: "pro-batch" } },
      ],
    });
    expect(batchRes.status).toBe(200);
    const createdBatchId = batchRes.json.data.results[0].id;
    expect(
      store.get(
        `prevention/prev_rules/prev_workshops/w1/prev_events/${createdBatchId}`,
      ),
    ).toMatchObject({
      title: "Batch New",
      computedTag: "auto:Batch New",
    });
    expect(
      store.get("prevention/prev_rules/prev_workshops/w1/prev_events/ev2"),
    ).toMatchObject({
      status: "accepted",
      publicationStatus: "toRepublish",
      computedTag: "effect-accepted:pro-batch",
    });
    expect(pipeline).toEqual([
      "rules.create",
      "beforeCreate:*",
      "rules.update",
      "beforeUpdate:proId",
      "batch.commit",
      "afterUpdate:effect:status",
      "afterUpdate:effect:*",
    ]);
  });

  test("hooks.onAfterError captures per-repo hook errors (standalone and alongside server onHookError)", async () => {
    const { db, store } = createMockDb();
    const repos = createRepos(db);
    store.set("workshops/w1", {
      docId: "w1",
      title: "Start",
      status: "draft",
      eventCount: 0,
    });

    const repoErrors: Array<{ phase: CrudHookName; msg: string }> = [];
    const serverErrors: Array<{ hook: CrudHookName; msg: string }> = [];

    const handler = createServers(repos).crud({
      basePath: "/api",
      onHookError: (ctx) => {
        serverErrors.push({
          hook: ctx.hook,
          msg: (ctx.error as Error).message,
        });
      },
      repos: {
        workshops: {
          path: "workshops",
          hooks: {
            afterUpdate: async () => {
              throw new Error("repo-after-update-boom");
            },
            afterBatch: async () => {
              throw new Error("repo-after-batch-boom");
            },
            onAfterError: (err, phase) => {
              repoErrors.push({ phase, msg: (err as Error).message });
            },
          },
        },
      },
    });

    const invoke = makeInvoker(handler);

    const r1 = await invoke("PATCH", "/api/workshops/w1", { title: "Next" });
    expect(r1.status).toBe(200);

    const r2 = await invoke("POST", "/api/workshops/batch", {
      operations: [{ type: "update", id: "w1", data: { title: "BatchNext" } }],
    });
    expect(r2.status).toBe(200);

    expect(repoErrors).toEqual([
      { phase: "afterUpdate", msg: "repo-after-update-boom" },
      { phase: "afterBatch", msg: "repo-after-batch-boom" },
    ]);
    expect(serverErrors).toEqual([
      { hook: "afterUpdate", msg: "repo-after-update-boom" },
      { hook: "afterBatch", msg: "repo-after-batch-boom" },
    ]);
  });
});
