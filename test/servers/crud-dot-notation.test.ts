import { plugin } from "bun";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { z } from "zod";

plugin({
  name: "raw-js-as-text",
  setup(build) {
    build.onLoad({ filter: /\.raw\.js$/ }, (args) => ({
      contents: `export default ${JSON.stringify(
        readFileSync(args.path, "utf8"),
      )};`,
      loader: "js",
    }));
  },
});

const { createRepositoryConfig, createRepositoryMapping } =
  await import("../../src/index");
const {
  applyRules,
  computeDeepDiff,
  createAfterUpdateEffects,
  createBeforeRules,
  createBeforeUpdateMutations,
  createEffects,
  createMutations,
  createRules,
} = await import("../../src/servers/crud");
const { createCrudHandlers } = await import("../../src/servers/crud/handlers");
const { generateOpenAPISpec } = await import("../../src/servers/crud/openapi");
const { Hono } = await import("hono");

const userSchema = z.object({
  docId: z.string(),
  name: z.string(),
  address: z
    .object({
      city: z.string(),
      zip: z.string(),
      geo: z
        .object({
          lat: z.number(),
          lng: z.number(),
        })
        .nullable(),
    })
    .nullable(),
});

function makeFakeFirestore(store: Record<string, any> = {}) {
  const collectionRef = {
    doc: (id: string) => ({
      path: `users/${id}`,
      get: async () => ({
        exists: true,
        data: () =>
          store[id] || {
            docId: id,
            name: "John",
            address: {
              city: "Lyon",
              zip: "69000",
              geo: { lat: 45.75, lng: 4.85 },
            },
          },
      }),
      update: async (updates: any) => {
        store[id] = { ...(store[id] || {}), ...updates };
        return {
          data: () => ({ docId: id, name: "John", ...store[id] }),
        };
      },
    }),
  };

  return {
    collection: () => collectionRef,
    collectionGroup: () => collectionRef,
  } as any;
}

