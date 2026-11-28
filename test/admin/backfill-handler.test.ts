import { plugin } from "bun";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { z } from "zod";
import type {
  SystemBackfillOptions,
  SystemBackfillResult,
} from "../../src/methods/system";

if (!(globalThis as Record<string, unknown>).__frsRawJsPluginRegistered) {
  (globalThis as Record<string, unknown>).__frsRawJsPluginRegistered = true;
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
}

const { createAdminServer } = await import("../../src/servers/admin/index");

const postSchema = z.object({
  docId: z.string(),
  title: z.string(),
});

interface MockRes {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  ended: boolean;
  status: (code: number) => MockRes;
  set: (key: string, value: string) => MockRes;
  send: (body: string) => void;
  json: (body: unknown) => void;
  end: () => void;
}

function makeRes(): MockRes {
  const res: MockRes = {
    statusCode: 200,
    headers: {},
    body: "",
    ended: false,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    set(key: string, value: string) {
      this.headers[key.toLowerCase()] = value;
      return this;
    },
    send(body: string) {
      this.body = body;
      this.ended = true;
    },
    json(body: unknown) {
      this.headers["content-type"] = "application/json; charset=utf-8";
      this.body = JSON.stringify(body);
      this.ended = true;
    },
    end() {
      this.ended = true;
    },
  };
  return res;
}

function makeReq(
  method: string,
  url: string,
  opts: {
    headers?: Record<string, string>;
    body?: unknown;
    rawBody?: string;
    query?: Record<string, string>;
  } = {},
) {
  const [path, qs] = url.split("?");
  const parsedQuery: Record<string, string> = {};
  if (qs) {
    for (const [k, v] of new URLSearchParams(qs).entries()) {
      parsedQuery[k] = v;
    }
  }
  return {
    method,
    url,
    path,
    headers: opts.headers ?? {},
    body: opts.body,
    rawBody: opts.rawBody,
    query: opts.query ?? parsedQuery,
  };
}

function makeMockRepo(
  backfillImpl: (
    options?: SystemBackfillOptions,
  ) => Promise<SystemBackfillResult>,
) {
  const calls: (SystemBackfillOptions | undefined)[] = [];
  const repo = {
    schema: postSchema,
    ref: { path: "posts" },
    query: {
      paginate: async () => ({
        data: [{ docId: "p1", title: "Hello" }],
        hasPrevPage: false,
        hasNextPage: false,
        prevCursor: undefined,
        nextCursor: undefined,
      }),
    },
    aggregate: {
      count: async () => 1,
    },
    system: {
      backfillKeys: async (options?: SystemBackfillOptions) => {
        calls.push(options);
        return await backfillImpl(options);
      },
    },
  };
  return { repo: repo as any, calls };
}

function makeServer(
  backfillImpl: (
    options?: SystemBackfillOptions,
  ) => Promise<SystemBackfillResult>,
  extraCfg: {
    allowBackfill?: boolean;
    basePath?: string;
    secondRepoBackfill?: (
      options?: SystemBackfillOptions,
    ) => Promise<SystemBackfillResult>;
  } = {},
) {
  const posts = makeMockRepo(backfillImpl);
  const repos: Record<string, any> = {
    posts: {
      repo: posts.repo,
      path: "posts",
      ...(extraCfg.allowBackfill !== undefined
        ? { allowBackfill: extraCfg.allowBackfill }
        : {}),
    },
  };
  let users: ReturnType<typeof makeMockRepo> | undefined;
  if (extraCfg.secondRepoBackfill) {
    users = makeMockRepo(extraCfg.secondRepoBackfill);
    repos.users = {
      repo: users.repo,
      path: "users",
    };
  }
  const handler = createAdminServer({
    basePath: extraCfg.basePath ?? "/admin",
    repos,
    securityHeaders: false,
  });
  return { handler, posts, users };
}

