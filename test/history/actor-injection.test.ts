/**
 * Unit & integration tests for automatic ALS actor injection via configurable
 * history shadow fields (`_historyMeta` by default), automatic `stripOnRead`,
 * HonoServer / CRUD anti-spoofing + CORS, history triggers, and sync exclusion.
 */

import { plugin } from "bun";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { z } from "zod";

plugin({
  name: "raw-js-as-text-actor-injection-test",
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
  createRepositoryConfig,
  createRepositoryMapping,
  buildRepositoryRelations,
  createServers,
  createActorResolver,
  defaultActorResolver,
  getCurrentActor,
  setRequestActorMeta,
  withActor,
  DEFAULT_HISTORY_SHADOW_KEY,
} = await import("../../src/index");
const { createHistoryTriggers } = await import("../../src/history/triggers");
const { extractMeta, metaFieldsOf } = await import("../../src/history/write");
const { computeDiff } = await import("../../src/history/diff");
const { createSyncTriggers } = await import("../../src/sync/triggers");
const { HonoServer, createApiRegistry, createServices, UseCase } = await import(
  "../../src/servers/hono/index"
);
const { createCrudServer } = await import("../../src/servers/crud/index");

// ---------------------------------------------------------------------------
// In-memory Firestore mock (supports merge, update, batch, transaction, bulk,
// queries, pagination, and subcollections)
// ---------------------------------------------------------------------------

function deepMerge(
  target: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...target };
  for (const [k, v] of Object.entries(patch)) {
    if (
      v !== null &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      !(v instanceof Date) &&
      out[k] !== null &&
      typeof out[k] === "object" &&
      !Array.isArray(out[k]) &&
      !(out[k] instanceof Date)
    ) {
      out[k] = deepMerge(
        out[k] as Record<string, unknown>,
        v as Record<string, unknown>,
      );
    } else {
      out[k] = v;
    }
  }
  return out;
}

function createMockDb() {
  const store = new Map<string, Record<string, unknown>>();
  let autoIdSeq = 0;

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
          store.set(path, deepMerge(existing, structuredClone(data)));
        } else {
          store.set(path, structuredClone(data));
        }
      },
      async update(data: Record<string, unknown>) {
        const existing = store.get(path) ?? {};
        // Firestore update() replaces top-level fields atomically (unlike merge: true)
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
    colPath: string,
    filters: Array<{ field: string; op: string; val: unknown }> = [],
    lim?: number,
  ): any => ({
    path: colPath,
    where(field: string, op: string, val: unknown) {
      return buildQuery(colPath, [...filters, { field, op, val }], lim);
    },
    orderBy() {
      return buildQuery(colPath, filters, lim);
    },
    limit(n: number) {
      return buildQuery(colPath, filters, n);
    },
    startAfter() {
      return buildQuery(colPath, filters, lim);
    },
    endBefore() {
      return buildQuery(colPath, filters, lim);
    },
    select() {
      return buildQuery(colPath, filters, lim);
    },
    async get() {
      const prefix = `${colPath}/`;
      let docs = Array.from(store.entries())
        .filter(([k]) => {
          if (!k.startsWith(prefix)) return false;
          const rest = k.slice(prefix.length);
          return !rest.includes("/");
        })
        .map(([k]) => makeSnap(k));

      for (const f of filters) {
        docs = docs.filter((d) => {
          const v = (d.data() as Record<string, unknown> | undefined)?.[
            f.field
          ];
          if (f.op === "==") return v === f.val;
          if (f.op === "in" && Array.isArray(f.val)) return f.val.includes(v);
          return true;
        });
      }
      if (lim !== undefined) docs = docs.slice(0, lim);

      return {
        empty: docs.length === 0,
        size: docs.length,
        docs,
        forEach(cb: (d: any) => void) {
          docs.forEach(cb);
        },
      };
    },
    onSnapshot(onNext: (snap: any) => void) {
      void this.get().then(onNext);
      return () => {};
    },
  });

  const makeCollectionRef = (colPath: string): any => {
    const q = buildQuery(colPath);
    return {
      ...q,
      doc(docId?: string) {
        const id = docId ?? `auto_${++autoIdSeq}`;
        return makeDocRef(`${colPath}/${id}`);
      },
      async add(data: Record<string, unknown>) {
        const id = `auto_${++autoIdSeq}`;
        const ref = makeDocRef(`${colPath}/${id}`);
        await ref.set(data);
        return ref;
      },
    };
  };

  const db: any = {
    collection(path: string) {
      return makeCollectionRef(path);
    },
    collectionGroup(id: string) {
      return buildQuery(id);
    },
    doc(path: string) {
      return makeDocRef(path);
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
          for (const op of ops) await op();
        },
      };
    },
    async runTransaction<R>(fn: (tx: any) => Promise<R>): Promise<R> {
      const ops: Array<() => Promise<void>> = [];
      const rawTx = {
        get: (ref: any) => ref.get(),
        set(ref: any, data: Record<string, unknown>, opts?: { merge?: boolean }) {
          ops.push(() => ref.set(data, opts));
        },
        update(ref: any, data: Record<string, unknown>) {
          ops.push(() => ref.update(data));
        },
        delete(ref: any) {
          ops.push(() => ref.delete());
        },
      };
      const result = await fn(rawTx);
      for (const op of ops) await op();
      return result;
    },
    bulkWriter() {
      const ops: Array<() => Promise<void>> = [];
      return {
        onWriteError() {},
        onWriteResult() {},
        set(ref: any, data: Record<string, unknown>, opts?: { merge?: boolean }) {
          ops.push(() => ref.set(data, opts));
        },
        update(ref: any, data: Record<string, unknown>) {
          ops.push(() => ref.update(data));
        },
        delete(ref: any) {
          ops.push(() => ref.delete());
        },
        async close() {
          for (const op of ops) await op();
        },
      };
    },
  };

  return { db, store };
}

