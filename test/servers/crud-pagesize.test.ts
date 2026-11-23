/**
 * Tests for CRUD server `pageSize` bounds (1..1000) and immediate 400 rejection
 * when out of range on both `POST /:repo/query` and `GET /:repo` (list).
 */

import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { createCrudHandlers } from "../../src/servers/crud/handlers";
import { generateOpenAPISpec } from "../../src/servers/crud/openapi";
import type { CrudRepoRegistry } from "../../src/servers/crud/types";

const ItemSchema = z.object({
  docId: z.string(),
  name: z.string(),
});

function makeContext(opts: {
  repoName?: string;
  query?: Record<string, string>;
  input?: unknown;
}) {
  let status = 200;
  let body: any = null;
  const c: any = {
    req: {
      param: () => ({ repoName: opts.repoName ?? "items" }),
      query: () => opts.query ?? {},
      path: `/${opts.repoName ?? "items"}/query`,
    },
    get: () => undefined,
    json: (payload: any, code = 200) => {
      status = code;
      body = payload;
      return { status, body };
    },
  };
  return {
    ctx: { c, input: opts.input },
    getResult: () => ({ status, body }),
  };
}

describe("CRUD pageSize validation (1..1000)", () => {
  const capturedPageSizes: number[] = [];

  const registry: CrudRepoRegistry = {
    items: {
      name: "items",
      path: "items",
      schema: ItemSchema,
      systemKeys: ["docId"],
      documentKey: "docId",
      pageSize: 25,
      allowDelete: false,
      repo: {
        query: {
          paginate: async (opts: { pageSize: number }) => {
            capturedPageSizes.push(opts.pageSize);
            return {
              data: [],
              hasNextPage: false,
              hasPrevPage: false,
              pageSize: 0,
            };
          },
        },
      } as any,
    },
  };

  const handlers = createCrudHandlers(registry, "", true);

  test("POST /query accepts pageSize up to 1000 (and defaults to entry.pageSize when omitted)", async () => {
    capturedPageSizes.length = 0;

    for (const input of [{}, { pageSize: 1 }, { pageSize: 500 }, { pageSize: 1000 }]) {
      const { ctx, getResult } = makeContext({ input });
      await handlers.handleQuery(ctx);
      expect(getResult().status).toBe(200);
      expect(getResult().body.success).toBe(true);
    }

    expect(capturedPageSizes).toEqual([25, 1, 500, 1000]);
  });

  test("POST /query rejects out-of-range or invalid pageSize with 400 without calling repo", async () => {
    capturedPageSizes.length = 0;

    for (const bad of [0, -1, -100, 1001, 5000, 12.5, "abc", "", null, true]) {
      const { ctx, getResult } = makeContext({ input: { pageSize: bad } });
      await handlers.handleQuery(ctx);
      expect(getResult().status).toBe(400);
      expect(getResult().body.success).toBe(false);
      expect(getResult().body.error).toContain("between 1 and 1000");
    }

    expect(capturedPageSizes).toEqual([]);
  });

  test("GET /list accepts pageSize 1..1000 and rejects <= 0 or > 1000 with 400", async () => {
    capturedPageSizes.length = 0;

    const ok1000 = makeContext({ query: { pageSize: "1000" } });
    await handlers.handleList(ok1000.ctx);
    expect(ok1000.getResult().status).toBe(200);
    expect(capturedPageSizes).toEqual([1000]);

    for (const bad of ["0", "-5", "1001", "10.5", "nope", ""]) {
      const res = makeContext({ query: { pageSize: bad } });
      await handlers.handleList(res.ctx);
      expect(res.getResult().status).toBe(400);
      expect(res.getResult().body.success).toBe(false);
    }
    expect(capturedPageSizes).toEqual([1000]);
  });

  test("OpenAPI spec advertises minimum: 1 and maximum: 1000 for pageSize", () => {
    const spec = generateOpenAPISpec(registry, "", { auth: false });
    const genericQueryProps = (spec.components?.schemas as any)?.QueryRequestBody
      ?.properties;
    const typedQueryProps = (spec.components?.schemas as any)
      ?.ItemQueryRequestBody?.properties;

    expect(genericQueryProps?.pageSize?.minimum).toBe(1);
    expect(genericQueryProps?.pageSize?.maximum).toBe(1000);
    expect(typedQueryProps?.pageSize?.minimum).toBe(1);
    expect(typedQueryProps?.pageSize?.maximum).toBe(1000);
  });
});