describe("admin bulk backfill handler & list UI", () => {
  const spies: Array<{ mockRestore: () => void }> = [];

  afterEach(() => {
    while (spies.length > 0) {
      spies.pop()!.mockRestore();
    }
  });

  test("normal backfill success — HTML redirect with stats and rendered success flash", async () => {
    const { handler, posts } = makeServer(async () => ({
      scanned: 12,
      written: 4,
      skipped: 8,
      failures: [],
    }));

    const postRes = makeRes();
    await handler(makeReq("POST", "/admin/posts/_bulk/backfill"), postRes);

    expect(posts.calls).toEqual([{ dryRun: false }]);
    expect(postRes.statusCode).toBe(302);
    expect(postRes.headers["location"]).toBe(
      "/admin/posts?flash=backfilled&scanned=12&written=4&skipped=8",
    );

    // Follow redirect and check rendered green success banner
    const listRes = makeRes();
    await handler(makeReq("GET", postRes.headers["location"]!), listRes);
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).toContain("alert-success");
    expect(listRes.body).toContain(
      "Backfill complete: scanned 12, updated 4, skipped 8.",
    );
  });

  test("legacy ?flash=backfilled without counts still renders cleanly", async () => {
    const { handler } = makeServer(async () => ({
      scanned: 0,
      written: 0,
      skipped: 0,
      failures: [],
    }));

    const listRes = makeRes();
    await handler(makeReq("GET", "/admin/posts?flash=backfilled"), listRes);
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).toContain("alert-success");
    expect(listRes.body).toContain("Repository backfilled successfully.");
  });

  test("normal backfill success — JSON response via Accept or Content-Type", async () => {
    const { handler, posts } = makeServer(async () => ({
      scanned: 20,
      written: 5,
      skipped: 15,
      failures: [],
    }));

    const res1 = makeRes();
    await handler(
      makeReq("POST", "/admin/posts/_bulk/backfill", {
        headers: { Accept: "application/json" },
      }),
      res1,
    );
    expect(res1.statusCode).toBe(200);
    expect(res1.headers["content-type"]).toContain("application/json");
    expect(JSON.parse(res1.body)).toEqual({
      dryRun: false,
      scanned: 20,
      written: 5,
      skipped: 15,
      failures: [],
    });

    const res2 = makeRes();
    await handler(
      makeReq("POST", "/admin/posts/_bulk/backfill", {
        headers: { "Content-Type": "application/json" },
        body: {},
      }),
      res2,
    );
    expect(res2.statusCode).toBe(200);
    expect(JSON.parse(res2.body)).toEqual({
      dryRun: false,
      scanned: 20,
      written: 5,
      skipped: 15,
      failures: [],
    });
    expect(posts.calls).toEqual([{ dryRun: false }, { dryRun: false }]);
  });

  test("partial failure — logs error, redirects to warning flash (never fake green), and returns 207 JSON", async () => {
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    spies.push(errSpy);

    const { handler } = makeServer(async () => ({
      scanned: 10,
      written: 6,
      skipped: 2,
      failures: [
        { path: "posts/bad-1", error: new Error("PERMISSION_DENIED") },
        { path: "posts/bad-2", error: new Error("INVALID_ARGUMENT") },
      ],
    }));

    // HTML flow
    const htmlRes = makeRes();
    await handler(makeReq("POST", "/admin/posts/_bulk/backfill"), htmlRes);
    expect(htmlRes.statusCode).toBe(302);
    expect(htmlRes.headers["location"]).toBe(
      "/admin/posts?flash=backfill_partial&scanned=10&written=6&skipped=2&failed=2",
    );
    expect(errSpy).toHaveBeenCalledTimes(1);

    const listRes = makeRes();
    await handler(makeReq("GET", htmlRes.headers["location"]!), listRes);
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).toContain("alert-warning");
    expect(listRes.body).not.toContain("alert-success");
    expect(listRes.body).toContain("2 failures");
    expect(listRes.body).toContain("Check server logs");

    // JSON flow
    const jsonRes = makeRes();
    await handler(
      makeReq("POST", "/admin/posts/_bulk/backfill", {
        headers: { Accept: "application/json" },
      }),
      jsonRes,
    );
    expect(jsonRes.statusCode).toBe(207);
    expect(JSON.parse(jsonRes.body)).toEqual({
      dryRun: false,
      scanned: 10,
      written: 6,
      skipped: 2,
      failures: [
        { path: "posts/bad-1", error: "PERMISSION_DENIED" },
        { path: "posts/bad-2", error: "INVALID_ARGUMENT" },
      ],
    });
  });

  test("full failure (written === 0, failures > 0) — error flash banner and 500 JSON", async () => {
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    spies.push(errSpy);

    const { handler } = makeServer(async () => ({
      scanned: 3,
      written: 0,
      skipped: 2,
      failures: [{ path: "posts/fail-1", error: new Error("DEADLINE_EXCEEDED") }],
    }));

    // HTML flow
    const htmlRes = makeRes();
    await handler(makeReq("POST", "/admin/posts/_bulk/backfill"), htmlRes);
    expect(htmlRes.statusCode).toBe(302);
    expect(htmlRes.headers["location"]).toBe(
      "/admin/posts?flash=backfill_partial&scanned=3&written=0&skipped=2&failed=1",
    );

    const listRes = makeRes();
    await handler(makeReq("GET", htmlRes.headers["location"]!), listRes);
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).toContain("alert-error");
    expect(listRes.body).not.toContain("alert-success");
    expect(listRes.body).not.toContain("alert-warning");
    expect(listRes.body).toContain("1 failure");
    expect(listRes.body).toContain("Check server logs");

    // JSON flow
    const jsonRes = makeRes();
    await handler(
      makeReq("POST", "/admin/posts/_bulk/backfill", {
        headers: { Accept: "application/json" },
      }),
      jsonRes,
    );
    expect(jsonRes.statusCode).toBe(500);
    expect(JSON.parse(jsonRes.body)).toEqual({
      dryRun: false,
      scanned: 3,
      written: 0,
      skipped: 2,
      failures: [{ path: "posts/fail-1", error: "DEADLINE_EXCEEDED" }],
    });
  });

  test("dry-run mode via query params (?dryRun=true, ?dryRun=1) and body (JSON & form)", async () => {
    const { handler, posts } = makeServer(async () => ({
      scanned: 15,
      written: 3,
      skipped: 12,
      failures: [],
    }));

    // 1. Query param ?dryRun=true (HTML)
    const r1 = makeRes();
    await handler(
      makeReq("POST", "/admin/posts/_bulk/backfill?dryRun=true"),
      r1,
    );
    expect(r1.statusCode).toBe(302);
    expect(r1.headers["location"]).toBe(
      "/admin/posts?flash=backfill_dryrun&scanned=15&written=3&skipped=12",
    );
    const listRes = makeRes();
    await handler(makeReq("GET", r1.headers["location"]!), listRes);
    expect(listRes.body).toContain(
      "Dry run complete: scanned 15, would update 3, skipped 12.",
    );

    // 2. Query param ?dryRun=1 (JSON)
    const r2 = makeRes();
    await handler(
      makeReq("POST", "/admin/posts/_bulk/backfill?dryRun=1", {
        headers: { Accept: "application/json" },
      }),
      r2,
    );
    expect(r2.statusCode).toBe(200);
    expect(JSON.parse(r2.body)).toEqual({
      dryRun: true,
      scanned: 15,
      written: 3,
      skipped: 12,
      failures: [],
    });

    // 3. JSON body { dryRun: true }
    const r3 = makeRes();
    await handler(
      makeReq("POST", "/admin/posts/_bulk/backfill", {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dryRun: true }),
      }),
      r3,
    );
    expect(r3.statusCode).toBe(200);
    expect(JSON.parse(r3.body).dryRun).toBe(true);

    // 4. Form body dryRun=1
    const r4 = makeRes();
    await handler(
      makeReq("POST", "/admin/posts/_bulk/backfill", {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        rawBody: "dryRun=1",
      }),
      r4,
    );
    expect(r4.statusCode).toBe(302);
    expect(r4.headers["location"]).toContain("flash=backfill_dryrun");

    // 5. Pre-parsed object body { dryRun: "true" }
    const r5 = makeRes();
    await handler(
      makeReq("POST", "/admin/posts/_bulk/backfill", {
        headers: { "Content-Type": "application/json" },
        body: { dryRun: "true" },
      }),
      r5,
    );
    expect(r5.statusCode).toBe(200);
    expect(JSON.parse(r5.body).dryRun).toBe(true);

    expect(posts.calls).toEqual([
      { dryRun: true },
      { dryRun: true },
      { dryRun: true },
      { dryRun: true },
      { dryRun: true },
    ]);
  });

  test("allowBackfill defaults to true and renders Backfill + Dry-run UI in list view", async () => {
    const { handler } = makeServer(async () => ({
      scanned: 1,
      written: 0,
      skipped: 1,
      failures: [],
    }));

    const listRes = makeRes();
    await handler(makeReq("GET", "/admin/posts"), listRes);
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).toContain("/admin/posts/_bulk/backfill");
    expect(listRes.body).toContain("/admin/posts/_bulk/backfill?dryRun=true");
    expect(listRes.body).toContain("Dry-run backfill");
  });

  test("allowBackfill: false returns 403 (HTML & JSON) and hides Backfill button in list view", async () => {
    const { handler, posts } = makeServer(
      async () => ({
        scanned: 1,
        written: 1,
        skipped: 0,
        failures: [],
      }),
      { allowBackfill: false },
    );

    // List view hides backfill button & forms
    const listRes = makeRes();
    await handler(makeReq("GET", "/admin/posts"), listRes);
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).not.toContain("_bulk/backfill");
    expect(listRes.body).not.toContain("data-frs-backfill-menu");

    // HTML POST rejected with 403
    const htmlRes = makeRes();
    await handler(makeReq("POST", "/admin/posts/_bulk/backfill"), htmlRes);
    expect(htmlRes.statusCode).toBe(403);
    expect(htmlRes.body).toContain("Backfill is not allowed for this repository");

    // JSON POST rejected with 403
    const jsonRes = makeRes();
    await handler(
      makeReq("POST", "/admin/posts/_bulk/backfill", {
        headers: { Accept: "application/json" },
      }),
      jsonRes,
    );
    expect(jsonRes.statusCode).toBe(403);
    expect(JSON.parse(jsonRes.body)).toEqual({
      error: "Backfill is not allowed for this repository",
    });

    // backfillKeys was never invoked
    expect(posts.calls).toHaveLength(0);
  });

  test("concurrent backfill lock — returns 409 JSON / busy redirect, isolates per repo, releases on completion & throw", async () => {
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    spies.push(errSpy);

    let resolveFirst!: (res: SystemBackfillResult) => void;
    let rejectSecond!: (err: Error) => void;
    let invocation = 0;

    const { handler, posts, users } = makeServer(
      () => {
        invocation++;
        if (invocation === 1) {
          return new Promise<SystemBackfillResult>((resolve) => {
            resolveFirst = resolve;
          });
        }
        if (invocation === 2) {
          return new Promise<SystemBackfillResult>((_resolve, reject) => {
            rejectSecond = reject;
          });
        }
        return Promise.resolve({
          scanned: 5,
          written: 1,
          skipped: 4,
          failures: [],
        });
      },
      {
        secondRepoBackfill: async () => ({
          scanned: 2,
          written: 2,
          skipped: 0,
          failures: [],
        }),
      },
    );

    // Kick off first backfill on "posts" (stays pending)
    const firstRes = makeRes();
    const firstPromise = handler(
      makeReq("POST", "/admin/posts/_bulk/backfill", {
        headers: { Accept: "application/json" },
      }),
      firstRes,
    );

    // Concurrent JSON request on same repo -> 409
    const busyJsonRes = makeRes();
    await handler(
      makeReq("POST", "/admin/posts/_bulk/backfill", {
        headers: { Accept: "application/json" },
      }),
      busyJsonRes,
    );
    expect(busyJsonRes.statusCode).toBe(409);
    expect(JSON.parse(busyJsonRes.body).error).toContain("posts");

    // Concurrent HTML request on same repo -> redirect ?flash=backfill_busy
    const busyHtmlRes = makeRes();
    await handler(makeReq("POST", "/admin/posts/_bulk/backfill"), busyHtmlRes);
    expect(busyHtmlRes.statusCode).toBe(302);
    expect(busyHtmlRes.headers["location"]).toBe(
      "/admin/posts?flash=backfill_busy",
    );

    // Rendered busy flash is a warning banner
    const busyListRes = makeRes();
    await handler(makeReq("GET", busyHtmlRes.headers["location"]!), busyListRes);
    expect(busyListRes.statusCode).toBe(200);
    expect(busyListRes.body).toContain("alert-warning");
    expect(busyListRes.body).toContain("already running");

    // Concurrent backfill on a DIFFERENT repo ("users") is NOT blocked
    const usersRes = makeRes();
    await handler(
      makeReq("POST", "/admin/users/_bulk/backfill", {
        headers: { Accept: "application/json" },
      }),
      usersRes,
    );
    expect(usersRes.statusCode).toBe(200);
    expect(users!.calls).toHaveLength(1);

    // Finish first backfill -> lock released
    resolveFirst({ scanned: 1, written: 1, skipped: 0, failures: [] });
    await firstPromise;
    expect(firstRes.statusCode).toBe(200);

    // Second backfill throws -> lock MUST still be released in finally
    const throwingRes = makeRes();
    const throwingPromise = handler(
      makeReq("POST", "/admin/posts/_bulk/backfill", {
        headers: { Accept: "application/json" },
      }),
      throwingRes,
    );
    rejectSecond(new Error("boom"));
    await throwingPromise;
    expect(throwingRes.statusCode).toBe(500);

    // Third backfill on "posts" succeeds because lock was released after throw
    const afterThrowRes = makeRes();
    await handler(
      makeReq("POST", "/admin/posts/_bulk/backfill", {
        headers: { Accept: "application/json" },
      }),
      afterThrowRes,
    );
    expect(afterThrowRes.statusCode).toBe(200);
    expect(JSON.parse(afterThrowRes.body)).toEqual({
      dryRun: false,
      scanned: 5,
      written: 1,
      skipped: 4,
      failures: [],
    });
    expect(posts.calls).toHaveLength(3);
  });

  test("HTML-escapes thrown error messages to prevent XSS (and returns JSON error for JSON clients)", async () => {
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    spies.push(errSpy);

    const xssPayload = `<img src=x onerror="alert('xss')">&<script>evil()</script>`;
    const { handler } = makeServer(async () => {
      throw new Error(xssPayload);
    });

    // HTML response must escape all special characters
    const htmlRes = makeRes();
    await handler(makeReq("POST", "/admin/posts/_bulk/backfill"), htmlRes);
    expect(htmlRes.statusCode).toBe(500);
    expect(htmlRes.headers["content-type"]).toContain("text/html");
    expect(htmlRes.body).not.toContain("<script>");
    expect(htmlRes.body).not.toContain("<img");
    expect(htmlRes.body).toContain(
      "&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt;&amp;&lt;script&gt;evil()&lt;/script&gt;",
    );

    // JSON response returns raw string inside JSON payload
    const jsonRes = makeRes();
    await handler(
      makeReq("POST", "/admin/posts/_bulk/backfill", {
        headers: { Accept: "application/json" },
      }),
      jsonRes,
    );
    expect(jsonRes.statusCode).toBe(500);
    expect(JSON.parse(jsonRes.body)).toEqual({ error: xssPayload });
  });
});