const WorkshopSchema = z.object({
  docId: z.string(),
  title: z.string(),
  status: z.string(),
  createdAt: z.any().optional(),
  updatedAt: z.any().optional(),
  documentPath: z.string().optional(),
});

// ---------------------------------------------------------------------------
// 1. Actor context & configurable resolver
// ---------------------------------------------------------------------------

describe("Actor context (ALS) & configurable resolver", () => {
  test("withActor & setRequestActorMeta isolate concurrent async scopes", async () => {
    expect(getCurrentActor()).toBeNull();
    expect(setRequestActorMeta({ reason: "outside" })).toBe(false);

    const [a, b] = await Promise.all([
      withActor({ userId: "u1", userEmail: "a@test.com" }, async () => {
        await Bun.sleep(15);
        expect(setRequestActorMeta({ reason: "reason-A", extras: { step: 1 } })).toBe(true);
        setRequestActorMeta({ extras: { step2: 2 } });
        return getCurrentActor();
      }),
      withActor({ userId: "u2", userEmail: "b@test.com" }, async () => {
        await Bun.sleep(5);
        setRequestActorMeta({ comment: "comment-B" });
        return getCurrentActor();
      }),
    ]);

    expect(a).toEqual({
      userId: "u1",
      userEmail: "a@test.com",
      reason: "reason-A",
      extras: { step: 1, step2: 2 },
    });
    expect(b).toEqual({
      userId: "u2",
      userEmail: "b@test.com",
      comment: "comment-B",
    });
    expect(getCurrentActor()).toBeNull();
  });

  test("defaultActorResolver supports user, docsUser, uid/id/sub and headers", () => {
    const fakeCtx = (
      vars: Record<string, unknown>,
      headers: Record<string, string> = {},
    ) =>
      ({
        get: (k: string) => vars[k],
        req: { header: (h: string) => headers[h.toLowerCase()] },
      }) as any;

    expect(
      defaultActorResolver(
        fakeCtx(
          { user: { uid: "fb-1", email: "alice@ex.com" } },
          {
            "x-history-reason": "price-update",
            "x-history-comment": "Approved",
          },
        ),
      ),
    ).toEqual({
      userId: "fb-1",
      userEmail: "alice@ex.com",
      reason: "price-update",
      comment: "Approved",
    });

    expect(
      defaultActorResolver(fakeCtx({ docsUser: { sub: "sub-9", email: "doc@ex.com" } })),
    ).toEqual({
      userId: "sub-9",
      userEmail: "doc@ex.com",
    });

    expect(defaultActorResolver(fakeCtx({}))).toBeNull();
  });

  test("createActorResolver supports nested dot-notation user fields, custom headers, and extras", () => {
    const resolver = createActorResolver({
      contextKeys: ["authUser"],
      userIdFields: ["docId", "baseUser.id"],
      userEmailFields: ["baseUser.email"],
      reasonHeader: "x-audit-reason",
      commentHeader: false,
      extras: (c, user) => ({
        ip: c.req.header("x-forwarded-for") ?? null,
        role: (user as any)?.role ?? null,
      }),
    });

    const c = {
      get: (k: string) =>
        k === "authUser"
          ? { baseUser: { id: "usr_42", email: "bob@ex.com" }, role: "admin" }
          : undefined,
      req: {
        header: (h: string) =>
          ({
            "x-audit-reason": "backoffice",
            "x-history-comment": "should-be-ignored",
            "x-forwarded-for": "10.0.0.1",
          })[h.toLowerCase()],
      },
    } as any;

    expect(resolver(c)).toEqual({
      userId: "usr_42",
      userEmail: "bob@ex.com",
      reason: "backoffice",
      extras: { ip: "10.0.0.1", role: "admin" },
    });
  });
});

// ---------------------------------------------------------------------------
// 2. Shadow injection across all write methods + automatic stripOnRead
// ---------------------------------------------------------------------------

