import { describe, expect, test } from "bun:test";
import { Filter, Query } from "firebase-admin/firestore";
import { Hono } from "hono";
import { z } from "zod";
import { createQueryMethods } from "../../src/methods/query";
import { createCrudServer, type IndexErrorContext } from "../../src/servers/crud";
import { createCrudHandlers } from "../../src/servers/crud/handlers";
import { generateOpenAPISpec } from "../../src/servers/crud/openapi";

const itemSchema = z.object({
  id: z.string(),
  name: z.string(),
  category: z.string(),
  score: z.number(),
});

describe("CRUD Missing Index detection & indexesError callback", () => {
  test("invokes indexesError callback and returns 424 with indexUrl on list/query missing-index error", async () => {
    let capturedIndexCtx: IndexErrorContext | null = null;

    const fakeRepo = {
      ref: {
        firestore: {
          projectId: "my-test-gcp-project",
        },
      },
      query: {
        paginate: async () => {
          const err = new Error(
            "The query requires an index. You can create it here: https://console.firebase.google.com/v1/r/project/my-test-gcp-project/firestore/indexes?create_composite=ClZwcm9qZWN0cw",
          );
          (err as any).code = 9;
          throw err;
        },
      },
    };

    const registry: any = {
      items: {
        name: "items",
        path: "items",
        repo: fakeRepo,
        schema: itemSchema,
        systemKeys: ["id"],
        documentKey: "id",
        pageSize: 25,
        filterableFields: ["category", "score"],
        allowDelete: false,
      },
    };

    const handlers = createCrudHandlers(
      registry,
      "",
      false,
      async (ctx) => {
        capturedIndexCtx = ctx;
      },
    );

    const app = new Hono();
    app.get("/items", (c) => handlers.handleList({ c, input: {} }));

    const res = await app.request("/items?category=books&score=10");

    expect(res.status).toBe(424);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.errorType).toBe("index");
    expect(body.indexUrl).toContain("console.firebase.google.com");

    expect(capturedIndexCtx).not.toBeNull();
    expect(capturedIndexCtx?.repoName).toBe("items");
    expect(capturedIndexCtx?.path).toBe("items");
    expect(capturedIndexCtx?.indexUrl).toContain("console.firebase.google.com");
    expect(capturedIndexCtx?.filters.length).toBe(2);
  });

  test("returns 500 JSON on unexpected query error and doesn't leave context unfinalized", async () => {
    const fakeRepo = {
      ref: {},
      query: {
        paginate: async () => {
          throw new Error("Unexpected database connection crash");
        },
      },
    };

    const registry: any = {
      items: {
        name: "items",
        path: "items",
        repo: fakeRepo,
        schema: itemSchema,
        systemKeys: ["id"],
        documentKey: "id",
        pageSize: 25,
        allowDelete: false,
      },
    };

    const handlers = createCrudHandlers(registry, "", true);
    const app = new Hono();
    app.get("/items", (c) => handlers.handleList({ c, input: {} }));

    const res = await app.request("/items");
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toBe("Unexpected database connection crash");
  });

  test("generateOpenAPISpec documents 424 and ErrorResponse with indexUrl", () => {
    const fakeRepo = {
      ref: {},
      query: {},
    };

    const registry: any = {
      items: {
        name: "items",
        path: "items",
        repo: fakeRepo,
        schema: itemSchema,
        systemKeys: ["id"],
        documentKey: "id",
        pageSize: 25,
        allowDelete: false,
      },
    };

    const spec = generateOpenAPISpec(registry, "");
    expect(spec.components.schemas["ErrorResponse"]).toBeDefined();
    expect(spec.components.schemas["ErrorResponse"].properties.errorType).toBeDefined();
    expect(spec.components.schemas["ErrorResponse"].properties.indexUrl).toBeDefined();

    expect(spec.paths["/items/query"].post.responses["424"]).toBeDefined();
    expect(spec.paths["/items/{id}"].get.responses["424"]).toBeDefined();
  });

  test("POST /query invokes indexesError with nonFatal=true while still returning 200 OK when native Filter.or().count() misses an index and falls back", async () => {
    const capturedCalls: IndexErrorContext[] = [];
    const indexUrl =
      "https://console.firebase.google.com/v1/r/project/my-test-gcp-project/firestore/indexes?create_composite=ORCountIndex";

    const docs = [
      { id: "1", docId: "1", name: "A", category: "books", score: 10 },
      { id: "2", docId: "2", name: "B", category: "games", score: 10 },
    ];

    const makeMockCollection = (
      predicates: ((d: any) => boolean)[] = [],
      hasCompositeFilter = false,
      failBranches = false,
    ): Query => {
      const q: any = Object.create(Query.prototype);
      q._firestore = { projectId: "my-test-gcp-project" };
      q.where = (fieldOrFilter: any, op?: string, val?: any) => {
        if (fieldOrFilter instanceof Filter) {
          return makeMockCollection(predicates, true, failBranches);
        }
        const nextPred = (d: any) => (op === "==" ? d[fieldOrFilter] === val : true);
        return makeMockCollection(
          [...predicates, nextPred],
          hasCompositeFilter,
          failBranches,
        );
      };
      q.orderBy = () => makeMockCollection(predicates, hasCompositeFilter, failBranches);
      q.limit = () => makeMockCollection(predicates, hasCompositeFilter, failBranches);
      q.select = () => makeMockCollection(predicates, hasCompositeFilter, failBranches);
      q.count = () => ({
        get: async () => {
          if (hasCompositeFilter || failBranches) {
            const err = new Error(
              `The query requires an index. You can create it here: ${indexUrl}`,
            );
            (err as any).code = 9;
            throw err;
          }
          const matched = docs.filter((d) => predicates.every((p) => p(d)));
          return { data: () => ({ count: matched.length }) };
        },
      });
      q.get = async () => {
        if (failBranches) {
          const err = new Error(
            `The query requires an index. You can create it here: ${indexUrl}`,
          );
          (err as any).code = 9;
          throw err;
        }
        const matched = docs.filter((d) => predicates.every((p) => p(d)));
        return {
          docs: matched.map((d) => ({
            id: d.id,
            ref: { path: `items/${d.id}` },
            data: () => d,
          })),
          size: matched.length,
          empty: matched.length === 0,
        };
      };
      return q as Query;
    };

    const collectionRef = makeMockCollection();
    const registry: any = {
      items: {
        name: "items",
        path: "items",
        repo: {
          ref: collectionRef,
          query: createQueryMethods(collectionRef, ["category", "score"]),
        },
        schema: itemSchema,
        systemKeys: ["id"],
        documentKey: "id",
        pageSize: 25,
        filterableFields: ["category", "score"],
        allowDelete: false,
      },
    };

    const handlers = createCrudHandlers(registry, "", false, async (ctx) => {
      capturedCalls.push(ctx);
    });

    const app = new Hono();
    app.post("/items/query", async (c) => {
      const body = await c.req.json();
      return handlers.handleQuery({ c, input: body });
    });

    const res = await app.request("/items/query", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        orWhere: [
          ["category", "==", "books"],
          ["score", "==", 10],
        ],
        withTotal: true,
      }),
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.data.items).toHaveLength(2);
    // Branch sum fallback: 1 (category == books) + 2 (score == 10) = 3, isExact = false
    expect(json.data.totalCount).toBe(3);
    expect(json.data.totalCountIsExact).toBe(false);

    // Callback was still notified once with nonFatal: true and the exact indexUrl
    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]?.indexUrl).toBe(indexUrl);
    expect(capturedCalls[0]?.repoName).toBe("items");
    expect(capturedCalls[0]?.nonFatal).toBe(true);

    // If a callback throws during non-fatal fallback, the route STILL returns 200 OK
    const throwingHandlers = createCrudHandlers(registry, "", false, async () => {
      throw new Error("Slack webhook down");
    });
    const appThrow = new Hono();
    appThrow.post("/items/query", async (c) => {
      const body = await c.req.json();
      return throwingHandlers.handleQuery({ c, input: body });
    });
    const resThrow = await appThrow.request("/items/query", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        orWhere: [
          ["category", "==", "books"],
          ["score", "==", 10],
        ],
        withTotal: true,
      }),
    });
    expect(resThrow.status).toBe(200);

    // When branches ALSO miss an index, returns 424 and invokes indexesError ONCE (nonFatal undefined)
    const fatalCalls: IndexErrorContext[] = [];
    const fatalRef = makeMockCollection([], false, true);
    const fatalRegistry: any = {
      items: {
        ...registry.items,
        repo: {
          ref: fatalRef,
          query: createQueryMethods(fatalRef, ["category", "score"]),
        },
      },
    };
    const fatalHandlers = createCrudHandlers(
      fatalRegistry,
      "",
      false,
      async (ctx) => {
        fatalCalls.push(ctx);
      },
    );
    const appFatal = new Hono();
    appFatal.post("/items/query", async (c) => {
      const body = await c.req.json();
      return fatalHandlers.handleQuery({ c, input: body });
    });
    const resFatal = await appFatal.request("/items/query", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        orWhere: [
          ["category", "==", "books"],
          ["score", "==", 10],
        ],
        withTotal: true,
      }),
    });
    expect(resFatal.status).toBe(424);
    expect(fatalCalls).toHaveLength(1);
    expect(fatalCalls[0]?.nonFatal).toBeUndefined();
    expect(fatalCalls[0]?.indexUrl).toBe(indexUrl);
  });
});