describe("CRUD server dot notation and deep partial PATCH updates", () => {
  const store: Record<string, any> = {};
  const repos = createRepositoryMapping(() => makeFakeFirestore(store), {
    users: createRepositoryConfig(userSchema)({
      path: "users",
      isGroup: false,
      foreignKeys: ["docId"] as const,
      queryKeys: [] as const,
      documentKey: "docId",
      refCb: (db: any, docId: string) => db.collection("users").doc(docId),
    }),
  });

  test("PATCH document update handles dot notation key 'address.city' correctly", async () => {
    const result = await repos.users.update("u1", { "address.city": "Paris" });
    expect(result).toBeDefined();
    expect(store["u1"]["address.city"]).toBe("Paris");
  });

  test("OpenAPI spec generates a deep-partial UserPatch schema for PATCH and BatchUpdateOperation", () => {
    const registry: any = {
      users: {
        name: "users",
        path: "users",
        repo: repos.users,
        schema: userSchema,
        systemKeys: ["docId"],
        documentKey: "docId",
        pageSize: 25,
        allowDelete: false,
      },
    };

    const spec = generateOpenAPISpec(registry, "/api");

    // 1. PUT keeps UserUpdate (full replace with required top-level fields)
    const putBodySchema =
      spec.paths["/api/users/{docId}"]?.put?.requestBody &&
      (spec.paths["/api/users/{docId}"].put.requestBody as any).content[
        "application/json"
      ].schema;
    expect(putBodySchema).toEqual({ $ref: "#/components/schemas/UserUpdate" });
    const userUpdateSchema = spec.components.schemas["UserUpdate"] as any;
    expect(userUpdateSchema.required).toEqual(["name", "address"]);

    // 2. PATCH references UserPatch directly (no allOf wrapper around UserUpdate)
    const patchBodySchema =
      spec.paths["/api/users/{docId}"]?.patch?.requestBody &&
      (spec.paths["/api/users/{docId}"].patch.requestBody as any).content[
        "application/json"
      ].schema;
    expect(patchBodySchema).toEqual({ $ref: "#/components/schemas/UserPatch" });

    // 3. BatchUpdateOperation also references UserPatch
    const batchUpdateSchema = spec.components.schemas[
      "UserBatchUpdateOperation"
    ] as any;
    expect(batchUpdateSchema.properties.data).toEqual({
      $ref: "#/components/schemas/UserPatch",
    });

    // 4. UserPatch has no required top-level fields and all nested objects are also partial
    const userPatchSchema = spec.components.schemas["UserPatch"] as any;
    expect(userPatchSchema).toBeDefined();
    expect(userPatchSchema.required).toBeUndefined();

    // Check address is nullable and its inner object has no required fields
    const addressSchema = userPatchSchema.properties.address;
    expect(addressSchema.anyOf).toBeDefined();
    const addressObjBranch = addressSchema.anyOf.find(
      (b: any) => b.type === "object",
    );
    const addressNullBranch = addressSchema.anyOf.find(
      (b: any) => b.type === "null",
    );
    expect(addressObjBranch).toBeDefined();
    expect(addressNullBranch).toBeDefined();
    expect(addressObjBranch.required).toBeUndefined();
    expect(addressObjBranch.properties.city).toEqual({ type: "string" });
    expect(addressObjBranch.properties.zip).toEqual({ type: "string" });

    // Check deeply nested address.geo is also partial and nullable
    const geoSchema = addressObjBranch.properties.geo;
    expect(geoSchema.anyOf).toBeDefined();
    const geoObjBranch = geoSchema.anyOf.find((b: any) => b.type === "object");
    const geoNullBranch = geoSchema.anyOf.find((b: any) => b.type === "null");
    expect(geoObjBranch).toBeDefined();
    expect(geoNullBranch).toBeDefined();
    expect(geoObjBranch.required).toBeUndefined();
    expect(geoObjBranch.properties.lat).toEqual({ type: "number" });
    expect(geoObjBranch.properties.lng).toEqual({ type: "number" });

    // Check dot-notation object property "address.geo" is also partial
    const dotGeoSchema = userPatchSchema.properties["address.geo"];
    const dotGeoObjBranch = dotGeoSchema.anyOf.find(
      (b: any) => b.type === "object",
    );
    expect(dotGeoObjBranch.required).toBeUndefined();
  });

  test("Runtime PATCH handler accepts partial top-level, nested partial objects, and null on nullable nested objects", async () => {
    const registry: any = {
      users: {
        name: "users",
        path: "users",
        repo: repos.users,
        schema: userSchema,
        systemKeys: ["docId"],
        documentKey: "docId",
        pageSize: 25,
        allowDelete: false,
      },
    };

    const handlers = createCrudHandlers(registry, "", true);
    const app = new Hono();
    app.patch("/users/:id", async (c) => {
      const body = await c.req.json();
      return handlers.handleUpdate({ c, input: body }, true);
    });

    // 1. Nested partial object (only city, omitting zip and geo, and omitting top-level name)
    const res1 = await app.request("/users/u1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address: { city: "Marseille" } }),
    });
    expect(res1.status).toBe(200);

    // 2. Deeply nested partial object (only address.geo.lat)
    const res2 = await app.request("/users/u1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address: { geo: { lat: 43.3 } } }),
    });
    expect(res2.status).toBe(200);

    // 3. Setting nullable nested object to null
    const res3 = await app.request("/users/u1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address: null }),
    });
    expect(res3.status).toBe(200);

    // 4. Dot-notation nested partial object
    const res4 = await app.request("/users/u1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ "address.geo": { lng: 5.37 } }),
    });
    expect(res4.status).toBe(200);
  });

  test("computeDeepDiff unfolds dot-notation immutably, detects no-ops, and guards prototype pollution", () => {
    const before = {
      docId: "u1",
      name: "Alice",
      baseUser: {
        email: "alice@test.com",
        tel: "0600000000",
        role: "user" as "user" | "superAdmin",
      },
      catalogPrices: {
        idfPrice: 100,
        provincePrice: 80,
      },
      address: null as { city: string; geo?: { lat: number; lng: number } } | null,
    };

    const diff = computeDeepDiff(before, {
      "catalogPrices.idfPrice": 0,
      "catalogPrices.provincePrice": 80, // unchanged -> excluded from changes
      "address.geo.lat": 48.85,
    } as any);

    // Immutability of before
    expect(before.catalogPrices.idfPrice).toBe(100);
    expect(before.address).toBeNull();
    expect(diff.before.catalogPrices.idfPrice).toBe(100);

    // Unfolded after (preserves provincePrice, no flat dot-keys)
    expect(diff.after.catalogPrices).toEqual({
      idfPrice: 0,
      provincePrice: 80,
    });
    expect(diff.after.address).toEqual({ geo: { lat: 48.85 } });
    expect("catalogPrices.idfPrice" in (diff.after as any)).toBe(false);
    expect("address.geo.lat" in (diff.after as any)).toBe(false);

    // Unfolded changes indexed under root keyof T
    expect(diff.changes).toEqual({
      catalogPrices: { idfPrice: 0 },
      address: { geo: { lat: 48.85 } },
    } as any);

    // Pure no-op dot-notation produces empty changes
    const noopDiff = computeDeepDiff(before, {
      "baseUser.tel": "0600000000",
      "catalogPrices.idfPrice": 100,
    } as any);
    expect(noopDiff.changes).toEqual({});
    expect(noopDiff.after.baseUser).toBe(before.baseUser);

    // Non-dot nested object replacement does NOT merge with before (matches Firestore docRef.update map overwrite)
    const mapOverwriteDiff = computeDeepDiff(before, {
      catalogPrices: { idfPrice: 120 } as any,
    });
    expect(mapOverwriteDiff.after.catalogPrices).toEqual({ idfPrice: 120 } as any);
    expect(
      (mapOverwriteDiff.after.catalogPrices as any).provincePrice,
    ).toBeUndefined();

    // Prototype pollution guard
    const maliciousPayload = JSON.parse(
      '{"__proto__.polluted": "yes", "constructor.prototype.polluted": "yes", "__proto__": {"polluted": "yes"}}',
    );
    computeDeepDiff(before, maliciousPayload);
    expect(({} as any).polluted).toBeUndefined();
  });

  test("dot-notation PATCH & batch updates trigger createRules / applyRules, scope checks on diff.after, mutations, effects, and validate", async () => {
    interface AccountModel {
      docId: string;
      org: { id: string; label: string };
      baseUser: {
        email: string;
        tel: string;
        role: "user" | "superAdmin";
      };
      catalogPrices: {
        idfPrice: number;
        provincePrice: number;
      };
      normalizedEmail?: string;
      priceAlert?: boolean;
    }

    const accountSchema = z.object({
      docId: z.string(),
      org: z.object({ id: z.string(), label: z.string() }),
      baseUser: z.object({
        email: z.string(),
        tel: z.string(),
        role: z.enum(["user", "superAdmin"]),
      }),
      catalogPrices: z.object({
        idfPrice: z.number(),
        provincePrice: z.number(),
      }),
      normalizedEmail: z.string().optional(),
      priceAlert: z.boolean().optional(),
    });

    const docs: Record<string, AccountModel> = {
      acc1: {
        docId: "acc1",
        org: { id: "org-1", label: "Org One" },
        baseUser: {
          email: "bob@example.com",
          tel: "0600000001",
          role: "user",
        },
        catalogPrices: { idfPrice: 120, provincePrice: 90 },
      },
      adminAcc: {
        docId: "adminAcc",
        org: { id: "org-1", label: "Org One" },
        baseUser: {
          email: "boss@example.com",
          tel: "0600000002",
          role: "superAdmin",
        },
        catalogPrices: { idfPrice: 150, provincePrice: 100 },
      },
    };

    const rawUpdatePayloads: Array<{ id: string; data: Record<string, unknown> }> = [];

    function applyFirestoreLikeUpdate(
      existing: Record<string, any>,
      updates: Record<string, any>,
    ) {
      const next = structuredClone(existing);
      for (const [k, v] of Object.entries(updates)) {
        if (!k.includes(".")) {
          next[k] = v;
        } else {
          const parts = k.split(".");
          let cur = next;
          for (let i = 0; i < parts.length - 1; i++) {
            const p = parts[i]!;
            if (!cur[p] || typeof cur[p] !== "object") cur[p] = {};
            cur = cur[p];
          }
          cur[parts[parts.length - 1]!] = v;
        }
      }
      return next;
    }

    const fakeAccountRepo: any = {
      get: {
        byDocId: async (id: string) =>
          docs[id] ? structuredClone(docs[id]) : null,
      },
      update: async (id: string, data: Record<string, unknown>) => {
        rawUpdatePayloads.push({ id, data: { ...data } });
        docs[id] = applyFirestoreLikeUpdate(docs[id]!, data) as AccountModel;
        return structuredClone(docs[id]);
      },
      batch: {
        create: () => {
          const ops: Array<() => void> = [];
          return {
            update: (id: string, data: Record<string, unknown>) => {
              ops.push(() => {
                rawUpdatePayloads.push({ id, data: { ...data } });
                docs[id] = applyFirestoreLikeUpdate(
                  docs[id]!,
                  data,
                ) as AccountModel;
              });
            },
            commit: async () => {
              for (const op of ops) op();
            },
          };
        },
      },
    };

    const accountRules = createRules<AccountModel>({
      baseUser: [
        {
          description: "Seul un superAdmin peut attribuer le rôle superAdmin",
          rule: ({ diff, user }) => {
            if (diff.changes.baseUser?.role === "superAdmin") {
              return (user as any)?.role === "superAdmin";
            }
            return true;
          },
        },
      ],
      catalogPrices: [
        {
          description: "Le prix IDF doit être strictement positif",
          rule: ({ diff }) => {
            return diff.after.catalogPrices.idfPrice > 0;
          },
        },
      ],
    });

    const accountMutations = createMutations<AccountModel>({
      baseUser: [
        ({ body, diff }) => {
          if (diff.changes.baseUser?.email) {
            const clean = diff.after.baseUser.email.trim().toLowerCase();
            if ("baseUser.email" in (body as any)) {
              (body as any)["baseUser.email"] = clean;
            } else if (body.baseUser) {
              body.baseUser.email = clean;
            }
            body.normalizedEmail = clean;
          }
        },
      ],
    });

    const effectSnapshots: AccountModel[] = [];
    const accountEffects = createEffects<
      AccountModel,
      { after: AccountModel; diff: any }
    >({
      catalogPrices: [
        {
          description: "Flag price alert below 50",
          rule: ({ diff }) => diff.after.catalogPrices.idfPrice < 50,
          handler: async ({ after }) => {
            effectSnapshots.push(structuredClone(after));
            return { priceAlert: true };
          },
        },
      ],
    });

    const batchUpdatedSnapshots: AccountModel[] = [];

    const registry: any = {
      accounts: {
        name: "accounts",
        path: "accounts",
        repo: fakeAccountRepo,
        schema: accountSchema,
        systemKeys: ["docId"],
        documentKey: "docId",
        pageSize: 25,
        allowDelete: false,
        validate: (data: Partial<AccountModel>) => {
          if (
            data.catalogPrices?.provincePrice !== undefined &&
            data.catalogPrices.provincePrice < 10
          ) {
            return "provincePrice must be >= 10";
          }
          return undefined;
        },
        rules: {
          update: async (ctx: any) => {
            // Entity scope check on projected diff.after
            if (ctx.diff.after.org.id !== (ctx.user as any)?.orgId) {
              return { allowed: false, reason: "Out of org scope" };
            }
            return applyRules(ctx.diff, accountRules, ctx.user);
          },
        },
        hooks: {
          beforeUpdate: createBeforeUpdateMutations(accountMutations),
          afterUpdate: createAfterUpdateEffects(accountEffects, (ctx) => ({
            after: ctx.after,
            diff: ctx.diff,
          })),
          afterBatch: async ({ updated }: any) => {
            for (const u of updated) {
              batchUpdatedSnapshots.push(structuredClone(u.after));
            }
          },
        },
      },
    };

    const handlers = createCrudHandlers(registry, "", true);
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("user" as any, {
        uid: "u-regular",
        role: c.req.header("x-role") ?? "user",
        orgId: c.req.header("x-org") ?? "org-1",
      });
      await next();
    });
    app.patch("/accounts/:id", async (c) => {
      const body = await c.req.json();
      return handlers.handleUpdate({ c, input: body }, true);
    });
    app.post("/accounts/batch", async (c) => {
      const body = await c.req.json();
      return handlers.handleBatch({ c, input: body });
    });

    // 1. Privilege escalation via dot-notation {"baseUser.role": "superAdmin"} -> BLOCKED 403
    const escRes = await app.request("/accounts/acc1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ "baseUser.role": "superAdmin" }),
    });
    expect(escRes.status).toBe(403);
    expect((await escRes.json()).error).toBe(
      "Seul un superAdmin peut attribuer le rôle superAdmin",
    );
    expect(docs.acc1!.baseUser.role).toBe("user");

    // 2. Price rule tampering via dot-notation {"catalogPrices.idfPrice": 0} -> BLOCKED 403
    const priceRes = await app.request("/accounts/acc1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ "catalogPrices.idfPrice": 0 }),
    });
    expect(priceRes.status).toBe(403);
    expect((await priceRes.json()).error).toBe(
      "Le prix IDF doit être strictement positif",
    );

    // 3. Scope escape via dot-notation {"org.id": "org-2"} -> BLOCKED 403 via diff.after.org.id
    const scopeRes = await app.request("/accounts/acc1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ "org.id": "org-2" }),
    });
    expect(scopeRes.status).toBe(403);
    expect((await scopeRes.json()).error).toBe("Out of org scope");

    // 4. Custom validate catches dot-notation {"catalogPrices.provincePrice": 5} -> BLOCKED 400
    const customValRes = await app.request("/accounts/acc1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ "catalogPrices.provincePrice": 5 }),
    });
    expect(customValRes.status).toBe(400);
    expect((await customValRes.json()).error).toBe("provincePrice must be >= 10");

    // 5. Legitimate PATCH {"baseUser.tel": "..."} on an existing superAdmin doc -> ALLOWED 200
    //    (diff.changes.baseUser only contains { tel }, so role check is not falsely tripped!)
    const telRes = await app.request("/accounts/adminAcc", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ "baseUser.tel": "0699887766" }),
    });
    expect(telRes.status).toBe(200);
    expect(docs.adminAcc!.baseUser).toEqual({
      email: "boss@example.com",
      tel: "0699887766",
      role: "superAdmin",
    });
    // Raw Firestore update payload kept flat dot-key!
    expect(rawUpdatePayloads[rawUpdatePayloads.length - 1]!.data).toEqual({
      "baseUser.tel": "0699887766",
    });

    // 6. Dot-notation triggers beforeUpdate mutation AND afterUpdate effect (+ changesNeeded)
    const hookRes = await app.request("/accounts/acc1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        "baseUser.email": "  BOB.NEW@EXAMPLE.COM  ",
        "catalogPrices.idfPrice": 35,
      }),
    });
    expect(hookRes.status).toBe(200);
    const hookJson = await hookRes.json();
    expect(hookJson.data.baseUser.email).toBe("bob.new@example.com");
    expect(hookJson.data.normalizedEmail).toBe("bob.new@example.com");
    expect(hookJson.data.priceAlert).toBe(true);
    expect(effectSnapshots).toHaveLength(1);
    expect(effectSnapshots[0]!.catalogPrices).toEqual({
      idfPrice: 35,
      provincePrice: 90,
    });

    // 7. Batch update also enforces rules on dot-notation & provides clean unfolded after to afterBatch
    const badBatch = await app.request("/accounts/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        operations: [
          {
            type: "update",
            id: "acc1",
            data: { "baseUser.role": "superAdmin" },
          },
        ],
      }),
    });
    expect(badBatch.status).toBe(403);

    const okBatch = await app.request("/accounts/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        operations: [
          {
            type: "update",
            id: "acc1",
            data: { "catalogPrices.idfPrice": 75 },
          },
        ],
      }),
    });
    expect(okBatch.status).toBe(200);
    expect(batchUpdatedSnapshots).toHaveLength(1);
    expect(batchUpdatedSnapshots[0]!.catalogPrices).toEqual({
      idfPrice: 75,
      provincePrice: 90,
    });
    expect("catalogPrices.idfPrice" in (batchUpdatedSnapshots[0] as any)).toBe(
      false,
    );
  });

  test("hardens fieldsConfig sub-field restriction, rejects dot-notation on POST/PUT, and rejects conflicting field paths", async () => {
    const profileSchema = z.object({
      docId: z.string(),
      name: z.string(),
      baseUser: z.object({
        tel: z.string(),
        role: z.enum(["user", "superAdmin"]),
      }),
    });

    const persistedUpdates: Record<string, unknown>[] = [];
    const fakeProfileRepo: any = {
      get: {
        byDocId: async (id: string) => ({
          docId: id,
          name: "Jean",
          baseUser: { tel: "0600000000", role: "user" },
        }),
      },
      create: async (data: any) => ({ docId: "new1", ...data }),
      update: async (id: string, data: any) => {
        persistedUpdates.push({ ...data });
        return { docId: id, name: "Jean", ...data };
      },
    };

    const registry: any = {
      profiles: {
        name: "profiles",
        path: "profiles",
        repo: fakeProfileRepo,
        schema: profileSchema,
        systemKeys: ["docId"],
        documentKey: "docId",
        pageSize: 25,
        allowDelete: false,
        // Only "name" and "baseUser.tel" are mutable — "baseUser.role" is NOT mutable!
        mutableFields: ["name", "baseUser.tel"],
        createFields: ["name", "baseUser"],
      },
    };

    const handlers = createCrudHandlers(registry, "", true);
    const app = new Hono();
    app.post("/profiles", async (c) => {
      const body = await c.req.json();
      return handlers.handleCreate({ c, input: body });
    });
    app.put("/profiles/:id", async (c) => {
      const body = await c.req.json();
      return handlers.handleUpdate({ c, input: body }, false);
    });
    app.patch("/profiles/:id", async (c) => {
      const body = await c.req.json();
      return handlers.handleUpdate({ c, input: body }, true);
    });

    // 1. Nested-object bypass attempt on non-mutable sibling {"baseUser": {"role": "superAdmin"}} -> 400
    const nestedBypass = await app.request("/profiles/p1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseUser: { role: "superAdmin" } }),
    });
    expect(nestedBypass.status).toBe(400);
    expect((await nestedBypass.json()).error).toContain("baseUser.role");

    // 2. Null / empty object wipe attempt when only sub-field is mutable -> 400
    const nullWipe = await app.request("/profiles/p1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseUser: null }),
    });
    expect(nullWipe.status).toBe(400);

    // 3. Allowed sub-field sent as nested object {"baseUser": {"tel": "0612345678"}} -> 200
    //    AND flattened to dot-notation so Firestore does not overwrite baseUser.role!
    const allowedNested = await app.request("/profiles/p1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseUser: { tel: "0612345678" } }),
    });
    expect(allowedNested.status).toBe(200);
    expect(persistedUpdates[persistedUpdates.length - 1]).toEqual({
      "baseUser.tel": "0612345678",
    });

    // 4. POST create with dot-notation (previously bypassed required fields & wrote literal dot-key) -> 400
    const postDot = await app.request("/profiles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ "baseUser.tel": "0612345678" }),
    });
    expect(postDot.status).toBe(400);

    // 5. PUT full update with dot-notation -> 400
    const putDot = await app.request("/profiles/p1", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ "baseUser.tel": "0612345678" }),
    });
    expect(putDot.status).toBe(400);

    // 6. Conflicting ancestor + descendant paths in PATCH -> 400
    const fullMutableRegistry: any = {
      profiles: {
        ...registry.profiles,
        mutableFields: undefined,
      },
    };
    const fullHandlers = createCrudHandlers(fullMutableRegistry, "", true);
    const fullApp = new Hono();
    fullApp.patch("/profiles/:id", async (c) => {
      const body = await c.req.json();
      return fullHandlers.handleUpdate({ c, input: body }, true);
    });
    const conflictRes = await fullApp.request("/profiles/p1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        baseUser: { tel: "0600000000", role: "user" },
        "baseUser.role": "superAdmin",
      }),
    });
    expect(conflictRes.status).toBe(400);
    expect((await conflictRes.json()).error).toContain(
      "Conflicting field paths",
    );

    // 7. OpenAPI spec omits non-mutable sub-field baseUser.role & omits dot-notation on Create/Update
    const spec = generateOpenAPISpec(registry, "/api");
    const createSchema = spec.components.schemas["ProfileCreate"] as any;
    const updateSchema = spec.components.schemas["ProfileUpdate"] as any;
    const patchSchema = spec.components.schemas["ProfilePatch"] as any;

    expect(createSchema.properties["baseUser.tel"]).toBeUndefined();
    expect(updateSchema.properties["baseUser.tel"]).toBeUndefined();
    expect(updateSchema.properties.baseUser.properties.tel).toBeDefined();
    expect(updateSchema.properties.baseUser.properties.role).toBeUndefined();

    expect(patchSchema.properties["baseUser.tel"]).toBeDefined();
    expect(patchSchema.properties["baseUser.role"]).toBeUndefined();
    expect(patchSchema.properties.baseUser.properties.role).toBeUndefined();
  });
});