describe("Shadow injection across write methods & automatic stripOnRead", () => {
  test("injects default _historyMeta on create/set/update/batch/tx/bulk and strips it automatically on read", async () => {
    const { db, store } = createMockDb();
    const repos = createRepositoryMapping(() => db, {
      workshops: createRepositoryConfig(WorkshopSchema)({
        path: "workshops",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: ["status"] as const,
        documentKey: "docId",
        createdKey: "createdAt",
        updatedKey: "updatedAt",
        pathKey: "documentPath",
        history: { enabled: true },
      }),
    });

    // 1. create() with auto-ID
    const created = await withActor(
      {
        userId: "alice",
        userEmail: "alice@ex.com",
        reason: "init",
        comment: "first",
        extras: { ticket: "T-1" },
      },
      () => repos.workshops.create({ title: "Yoga", status: "draft" }),
    );
    expect(DEFAULT_HISTORY_SHADOW_KEY in (created as any)).toBe(false);
    expect(store.get(`workshops/${created.docId}`)?._historyMeta).toEqual({
      userId: "alice",
      userEmail: "alice@ex.com",
      reason: "init",
      comment: "first",
      extras: { ticket: "T-1" },
    });

    // 2. get.byDocId, get.byList, query.by, query.byStatus, query.getAll, query.paginate, paginateAll strip shadow
    const byId = await repos.workshops.get.byDocId(created.docId);
    expect(byId).not.toBeNull();
    expect("_historyMeta" in (byId as any)).toBe(false);

    const byIdWithDoc = await repos.workshops.get.byDocId(created.docId, {
      returnDoc: true,
    });
    expect("_historyMeta" in (byIdWithDoc!.data as any)).toBe(false);
    // Raw DocumentSnapshot still has the stored Firestore shadow field
    expect((byIdWithDoc!.doc.data() as any)._historyMeta.userId).toBe("alice");

    const byList = await repos.workshops.get.byList("docId", [created.docId]);
    expect("_historyMeta" in (byList[0] as any)).toBe(false);

    const byStatus = await repos.workshops.query.byStatus("draft");
    expect("_historyMeta" in (byStatus[0] as any)).toBe(false);

    const byQuery = await repos.workshops.query.by({ where: [["status", "==", "draft"]] });
    expect("_historyMeta" in (byQuery[0] as any)).toBe(false);

    const allDocs = await repos.workshops.query.getAll();
    expect("_historyMeta" in (allDocs[0] as any)).toBe(false);

    const page = await repos.workshops.query.paginate({ pageSize: 10 });
    expect("_historyMeta" in (page.data[0] as any)).toBe(false);

    for await (const p of repos.workshops.query.paginateAll({ pageSize: 10 })) {
      expect("_historyMeta" in (p.data[0] as any)).toBe(false);
    }

    // 3. set(..., { merge: true }) outside ALS resets author/reason/comment/extras to null (no leakage!)
    const afterCronSet = await repos.workshops.set(created.docId, {
      status: "published",
    });
    expect("_historyMeta" in (afterCronSet as any)).toBe(false);
    expect(store.get(`workshops/${created.docId}`)?._historyMeta).toEqual({
      userId: null,
      userEmail: null,
      reason: null,
      comment: null,
      extras: null,
    });

    // 4. update() with new actor
    const updated = await withActor(
      { userId: "bob", userEmail: "bob@ex.com", reason: "rename" },
      () => repos.workshops.update(created.docId, { title: "Pilates" }),
    );
    expect("_historyMeta" in (updated as any)).toBe(false);
    expect(store.get(`workshops/${created.docId}`)?._historyMeta).toEqual({
      userId: "bob",
      userEmail: "bob@ex.com",
      reason: "rename",
      comment: null,
      extras: null,
    });

    // 5. batch.set & batch.update
    await withActor({ userId: "batch-user", userEmail: "batch@ex.com" }, async () => {
      const batch = repos.workshops.batch.create();
      batch.set("w-batch", { title: "Batch", status: "draft" });
      batch.update(created.docId, { status: "archived" });
      await batch.commit();
    });
    expect((store.get("workshops/w-batch")?._historyMeta as any)?.userId).toBe(
      "batch-user",
    );
    expect(
      (store.get(`workshops/${created.docId}`)?._historyMeta as any)?.userId,
    ).toBe("batch-user");

    // 6. transaction.get (strips shadow) + transaction.set + transaction.update
    const txRead = await withActor(
      { userId: "tx-user", userEmail: "tx@ex.com", comment: "atomic" },
      () =>
        repos.workshops.transaction.run(async (tx) => {
          const doc = await tx.get(created.docId);
          tx.set("w-tx", { title: "Tx", status: "draft" });
          tx.update(created.docId, { title: "TxUpdated" });
          return doc;
        }),
    );
    expect("_historyMeta" in (txRead as any)).toBe(false);
    expect(store.get("workshops/w-tx")?._historyMeta).toEqual({
      userId: "tx-user",
      userEmail: "tx@ex.com",
      reason: null,
      comment: "atomic",
      extras: null,
    });
    expect(
      (store.get(`workshops/${created.docId}`)?._historyMeta as any)?.userId,
    ).toBe("tx-user");

    // 7. bulk.set & bulk.update
    await withActor({ userId: "bulk-user", userEmail: "bulk@ex.com" }, async () => {
      await repos.workshops.bulk.set([
        { docRef: db.collection("workshops").doc("w-bulk"), data: { title: "Bulk", status: "draft" } },
      ]);
      await repos.workshops.bulk.update([
        { docRef: db.collection("workshops").doc("w-bulk"), data: { status: "live" } },
      ]);
    });
    expect(store.get("workshops/w-bulk")?._historyMeta).toEqual({
      userId: "bulk-user",
      userEmail: "bulk@ex.com",
      reason: null,
      comment: null,
      extras: null,
    });
  });

  test("supports custom shadow key, custom/disabled sub-fields, and fallbackActor", async () => {
    const { db, store } = createMockDb();
    const repos = createRepositoryMapping(() => db, {
      workshops: createRepositoryConfig(WorkshopSchema)({
        path: "workshops",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: [] as const,
        documentKey: "docId",
        history: {
          enabled: true,
          shadow: {
            key: "__audit",
            fields: {
              userId: "uid",
              userEmail: "mail",
              reason: "why",
              comment: false,
              extras: "ctx",
            },
          },
          fallbackActor: {
            userId: "system",
            userEmail: "system@acme.io",
          },
        },
      }),
    });

    // Outside ALS → fallbackActor written under custom __audit key & sub-fields
    const doc1 = await repos.workshops.create({
      docId: "w1",
      title: "Init",
      status: "draft",
    });
    expect("__audit" in (doc1 as any)).toBe(false);
    expect(store.get("workshops/w1")?.__audit).toEqual({
      uid: "system",
      mail: "system@acme.io",
      why: null,
      ctx: null,
    });
    expect("comment" in (store.get("workshops/w1")?.__audit as any)).toBe(false);

    // Inside ALS → custom sub-fields extracted back to unified HistoryMeta
    await withActor(
      {
        userId: "u-99",
        userEmail: "u99@acme.io",
        reason: "manual",
        comment: "disabled-field",
        extras: { origin: "api" },
      },
      () => repos.workshops.update("w1", { title: "Updated" }),
    );
    const rawAfter = store.get("workshops/w1")!;
    expect(rawAfter.__audit).toEqual({
      uid: "u-99",
      mail: "u99@acme.io",
      why: "manual",
      ctx: { origin: "api" },
    });

    const histCfg = (repos.workshops as any)._historyConfig;
    expect(metaFieldsOf(histCfg)).toEqual(["__audit"]);
    expect(extractMeta(rawAfter, histCfg)).toEqual({
      userId: "u-99",
      userEmail: "u99@acme.io",
      reason: "manual",
      extras: { origin: "api" },
    });
  });

  test("shadow string shorthand works & shadow: false / autoInjectMeta: false skip injection", async () => {
    const { db, store } = createMockDb();
    const repos = createRepositoryMapping(() => db, {
      shorthand: createRepositoryConfig(WorkshopSchema)({
        path: "shorthand",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: [] as const,
        documentKey: "docId",
        history: { enabled: true, shadow: "__meta" },
      }),
      noShadow: createRepositoryConfig(WorkshopSchema)({
        path: "noShadow",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: [] as const,
        documentKey: "docId",
        history: { enabled: true, shadow: false },
      }),
      noAuto: createRepositoryConfig(WorkshopSchema)({
        path: "noAuto",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: [] as const,
        documentKey: "docId",
        history: { enabled: true, autoInjectMeta: false },
      }),
    });

    await withActor({ userId: "u1" }, async () => {
      await repos.shorthand.create({ docId: "1", title: "A", status: "ok" });
      await repos.noShadow.create({ docId: "1", title: "A", status: "ok" });
      await repos.noAuto.create({ docId: "1", title: "A", status: "ok" });
    });

    expect((store.get("shorthand/1")?.__meta as any)?.userId).toBe("u1");
    expect("_historyMeta" in (store.get("noShadow/1") ?? {})).toBe(false);
    expect("_historyMeta" in (store.get("noAuto/1") ?? {})).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. History trigger integration (diff exclusion + meta extraction)
// ---------------------------------------------------------------------------

describe("History trigger with shadow field", () => {
  test("excludes shadow field from diff and extracts actor meta into v2 history doc", async () => {
    const { db, store } = createMockDb();
    const repos = createRepositoryMapping(() => db, {
      workshops: createRepositoryConfig(WorkshopSchema)({
        path: "workshops",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: [] as const,
        documentKey: "docId",
        createdKey: "createdAt",
        updatedKey: "updatedAt",
        history: { enabled: true },
      }),
    });

    let triggerHandler: any;
    createHistoryTriggers(repos, {
      deps: {
        onDocumentWritten: ((_path: any, handler: any) => {
          triggerHandler = handler;
          return handler;
        }) as any,
      },
    });

    // Write 1: create by Alice
    await withActor(
      { userId: "alice", userEmail: "alice@ex.com", reason: "creation" },
      () =>
        repos.workshops.create({
          docId: "w1",
          title: "Yoga",
          status: "draft",
        }),
    );
    const afterCreate = structuredClone(store.get("workshops/w1")!);
    const docRef = db.collection("workshops").doc("w1");

    await triggerHandler({
      params: { docId: "w1" },
      data: {
        before: { data: () => undefined, ref: docRef },
        after: { id: "w1", data: () => afterCreate, ref: docRef },
      },
    });

    // Write 2: shadow-only change (no business field changed) → NO history entry written!
    const onlyShadowChanged = {
      ...afterCreate,
      _historyMeta: {
        userId: "bob",
        userEmail: "bob@ex.com",
        reason: null,
        comment: null,
        extras: null,
      },
    };
    const diffShadowOnly = computeDiff(afterCreate, onlyShadowChanged, {
      metaFields: metaFieldsOf((repos.workshops as any)._historyConfig),
      systemKeys: ["docId", "createdAt", "updatedAt"],
    });
    expect(diffShadowOnly).toEqual({});

    await triggerHandler({
      params: { docId: "w1" },
      data: {
        before: { id: "w1", data: () => afterCreate, ref: docRef },
        after: { id: "w1", data: () => onlyShadowChanged, ref: docRef },
      },
    });

    // Write 3: real update by Bob
    await withActor(
      {
        userId: "bob",
        userEmail: "bob@ex.com",
        reason: "publish",
        comment: "ready",
        extras: { channel: "admin" },
      },
      () => repos.workshops.update("w1", { status: "published" }),
    );
    const afterUpdate = structuredClone(store.get("workshops/w1")!);
    await triggerHandler({
      params: { docId: "w1" },
      data: {
        before: { id: "w1", data: () => afterCreate, ref: docRef },
        after: { id: "w1", data: () => afterUpdate, ref: docRef },
      },
    });

    // Check written history entries under workshops/w1/history/*
    const historyDocs = Array.from(store.entries())
      .filter(([k]) => k.startsWith("workshops/w1/history/"))
      .map(([, v]) => v);

    expect(historyDocs).toHaveLength(2);
    const createEntry = historyDocs.find((d) => d.operation === "create")!;
    const updateEntry = historyDocs.find((d) => d.operation === "update")!;

    expect(createEntry.meta).toEqual({
      userId: "alice",
      userEmail: "alice@ex.com",
      reason: "creation",
      comment: null,
    });
    expect("_historyMeta" in (createEntry.changes as any)).toBe(false);

    expect(updateEntry.meta).toEqual({
      userId: "bob",
      userEmail: "bob@ex.com",
      reason: "publish",
      comment: "ready",
      extras: { channel: "admin" },
    });
    expect(Object.keys(updateEntry.changes as any)).toEqual(["status"]);
  });
});

// ---------------------------------------------------------------------------
// 4. HonoServer, ApiRegistry & CRUD Server end-to-end
// ---------------------------------------------------------------------------

describe("HonoServer, ApiRegistry & createCrudServer integration", () => {
  test("HonoServer mounts actor ALS before auth middleware and captures user lazily in UseCase", async () => {
    const { db, store } = createMockDb();
    const repos = createRepositoryMapping(() => db, {
      workshops: createRepositoryConfig(WorkshopSchema)({
        path: "workshops",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: [] as const,
        documentKey: "docId",
        history: { enabled: true },
      }),
    });

    const services = createServices({ repos: () => repos });

    const inputSchema = z.object({ title: z.string() });
    const outputSchema = z.object({ docId: z.string(), title: z.string() });

    class CreateWorkshopUseCase extends UseCase<
      typeof inputSchema,
      typeof outputSchema,
      typeof services
    > {
      static readonly input = inputSchema;
      static readonly output = outputSchema;

      async execute(input: z.infer<typeof inputSchema>) {
        setRequestActorMeta({ extras: { useCase: "CreateWorkshop" } });
        const doc = await this.services.repos.workshops.create({
          title: input.title,
          status: "draft",
        });
        return { docId: doc.docId, title: doc.title };
      }
    }

    const apis = createApiRegistry(
      {
        v1: {
          basePath: "/v1",
          middlewares: [
            async (c, next) => {
              // Auth middleware runs AFTER HonoServer's built-in ALS middleware!
              c.set("user" as never, {
                uid: "hono-user-1",
                email: "hono@ex.com",
              } as never);
              await next();
            },
          ],
        },
      },
      { services },
    );

    const route = apis.useCaseRoute(CreateWorkshopUseCase, {
      api: "v1",
      method: "post",
      path: "/workshops",
    });

    const server = apis.serverFor("v1", [route]);
    const res = await server.hono.request("/v1/workshops", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-history-reason": "from-header",
        "x-history-comment": "via-hono",
      },
      body: JSON.stringify({ title: "Dance" }),
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as { docId: string; title: string };
    expect(json.title).toBe("Dance");
    expect("_historyMeta" in json).toBe(false);

    expect(store.get(`workshops/${json.docId}`)?._historyMeta).toEqual({
      userId: "hono-user-1",
      userEmail: "hono@ex.com",
      reason: "from-header",
      comment: "via-hono",
      extras: { useCase: "CreateWorkshop" },
    });
  });

  test("createCrudServer captures actor, blocks spoofing of shadow key, hides from OpenAPI, and allows CORS headers", async () => {
    const { db, store } = createMockDb();
    const repos = createRepositoryMapping(() => db, {
      workshops: createRepositoryConfig(WorkshopSchema)({
        path: "workshops",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: ["status"] as const,
        documentKey: "docId",
        createdKey: "createdAt",
        updatedKey: "updatedAt",
        history: { enabled: true },
      }),
    });

    const servers = createServers(repos, {
      actorResolver: {
        userIdFields: ["uid"],
        userEmailFields: ["email"],
      },
    });

    // Also test direct createCrudServer with Hono auth middleware
    const crudHandler = createCrudServer({
      basePath: "/api",
      repos: {
        workshops: {
          repo: repos.workshops,
          path: "workshops",
          allowDelete: true,
        },
      },
      middlewares: [
        async (c, next) => {
          c.set("user" as never, {
            uid: "real-user",
            email: "real@ex.com",
          } as never);
          await next();
        },
      ],
    });

    // Keep TS check on createServers().crud accepting actorResolver
    const boundCrud = servers.crud({
      basePath: "/api",
      repos: { workshops: { path: "workshops" } },
    });
    expect(typeof boundCrud).toBe("function");

    // Verify OpenAPI hides _historyMeta
    const spec = crudHandler.spec();
    const createProps = (spec.components?.schemas as any)?.WorkshopCreate
      ?.properties;
    expect(createProps?._historyMeta).toBeUndefined();

    // Helper to invoke the nodeHandler (req, res) via a real Node-compatible mock
    const invoke = (
      method: string,
      url: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) =>
      new Promise<{ status: number; headers: Record<string, string>; body: string }>(
        (resolve, reject) => {
          const { Readable } = require("node:stream");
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
              resolve({
                status: this.statusCode,
                headers: resHeaders,
                body: Buffer.concat(chunks).toString("utf8"),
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

          Promise.resolve(crudHandler(req, res)).catch(reject);
        },
      );

    // 1. CORS OPTIONS allows X-History-Reason and X-History-Comment
    const optRes = await invoke("OPTIONS", "/api/workshops");
    expect(optRes.status).toBe(204);
    expect(optRes.headers["access-control-allow-headers"]).toContain(
      "X-History-Reason",
    );
    expect(optRes.headers["access-control-allow-headers"]).toContain(
      "X-History-Comment",
    );

    // 2. POST create with spoofing attempt in body
    const postRes = await invoke(
      "POST",
      "/api/workshops",
      {
        title: "Painting",
        status: "draft",
        _historyMeta: { userId: "spoofed", userEmail: "evil@ex.com" },
        "_historyMeta.userId": "spoofed-dot",
      },
      { "x-history-reason": "crud-create" },
    );
    expect(postRes.status).toBe(201);
    const postJson = JSON.parse(postRes.body);
    const docId = postJson.data.docId;
    expect("_historyMeta" in postJson.data).toBe(false);
    expect(store.get(`workshops/${docId}`)?._historyMeta).toEqual({
      userId: "real-user",
      userEmail: "real@ex.com",
      reason: "crud-create",
      comment: null,
      extras: null,
    });

    // 3. PATCH update with spoofing attempt in body
    const patchRes = await invoke(
      "PATCH",
      `/api/workshops/${docId}`,
      {
        status: "published",
        _historyMeta: { userId: "spoofed" },
      },
      { "x-history-comment": "crud-patch" },
    );
    expect(patchRes.status).toBe(200);
    const patchJson = JSON.parse(patchRes.body);
    expect("_historyMeta" in patchJson.data).toBe(false);
    expect(store.get(`workshops/${docId}`)?._historyMeta).toEqual({
      userId: "real-user",
      userEmail: "real@ex.com",
      reason: null,
      comment: "crud-patch",
      extras: null,
    });

    // 4. POST /batch captures actor on batch.set & batch.update
    const batchRes = await invoke(
      "POST",
      "/api/workshops/batch",
      {
        operations: [
          {
            type: "create",
            data: {
              docId: "batch-doc-1",
              title: "BatchCreated",
              status: "draft",
              _historyMeta: { userId: "spoofed" },
            },
          },
          {
            type: "update",
            id: docId,
            data: { title: "BatchUpdated" },
          },
        ],
      },
      { "x-history-reason": "crud-batch" },
    );
    expect(batchRes.status).toBe(200);
    expect(store.get("workshops/batch-doc-1")?._historyMeta).toEqual({
      userId: "real-user",
      userEmail: "real@ex.com",
      reason: "crud-batch",
      comment: null,
      extras: null,
    });
    expect(store.get(`workshops/${docId}`)?._historyMeta).toEqual({
      userId: "real-user",
      userEmail: "real@ex.com",
      reason: "crud-batch",
      comment: null,
      extras: null,
    });
  });
});

// ---------------------------------------------------------------------------
// 5. Sync auto-exclusion of shadow field (default & custom)
// ---------------------------------------------------------------------------

describe("Sync auto-exclusion of history shadow field", () => {
  test("createSyncTriggers excludes _historyMeta and custom shadow keys automatically", async () => {
    const { db } = createMockDb();
    const repos = createRepositoryMapping(() => db, {
      workshops: createRepositoryConfig(WorkshopSchema)({
        path: "workshops",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: [] as const,
        documentKey: "docId",
        history: { enabled: true },
      }),
      customShadow: createRepositoryConfig(WorkshopSchema)({
        path: "customShadow",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: [] as const,
        documentKey: "docId",
        history: { enabled: true, shadow: "__audit" },
      }),
    });

    const handlers: Record<string, any> = {};
    const published: Array<{ topic: string; event: any }> = [];

    createSyncTriggers(repos, {
      deps: {
        firestoreTriggers: {
          onDocumentWritten: ((pathOrOpts: any, handler: any) => {
            const p = typeof pathOrOpts === "string" ? pathOrOpts : pathOrOpts.document;
            handlers[p] = handler;
            return handler;
          }) as any,
        },
        pubsub: {
          topic: (topic: string) => ({
            publishMessage: async ({ json }: { json: any }) => {
              published.push({ topic, event: json });
            },
          }),
        } as any,
      },
    });

    // Trigger CREATE on workshops (with _historyMeta)
    await handlers["workshops/{docId}"]({
      data: {
        before: { exists: false, data: () => undefined },
        after: {
          exists: true,
          id: "w1",
          data: () => ({
            docId: "w1",
            title: "Yoga",
            status: "draft",
            _historyMeta: { userId: "alice", userEmail: "alice@ex.com" },
          }),
        },
      },
    });

    // Trigger UPDATE on customShadow (with __audit)
    await handlers["customShadow/{docId}"]({
      data: {
        before: { exists: true, id: "c1", data: () => ({ docId: "c1", title: "Old" }) },
        after: {
          exists: true,
          id: "c1",
          data: () => ({
            docId: "c1",
            title: "New",
            status: "live",
            __audit: { userId: "bob" },
          }),
        },
      },
    });

    expect(published).toHaveLength(2);
    expect(published[0]!.event.data).toEqual({
      docId: "w1",
      title: "Yoga",
      status: "draft",
    });
    expect("_historyMeta" in published[0]!.event.data).toBe(false);

    expect(published[1]!.event.data).toEqual({
      docId: "c1",
      title: "New",
      status: "live",
    });
    expect("__audit" in published[1]!.event.data).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 6. Custom history actions (operation: "custom" + recordCustom)
// ---------------------------------------------------------------------------

describe('Custom history entries (operation: "custom" & recordCustom)', () => {
  test("recordCustom writes custom entry with ALS actor, supports list() & byOperation('custom'), and omits undefined keys", async () => {
    const { db, store } = createMockDb();
    const repos = createRepositoryMapping(() => db, {
      workshops: createRepositoryConfig(WorkshopSchema)({
        path: "workshops",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: [] as const,
        documentKey: "docId",
        history: {
          enabled: true,
          fallbackActor: { userId: "system", userEmail: "system@acme.io" },
        },
      }),
    });

    // 1. Inside ALS (withActor) — full payload
    const entry1 = await withActor(
      {
        userId: "alice",
        userEmail: "alice@acme.io",
        reason: "manual-action",
        extras: { origin: "backoffice" },
      },
      () =>
        repos.workshops.history!.recordCustom("w-1", {
          key: "invoice_create_manually",
          title: "Création de la facture",
          description: "Facture #F-2026-042 créée manuellement",
          data: { invoiceId: "inv_42", amount: 150 },
        }),
    );

    expect(entry1).not.toBeNull();
    expect(entry1!.operation).toBe("custom");
    expect(entry1!.historyToObjectId).toBe("w-1");
    expect(entry1!.changes).toEqual({});
    expect(entry1!.meta).toEqual({
      userId: "alice",
      userEmail: "alice@acme.io",
      reason: "manual-action",
      extras: { origin: "backoffice" },
    });
    expect(entry1!.custom).toEqual({
      title: "Création de la facture",
      description: "Facture #F-2026-042 créée manuellement",
      key: "invoice_create_manually",
      display: true,
      data: { invoiceId: "inv_42", amount: 150 },
    });

    // 2. Outside ALS — minimal payload uses fallbackActor, display: false, and has NO undefined properties in Firestore
    const entry2 = await repos.workshops.history!.recordCustom("w-1", {
      title: "Synchronisation interne",
      display: false,
    });

    expect(entry2).not.toBeNull();
    expect(entry2!.meta).toEqual({
      userId: "system",
      userEmail: "system@acme.io",
    });
    expect(entry2!.custom).toEqual({
      title: "Synchronisation interne",
      display: false,
    });
    const storedEntry2 = store.get(
      `workshops/w-1/history/${entry2!.historyDocId}`,
    )!;
    expect("description" in (storedEntry2.custom as any)).toBe(false);
    expect("key" in (storedEntry2.custom as any)).toBe(false);
    expect("data" in (storedEntry2.custom as any)).toBe(false);

    // 3. Also record a regular update entry to verify filtering with byOperation("custom")
    await repos.workshops.history!.recordManual("w-1", {
      operation: "update",
      before: { docId: "w-1", title: "A", status: "draft" },
      after: { docId: "w-1", title: "B", status: "draft" },
    });

    const allEntries = await repos.workshops.history!.list("w-1");
    expect(allEntries).toHaveLength(3);

    const customEntries = await repos.workshops.history!.byOperation(
      "w-1",
      "custom",
    );
    expect(customEntries).toHaveLength(2);
    expect(customEntries.map((e) => e.custom?.title).sort()).toEqual([
      "Création de la facture",
      "Synchronisation interne",
    ]);
  });

  test("recordCustom works inside a HonoServer request and respects meta override + onBeforeWrite drop", async () => {
    const { db } = createMockDb();
    let dropNext = false;
    const repos = createRepositoryMapping(() => db, {
      workshops: createRepositoryConfig(WorkshopSchema)({
        path: "workshops",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: [] as const,
        documentKey: "docId",
        history: {
          enabled: true,
          onBeforeWrite: (entry) => (dropNext ? null : entry),
        },
      }),
    });

    const server = new HonoServer({
      routes: [
        {
          api: "v1",
          method: "post",
          path: "/workshops/:id/invoice",
          handler: async ({ c }) => {
            const id = c.req.param("id")!;
            const recorded = await repos.workshops.history.recordCustom(id, {
              key: "invoice_cancel_manually",
              title: "Annulation de la facture",
              description: "Facture annulée depuis l'API",
              meta: { comment: "Doublon" },
            });
            return { recorded };
          },
        },
      ],
      middlewares: [
        async (c, next) => {
          c.set("user" as never, {
            uid: "ops-1",
            email: "ops@acme.io",
          } as never);
          await next();
        },
      ],
    });

    const res = await server.hono.request("/workshops/w-9/invoice", {
      method: "POST",
      headers: { "x-history-reason": "duplicate-invoice" },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { recorded: any };
    expect(json.recorded.operation).toBe("custom");
    expect(json.recorded.meta).toEqual({
      userId: "ops-1",
      userEmail: "ops@acme.io",
      reason: "duplicate-invoice",
      comment: "Doublon",
    });
    expect(json.recorded.custom).toEqual({
      key: "invoice_cancel_manually",
      title: "Annulation de la facture",
      description: "Facture annulée depuis l'API",
      display: true,
    });

    // When onBeforeWrite returns null, recordCustom returns null
    dropNext = true;
    const dropped = await repos.workshops.history.recordCustom("w-9", {
      title: "Dropped",
    });
    expect(dropped).toBeNull();
  });

  test("compile-time typing: history is required when enabled: true, absent when disabled/omitted, and preserves servers typing", () => {
    const { db } = createMockDb();
    const UserSchema = z.object({ docId: z.string(), name: z.string() });
    const PostSchema = z.object({
      docId: z.string(),
      userId: z.string(),
      title: z.string(),
    });

    const baseMapping = {
      users: createRepositoryConfig(UserSchema)({
        path: "users",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: [] as const,
        documentKey: "docId",
      }),
      posts: createRepositoryConfig(PostSchema)({
        path: "posts",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: ["userId"] as const,
        documentKey: "docId",
        history: { enabled: true },
      }),
      disabledPosts: createRepositoryConfig(PostSchema)({
        path: "disabledPosts",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: [] as const,
        documentKey: "docId",
        history: { enabled: false },
      }),
      dynamicPosts: createRepositoryConfig(PostSchema)({
        path: "dynamicPosts",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: [] as const,
        documentKey: "docId",
        history: { enabled: Boolean(Math.random() > 2) },
      }),
    };

    const withRelations = buildRepositoryRelations(baseMapping, {
      posts: {
        userId: { repo: "users", key: "docId", type: "one" as const },
      },
    });

    const repos = createRepositoryMapping(() => db, withRelations);

    // 1. enabled: true -> history is guaranteed non-undefined (no `!` or `?.` needed!)
    expect(typeof repos.posts.history.recordCustom).toBe("function");
    expect(typeof repos.posts.history.list).toBe("function");

    // 2. history omitted or enabled: false -> history property does NOT exist at type level
    // @ts-expect-error — users has no history configured
    const _noUsersHistory = repos.users.history;
    // @ts-expect-error — disabledPosts has history.enabled: false
    const _noDisabledHistory = repos.disabledPosts.history;
    expect(_noUsersHistory).toBeUndefined();
    expect(_noDisabledHistory).toBeUndefined();

    // 3. dynamic boolean -> history is optional (requires `?.`)
    const _mustCheckDynamic = () =>
      // @ts-expect-error — dynamicPosts.history may be undefined
      repos.dynamicPosts.history.list;
    expect(typeof _mustCheckDynamic).toBe("function");
    expect(repos.dynamicPosts.history?.list).toBeUndefined();

    // 4. ConfiguredRepository<any> + createServers() + fieldsConfig type inference still work
    const servers = createServers(repos);
    const crud = servers.crud({
      basePath: "/api",
      repos: {
        users: {
          path: "users",
          fieldsConfig: { name: ["create", "mutable"] },
        },
        posts: {
          path: "posts",
          fieldsConfig: { title: ["create", "mutable"] },
          allowedIncludes: ["userId"],
        },
      },
    });
    expect(typeof crud).toBe("function");
  });
});
