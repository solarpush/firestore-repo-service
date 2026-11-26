/**
 * Tests for automatic history audit header emission in CRUD OpenAPI 3.1 specs
 * and dynamic CORS `Access-Control-Allow-Headers`:
 *   - Default X-History-Reason / X-History-Comment on POST, PUT, PATCH, POST /batch
 *     ONLY for repositories with active shadow history (never on GET, POST /query, DELETE)
 *   - Zero Firestore resolution when building `.spec()` via lazy `createServers(repos).crud(...)`
 *   - Respects `history.shadow.fields` (e.g. `comment: false`)
 *   - Respects `history.enabled: false`, `autoInjectMeta: false`, `shadow: false`, and legacy `meta`
 *   - Auto-detects custom header names from both declarative `actorResolver` object AND `createActorResolver(...)`
 *   - Supports `openapi.historyHeaders: false` and `openapi.historyHeaders.extraHeaders`
 *   - Syncs CORS `Access-Control-Allow-Headers` with custom `actorResolver` & `extraHeaders`
 */

import { plugin } from "bun";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { z } from "zod";

plugin({
  name: "raw-js-as-text-crud-openapi-history-headers-test",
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
  createActorResolver,
  createRepositoryConfig,
  createRepositoryMapping,
  createServers,
  getActorResolverHeaders,
} = await import("../../src/index");
const { generateOpenAPISpec } = await import("../../src/servers/crud/openapi");

const BaseSchema = z.object({
  docId: z.string(),
  title: z.string(),
  updatedBy: z.string().optional(),
});

function buildRepos(onDbAccessed?: () => void) {
  return createRepositoryMapping(
    () => {
      onDbAccessed?.();
      return {
        collection: () => ({}),
        collectionGroup: () => ({}),
      } as any;
    },
    {
      // Active shadow history (default: both reason + comment)
      workshops: createRepositoryConfig(BaseSchema)({
        path: "workshops",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: [] as const,
        documentKey: "docId",
        history: { enabled: true },
      }),
      // Active shadow history with comment disabled
      reasonOnly: createRepositoryConfig(BaseSchema)({
        path: "reason_only",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: [] as const,
        documentKey: "docId",
        history: {
          enabled: true,
          shadow: { fields: { comment: false } },
        },
      }),
      // History absent
      plain: createRepositoryConfig(BaseSchema)({
        path: "plain",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: [] as const,
        documentKey: "docId",
      }),
      // History disabled
      disabledHistory: createRepositoryConfig(BaseSchema)({
        path: "disabled_history",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: [] as const,
        documentKey: "docId",
        history: { enabled: false },
      }),
      // autoInjectMeta disabled
      noAutoInject: createRepositoryConfig(BaseSchema)({
        path: "no_auto_inject",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: [] as const,
        documentKey: "docId",
        history: { enabled: true, autoInjectMeta: false },
      }),
      // shadow: false
      noShadow: createRepositoryConfig(BaseSchema)({
        path: "no_shadow",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: [] as const,
        documentKey: "docId",
        history: { enabled: true, shadow: false },
      }),
      // Legacy meta without shadow
      legacyMeta: createRepositoryConfig(BaseSchema)({
        path: "legacy_meta",
        isGroup: false,
        foreignKeys: ["docId"] as const,
        queryKeys: [] as const,
        documentKey: "docId",
        history: { enabled: true, meta: { userId: "updatedBy" } },
      }),
    },
  );
}

function headerNamesOf(op: any): string[] {
  const params: any[] = op?.parameters ?? [];
  return params.filter((p) => p.in === "header").map((p) => p.name);
}

function invokeOptions(
  handler: (req: any, res: any) => Promise<void>,
  url: string,
) {
  return new Promise<{ status: number; headers: Record<string, string> }>(
    (resolve, reject) => {
      const req: any = new Readable({
        read() {
          this.push(null);
        },
      });
      req.method = "OPTIONS";
      req.url = url;
      req.headers = { host: "localhost" };

      const resHeaders: Record<string, string> = {};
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
        write() {
          return true;
        },
        end() {
          resolve({ status: this.statusCode, headers: resHeaders });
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
    },
  );
}

describe("CRUD OpenAPI automatic history headers", () => {
  test("getActorResolverHeaders resolves defaults, object configs, createActorResolver functions, and custom functions", () => {
    expect(getActorResolverHeaders()).toEqual({
      reasonHeader: "X-History-Reason",
      commentHeader: "X-History-Comment",
    });

    expect(
      getActorResolverHeaders({
        reasonHeader: "X-Audit-Reason",
        commentHeader: false,
      }),
    ).toEqual({
      reasonHeader: "X-Audit-Reason",
      commentHeader: false,
    });

    const fn = createActorResolver({
      reasonHeader: "X-Custom-Reason",
      commentHeader: "X-Custom-Comment",
    });
    expect(getActorResolverHeaders(fn)).toEqual({
      reasonHeader: "X-Custom-Reason",
      commentHeader: "X-Custom-Comment",
    });

    const rawFn = () => ({ userId: "u1" });
    expect(getActorResolverHeaders(rawFn)).toEqual({
      reasonHeader: "X-History-Reason",
      commentHeader: "X-History-Comment",
    });
  });

  test("emits X-History-Reason & X-History-Comment on POST/PUT/PATCH/batch only for active shadow history repos without touching Firestore", () => {
    let dbTouched = false;
    const repos = buildRepos(() => {
      dbTouched = true;
    });
    const servers = createServers(repos);
    const crud = servers.crud({
      basePath: "/api",
      repos: {
        workshops: { path: "workshops", allowDelete: true },
        reasonOnly: { path: "reason_only", allowDelete: true },
        plain: { path: "plain", allowDelete: true },
        disabledHistory: { path: "disabled_history" },
        noAutoInject: { path: "no_auto_inject" },
        noShadow: { path: "no_shadow" },
        legacyMeta: { path: "legacy_meta" },
      },
    }) as any;

    const spec = crud.spec();
    // Must stay completely lazy — no Firestore initialization!
    expect(dbTouched).toBe(false);

    // 1. workshops (history enabled) -> write endpoints get both optional headers
    expect(headerNamesOf(spec.paths["/api/workshops"].post)).toEqual([
      "X-History-Reason",
      "X-History-Comment",
    ]);
    expect(headerNamesOf(spec.paths["/api/workshops/batch"].post)).toEqual([
      "X-History-Reason",
      "X-History-Comment",
    ]);
    expect(headerNamesOf(spec.paths["/api/workshops/{docId}"].put)).toEqual([
      "X-History-Reason",
      "X-History-Comment",
    ]);
    expect(headerNamesOf(spec.paths["/api/workshops/{docId}"].patch)).toEqual([
      "X-History-Reason",
      "X-History-Comment",
    ]);
    // Verify parameter shape
    const reasonParam = spec.paths["/api/workshops"].post.parameters[0];
    expect(reasonParam).toEqual({
      name: "X-History-Reason",
      in: "header",
      required: false,
      schema: { type: "string" },
      description: "Optional reason recorded in the document's change history",
    });
    // Path param preserved alongside header params on PUT/PATCH
    expect(spec.paths["/api/workshops/{docId}"].patch.parameters[0]).toMatchObject({
      name: "docId",
      in: "path",
      required: true,
    });

    // Read & DELETE endpoints MUST NOT include history headers
    expect(headerNamesOf(spec.paths["/api/workshops/{docId}"].get)).toEqual([]);
    expect(headerNamesOf(spec.paths["/api/workshops/query"].post)).toEqual([]);
    expect(headerNamesOf(spec.paths["/api/workshops/{docId}"].delete)).toEqual([]);

    // 2. reasonOnly (shadow.fields.comment = false) -> only X-History-Reason
    expect(headerNamesOf(spec.paths["/api/reasonOnly"].post)).toEqual([
      "X-History-Reason",
    ]);
    expect(headerNamesOf(spec.paths["/api/reasonOnly/{docId}"].patch)).toEqual([
      "X-History-Reason",
    ]);

    // 3. Repos without active shadow history -> zero history headers and no empty `parameters` array on POST/batch
    for (const repoName of [
      "plain",
      "disabledHistory",
      "noAutoInject",
      "noShadow",
      "legacyMeta",
    ]) {
      expect(spec.paths[`/api/${repoName}`].post.parameters).toBeUndefined();
      expect(spec.paths[`/api/${repoName}/batch`].post.parameters).toBeUndefined();
      expect(headerNamesOf(spec.paths[`/api/${repoName}/{docId}`].put)).toEqual([]);
      expect(headerNamesOf(spec.paths[`/api/${repoName}/{docId}`].patch)).toEqual([]);
    }
  });

  test("auto-detects custom header names from actorResolver (object & createActorResolver) and syncs CORS", async () => {
    const repos = buildRepos();

    // Case A: declarative object on createServers + extraHeaders on openapi
    const serversObj = createServers(repos, {
      actorResolver: {
        reasonHeader: "X-Audit-Reason",
        commentHeader: false,
      },
    });
    const crudObj = serversObj.crud({
      basePath: "/api",
      openapi: {
        historyHeaders: {
          extraHeaders: [
            "X-App-Source",
            {
              name: "X-Correlation-Id",
              description: "Client trace ID",
              required: false,
            },
          ],
        },
      },
      repos: {
        workshops: { path: "workshops" },
        plain: { path: "plain" },
      },
    }) as any;

    const specObj = crudObj.spec();
    expect(headerNamesOf(specObj.paths["/api/workshops"].post)).toEqual([
      "X-Audit-Reason",
      "X-App-Source",
      "X-Correlation-Id",
    ]);
    expect(specObj.paths["/api/workshops"].post.parameters[2]).toEqual({
      name: "X-Correlation-Id",
      in: "header",
      required: false,
      schema: { type: "string" },
      description: "Client trace ID",
    });
    // Non-history repo still unaffected
    expect(specObj.paths["/api/plain"].post.parameters).toBeUndefined();

    // CORS preflight reflects custom actorResolver + extraHeaders
    const optRes = await invokeOptions(crudObj, "/api/workshops");
    expect(optRes.status).toBe(204);
    expect(optRes.headers["access-control-allow-headers"]).toBe(
      "Content-Type, Authorization, X-Audit-Reason, X-App-Source, X-Correlation-Id",
    );

    // Case B: function returned by createActorResolver(...)
    const fnResolver = createActorResolver({
      reasonHeader: "X-Fn-Reason",
      commentHeader: "X-Fn-Comment",
    });
    const crudFn = createServers(repos, { actorResolver: fnResolver }).crud({
      basePath: "/api",
      repos: { workshops: { path: "workshops" } },
    }) as any;

    const specFn = crudFn.spec();
    expect(headerNamesOf(specFn.paths["/api/workshops/{docId}"].patch)).toEqual([
      "X-Fn-Reason",
      "X-Fn-Comment",
    ]);
    const optResFn = await invokeOptions(crudFn, "/api/workshops");
    expect(optResFn.headers["access-control-allow-headers"]).toBe(
      "Content-Type, Authorization, X-Fn-Reason, X-Fn-Comment",
    );
  });

  test("supports openapi.historyHeaders: false to opt out, and direct generateOpenAPISpec() introspection", () => {
    const repos = buildRepos();

    // Opt-out via openapi.historyHeaders: false
    const crudOptOut = createServers(repos).crud({
      basePath: "/api",
      openapi: { historyHeaders: false },
      repos: { workshops: { path: "workshops" } },
    }) as any;

    const optOutSpec = crudOptOut.spec();
    expect(optOutSpec.paths["/api/workshops"].post.parameters).toBeUndefined();
    expect(headerNamesOf(optOutSpec.paths["/api/workshops/{docId}"].patch)).toEqual(
      [],
    );

    // Direct generateOpenAPISpec() without pre-populated entry.historyHeaders
    const directSpec = generateOpenAPISpec(
      {
        workshops: {
          name: "workshops",
          path: "workshops",
          repo: repos.workshops as any,
          schema: BaseSchema,
          systemKeys: ["docId"],
          documentKey: "docId",
          pageSize: 25,
          allowDelete: false,
        },
      },
      "/api",
    );
    expect(headerNamesOf(directSpec.paths["/api/workshops"].post)).toEqual([
      "X-History-Reason",
      "X-History-Comment",
    ]);
  });
});
