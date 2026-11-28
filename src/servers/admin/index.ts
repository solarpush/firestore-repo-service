/**
 * @module servers/admin
 *
 * Creates a static ORM admin interface served as a Firebase HTTPS function.
 *
 * Features:
 *  - Dashboard listing all registered repositories
 *  - Document list with cursor-based pagination
 *  - Create / Edit / Delete forms generated from Zod schemas
 *  - Forms map **exactly** to the repository model type
 *  - Zero JavaScript framework — plain HTML + inline CSS + vanilla JS
 *  - Body parsing for `application/x-www-form-urlencoded` (default HTML forms)
 *    and `application/json` (API clients)
 *
 * @example
 * ```ts
 * import * as functions from "firebase-functions";
 * import { z } from "zod";
 * import { createAdminServer } from "@lpdjs/firestore-repo-service/servers/admin";
 *
 * const postSchema = z.object({
 *   title:    z.string().min(1),
 *   content:  z.string(),
 *   status:   z.enum(["draft", "published"]),
 *   authorId: z.string(),
 * });
 *
 * export const adminApp = functions.https.onRequest(
 *   createAdminServer({
 *     basePath: "/admin",
 *     repos: {
 *       posts: { repo: repos.posts, schema: postSchema, path: "posts" },
 *     },
 *   })
 * );
 * ```
 */

import type { z } from "zod";
import type { HttpsOptions } from "firebase-functions/v2/https";
import type { ConfiguredRepository } from "../../repositories/types";
import type { FieldPath, RepositoryConfig } from "../../shared/types";
import type { FieldRole } from "../crud/types";
import type { HttpRequest, HttpResponse } from "../http-types";
import { type AuthExtension, isAuthExtension } from "../auth";
import type { AdminRepoEntry, RepoRegistry } from "./handlers";
import { createAdminHandlers } from "./handlers";
import type { RelationalFieldMeta } from "./renderer";
import { type Middleware, MiniRouter } from "./router";
import {
  type SecurityHeadersOptions,
  securityHeaders,
} from "../utils/security-headers";
import { resolveRegion } from "../utils/link-base";
// ---------------------------------------------------------------------------
// Public option types
// ---------------------------------------------------------------------------

/**
 * Extracts the model type `T` from a `ConfiguredRepository`.
 * Two-step inference so it survives intersection types
 * (e.g. `RepositoryConfig<...> & { schema: ZodObject }` produced by
 * `createRepositoryConfig(schema)`).
 * @internal
 */
type RepoModelType<TRepo> =
  TRepo extends ConfiguredRepository<
    infer C extends RepositoryConfig<
      any,
      any,
      any,
      any,
      any,
      any,
      any,
      any,
      any,
      any,
      any
    >
  >
    ? C extends RepositoryConfig<
        infer T,
        any,
        any,
        any,
        any,
        any,
        any,
        any,
        any,
        any,
        any
      >
      ? T
      : never
    : never;

/**
 * Configuration for a single repository in the admin server.
 *
 * @template TRepo - The `ConfiguredRepository` type; used to derive typed field names.
 *
 * If the repository was created with `createRepositoryConfig(schema)(config)`,
 * the `schema` field is optional — it is auto-detected from the repo.
 * Otherwise, pass `schema` explicitly.
 *
 * @example
 * ```ts
 * posts: {
 *   repo: repos.posts,
 *   fieldsConfig: {
 *     title:   ["create", "mutable", "filterable"],
 *     content: ["create", "mutable"],
 *     status:  ["create", "filterable"],
 *   },
 *   allowDelete: true,
 * }
 * ```
 */
export interface AdminRepoConfig<
  TRepo extends ConfiguredRepository<any> = ConfiguredRepository<any>,
> {
  /** The configured repository instance. Drives type inference for all other fields. */
  repo: TRepo;
  /**
   * Zod schema — optional when the repo was created with `createRepositoryConfig(schema)`.
   * Pass explicitly for repos created with the legacy `createRepositoryConfig<T>()` form.
   */
  schema?: z.ZodObject<any>;
  /** Firestore collection path (for display only) */
  path: string;
  /** Key used to identify documents (default: "docId") */
  documentKey?: string;
  /** Columns to display in the list view (default: all schema keys) */
  listColumns?: string[];
  /** Number of documents per page in the list view (default: 25) */
  pageSize?: number;
  /**
   * Per-field role configuration.
   * Each key is a model field (with autocomplete); the value is an array of roles.
   *
   * Roles:
   * - `"create"` — field is shown in the create form
   * - `"mutable"` — field is shown in the edit form
   * - `"filterable"` — field is shown in the filter bar
   *
   * If omitted, all schema fields are shown in all contexts.
   *
   * @example
   * ```ts
   * fieldsConfig: {
   *   title:   ["create", "mutable", "filterable"],
   *   content: ["create", "mutable"],
   *   status:  ["create", "filterable"],
   * }
   * ```
   */
  fieldsConfig?: Partial<Record<FieldPath<RepoModelType<TRepo>>, readonly FieldRole[]>>;
  /**
   * Whether to show the delete button in the list view.
   * Default: false — delete is disabled unless explicitly set to true.
   */
  allowDelete?: boolean;
  /**
   * Whether to allow bulk system-key backfill for this repository (shows the
   * Backfill action in the list view and enables `POST /:repoName/_bulk/backfill`).
   * Default: true — set to `false` to disable backfill in production.
   */
  allowBackfill?: boolean;
  /**
   * Relational action columns appended to the list table.
   * Each entry adds a dedicated button that navigates to the linked repository.
   *
   * - **type "one"** (e.g. `userId` on a post) → button links to the target
   *   document edit page: `/{targetRepo}/{value}/edit`
   * - **type "many"** (e.g. `docId` on a user) → button links to the target
   *   repo list filtered by value: `/{targetRepo}?fv_{targetKey}={value}`
   *
   * @example
   * ```ts
   * users: {
   *   repo: repos.users,
   *   relationalFields: [
   *     { key: "docId", column: "Posts" },     // many → list of posts by this user
   *   ]
   * }
   * posts: {
   *   repo: repos.posts,
   *   relationalFields: [
   *     { key: "userId", column: "Author" },   // one → edit page of the user
   *   ]
   * }
   * ```
   */
  relationalFields?: {
    /** The relation name defined in buildRepositoryRelations (or the model property name) */
    key: string;
    column: string;
  }[];
}

/**
 * HTTP Basic Auth configuration.
 * The browser will show a native login dialog.
 */
export interface BasicAuthConfig {
  type: "basic";
  /** Realm displayed in the browser login dialog */
  realm?: string;
  username: string;
  password: string;
}

/**
 * Options for `createAdminServer`.
 *
 * Made generic so TypeScript can infer the model type of each repo entry
 * and provide autocomplete + type-checking on `fieldsConfig`.
 *
 * @template TRepos - Shape of the repos map (inferred automatically at the call site)
 */
export interface AdminServerOptions<
  TRepos extends Record<string, ConfiguredRepository<any>> = Record<
    string,
    ConfiguredRepository<any>
  >,
> {
  /**
   * Base URL path of the function (e.g. "/admin").
   * Must match the path where the Firebase Function is mounted.
   * Default: "/"
   */
  basePath?: string;

  /**
   * Repository entries keyed by a display name.
   * TypeScript infers the model type from each `repo` field,
   * so `fieldsConfig` keys are typed to that model's field paths.
   *
   * @example
   * ```ts
   * repos: {
   *   posts: {
   *     repo: repos.posts,
   *     fieldsConfig: {
   *       title:   ["create", "mutable", "filterable"],
   *       content: ["create", "mutable"],
   *       status:  ["create", "filterable"],
   *     },
   *   },
   * }
   * ```
   */
  repos: { [K in keyof TRepos]: AdminRepoConfig<TRepos[K]> };

  /** Whether to parse URL-encoded bodies. Default: true. */
  parseBody?: boolean;

  /**
   * Baseline security response headers (CSP, X-Frame-Options, nosniff,
   * Referrer-Policy, Cache-Control). Enabled by default with HTML-safe
   * defaults (see {@link DEFAULT_HTML_CSP}). Pass an options object to
   * customise, or `false` to disable entirely (issues #12, #13).
   */
  securityHeaders?: SecurityHeadersOptions | false;

  /**
   * Authentication guard executed before every request.
   * - Pass an {@link AuthExtension} (e.g. result of `firebaseAuth({...})`) to
   *   wire Firebase Auth with a bundled `/__login` page and session cookie.
   * - Pass a `BasicAuthConfig` to enable HTTP Basic Auth.
   * - Pass a `Middleware` function for fully custom auth logic.
   */
  auth?: AuthExtension | BasicAuthConfig | Middleware;

  /**
   * Additional middleware functions executed after auth, before route handlers.
   */
  middleware?: Middleware[];

  /**
   * Options forwarded to `onRequest()` from `firebase-functions/v2/https`.
   * Stored on the returned handler as `.httpsOptions` for easy access.
   *
   * @example
   * ```ts
   * const handler = createAdminServer({ httpsOptions: { invoker: "public" }, ... });
   * export const admin = onRequest(handler.httpsOptions!, handler);
   * ```
   */
  httpsOptions?: HttpsOptions;
}
// ---------------------------------------------------------------------------

/** Eagerly reads the raw request body as a string */
async function readRawBody(req: HttpRequest): Promise<string> {
  if (typeof (req as any).rawBody === "string")
    return (req as any).rawBody as string;
  if (Buffer.isBuffer((req as any).rawBody))
    return ((req as any).rawBody as Buffer).toString("utf8");
  // Firebase Functions v2 / Cloud Run: body may already be parsed
  return "";
}

function parseUrlEncoded(body: string): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  if (!body) return result;
  for (const pair of body.split("&")) {
    const idx = pair.indexOf("=");
    if (idx === -1) continue;
    const key = decodeURIComponent(pair.slice(0, idx).replace(/\+/g, " "));
    const val = decodeURIComponent(pair.slice(idx + 1).replace(/\+/g, " "));
    const existing = result[key];
    if (existing === undefined) {
      result[key] = val;
    } else if (Array.isArray(existing)) {
      existing.push(val);
    } else {
      result[key] = [existing, val];
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Creates an Express-compatible request handler for the admin ORM UI.
 * Generates a complete admin interface with dashboard, lists, and CRUD forms.
 *
 * @template TRepos - Shape of the repos map (inferred automatically)
 * @param options - Admin server configuration
 * @returns Express-compatible request handler for Firebase Functions
 *
 * @example
 * ```typescript
 * // Basic admin server
 * import { onRequest } from "firebase-functions/https";
 * import { createAdminServer } from "@lpdjs/firestore-repo-service/servers/admin";
 *
 * export const admin = onRequest(
 *   createAdminServer({
 *     basePath: "/admin",
 *     repos: {
 *       users: {
 *         repo: repos.users,
 *         path: "users",
 *       },
 *       posts: {
 *         repo: repos.posts,
 *         path: "posts",
 *       },
 *     },
 *   })
 * );
 *
 * // With HTTP Basic Auth
 * export const admin = onRequest(
 *   createAdminServer({
 *     basePath: "/admin",
 *     auth: {
 *       type: "basic",
 *       realm: "Admin Area",
 *       username: "admin",
 *       password: process.env.ADMIN_PASSWORD!,
 *     },
 *     repos: { ... },
 *   })
 * );
 *
 * // With custom auth middleware
 * export const admin = onRequest(
 *   createAdminServer({
 *     auth: async (req, res, next) => {
 *       const token = req.headers?.authorization?.replace("Bearer ", "");
 *       if (!token || !(await verifyToken(token))) {
 *         res.status(401).send("Unauthorized");
 *         return;
 *       }
 *       next();
 *     },
 *     repos: { ... },
 *   })
 * );
 *
 * // Full configuration with all options
 * export const admin = onRequest(
 *   createAdminServer({
 *     basePath: "/admin",
 *     parseBody: true,                    // Parse URL-encoded bodies
 *     auth: { type: "basic", username: "admin", password: "secret" },
 *     middleware: [loggingMiddleware],    // Additional middleware
 *     repos: {
 *       posts: {
 *         repo: repos.posts,
 *         path: "posts",
 *         documentKey: "docId",           // Field used as document ID
 *         listColumns: ["title", "status", "createdAt"], // Columns in list
 *         pageSize: 25,                   // Items per page in list
 *         fieldsConfig: {
 *           title:   ["create", "mutable", "filterable"],
 *           content: ["create", "mutable"],
 *           status:  ["create", "mutable", "filterable"],
 *           userId:  ["filterable"],
 *         },
 *         allowDelete: true,              // Enable delete button
 *         relationalFields: [             // Relation navigation buttons
 *           { key: "userId", column: "Author" },    // Link to user
 *           { key: "docId", column: "Comments" },   // Link to comments list
 *         ],
 *       },
 *       users: {
 *         repo: repos.users,
 *         path: "users",
 *         fieldsConfig: {
 *           name:     ["create", "mutable"],
 *           email:    ["create", "mutable", "filterable"],
 *           isActive: ["mutable", "filterable"],
 *         },
 *         allowDelete: false,
 *         relationalFields: [
 *           { key: "docId", column: "Posts" },
 *         ],
 *       },
 *     },
 *   })
 * );
 *
 * // Routes generated automatically:
 * // GET  /admin/              → Dashboard (list of repos)
 * // GET  /admin/:repo         → Document list with pagination
 * // GET  /admin/:repo/create  → Create form
 * // POST /admin/:repo/create  → Submit create
 * // GET  /admin/:repo/:id/edit → Edit form
 * // POST /admin/:repo/:id/edit → Submit edit
 * // POST /admin/:repo/:id/delete → Delete document
 * ```
 */
export function createAdminServer<
  TRepos extends Record<string, ConfiguredRepository<any>>,
>(
  options: AdminServerOptions<TRepos>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): ((req: any, res: any) => Promise<void>) & { httpsOptions?: HttpsOptions } {
  const {
    basePath = "/",
    repos,
    parseBody = true,
    securityHeaders: securityHeadersOpt,
    auth,
    middleware: extraMiddleware = [],
    httpsOptions,
  } = options;

  // Normalise basePath: no trailing slash
  const base = basePath === "/" ? "" : basePath.replace(/\/$/, "");

  // Build the registry
  const registry: RepoRegistry = {};
  for (const [name, cfg] of Object.entries(repos)) {
    if (!cfg.repo) {
      throw new Error(`[createAdminServer] Repository "${name}" has no 'repo' defined. Did you forget to pass it or is there a circular import?`);
    }

    // Schema resolution: explicit cfg.schema > embedded in repo (createRepositoryConfig(schema))
    const resolvedSchema = cfg.schema ?? (cfg.repo as any).schema ?? null;
    if (!resolvedSchema) {
      throw new Error(
        `[createAdminServer] Repository "${name}" has no Zod schema. ` +
          `Either use createRepositoryConfig(schema)(config) or pass schema: explicitly.`,
      );
    }
    // Resolve fieldsConfig → separate arrays for runtime
    let filterableFields: string[] | undefined;
    let mutableFields: string[] | undefined;
    let createFields: string[] | undefined;
    if (cfg.fieldsConfig) {
      const fc = cfg.fieldsConfig as Record<string, readonly string[]>;
      filterableFields = [];
      mutableFields = [];
      createFields = [];
      for (const [field, roles] of Object.entries(fc)) {
        for (const role of roles) {
          if (role === "filterable") filterableFields.push(field);
          else if (role === "mutable") mutableFields.push(field);
          else if (role === "create") createFields.push(field);
        }
      }
      if (filterableFields.length === 0) filterableFields = undefined;
      if (mutableFields.length === 0) mutableFields = undefined;
      if (createFields.length === 0) createFields = undefined;
    }

    // For collection-group repos, ensure parentKeys are included in createFields
    // so the form/validation allows the user to provide them.
    const parentKeys = (() => {
      const pk = (cfg.repo as any)._parentKeys as string[] | undefined;
      return pk && pk.length > 0 ? pk : undefined;
    })();
    if (parentKeys && createFields) {
      for (const pk of parentKeys) {
        if (!createFields.includes(pk)) createFields.push(pk);
      }
    }

    const entry: AdminRepoEntry = {
      name,
      path: cfg.path,
      repo: cfg.repo,
      schema: resolvedSchema,
      documentKey: cfg.documentKey ?? "docId",
      pathKey: (cfg.repo as any)._pathKey ?? undefined,
      isGroup: !!(cfg.repo as any)._isGroup,
      parentKeys,
      documentPathTemplate:
        ((cfg.repo as any)._documentPathTemplate as string | undefined) ??
        undefined,
      createdKey: (cfg.repo as any)._createdKey ?? undefined,
      listColumns: cfg.listColumns,
      pageSize: cfg.pageSize,
      filterableFields,
      mutableFields,
      createFields,
      allowDelete: cfg.allowDelete ?? false,
      allowBackfill: cfg.allowBackfill ?? true,
      // Read history enablement from the static `_historyConfig` (no db
      // resolution) rather than the dynamic `repo.history` methods namespace.
      historyEnabled: !!(cfg.repo as any)._historyConfig?.enabled,
      historySubcollection:
        ((cfg.repo as any)._historyConfig?.enabled &&
          ((cfg.repo as any)._historySubcollection as string | undefined)) ??
        undefined,
      relationalMeta: (() => {
        if (!cfg.relationalFields || cfg.relationalFields.length === 0)
          return undefined;
        const repoRelKeys = (cfg.repo as any).relationalKeys ?? {};
        const meta: RelationalFieldMeta[] = [];
        for (const entry of cfg.relationalFields) {
          const rel = repoRelKeys[entry.key];
          if (rel) {
            meta.push({
              key: rel.sourceKey ? String(rel.sourceKey) : entry.key,
              column: entry.column,
              targetRepo: String(rel.repo),
              targetKey: String(rel.key),
              type: rel.type as "one" | "many",
            });
          }
        }
        return meta.length > 0 ? meta : undefined;
      })(),
    };
    registry[name] = entry;
  }

  const handlers = createAdminHandlers(
    registry,
    base,
    resolveRegion(httpsOptions?.region),
  );

  // ── Router ─────────────────────────────────────────────────────────────
  const router = new MiniRouter();

  // ── 0. Security headers (runs first so every response carries them) ──────
  if (securityHeadersOpt !== false) {
    router.use(
      securityHeaders(
        securityHeadersOpt === undefined ? {} : securityHeadersOpt,
      ),
    );
  }

  // ── 1. Body-parsing middleware ──────────────────────────────────────────
  if (parseBody) {
    router.use(async (req, _res, next) => {
      const r = req as unknown as HttpRequest;
      let contentType = "";
      if (r.headers) {
        for (const [k, v] of Object.entries(r.headers)) {
          if (k.toLowerCase() === "content-type") {
            contentType = (Array.isArray(v) ? v.join(",") : String(v ?? "")).toLowerCase();
            break;
          }
        }
      }
      if (contentType.includes("application/x-www-form-urlencoded")) {
        const raw =
          (await readRawBody(r)) || (typeof r.body === "string" ? r.body : "");
        if (raw !== "" || !r.body || typeof r.body !== "object") {
          (req as any).body = parseUrlEncoded(raw);
        }
      } else if (contentType.includes("application/json")) {
        const rawJson =
          typeof r.body === "string"
            ? r.body
            : r.body === undefined
              ? await readRawBody(r)
              : "";
        if (rawJson) {
          try {
            (req as any).body = JSON.parse(rawJson);
          } catch {
            /* keep as string */
          }
        }
      }
      await next();
    });
  }

  // ── 2. Auth middleware ──────────────────────────────────────────────────
  if (auth) {
    if (isAuthExtension(auth)) {
      // Mount auxiliary routes (login page, session, logout) BEFORE pushing
      // the protected middleware so they remain publicly reachable.
      for (const route of auth.routes) {
        const mountPath = `${base}${route.path}`;
        if (route.method === "GET") router.get(mountPath, route.handler);
        else router.post(mountPath, route.handler);
      }
      router.use(auth.middleware);
    } else if (typeof auth === "function") {
      // Custom middleware
      router.use(auth);
    } else {
      // HTTP Basic Auth
      const realm = auth.realm ?? "Admin";
      const expected =
        "Basic " +
        Buffer.from(`${auth.username}:${auth.password}`).toString("base64");
      router.use((req, res, next) => {
        const authorization = (req as any).headers?.["authorization"] ?? "";
        if (authorization !== expected) {
          res
            .status(401)
            .set("WWW-Authenticate", `Basic realm="${realm}"`)
            .set("Content-Type", "text/plain")
            .send("Unauthorized");
          return;
        }
        next();
      });
    }
  }

  // ── 3. Extra user middleware ────────────────────────────────────────────
  for (const mw of extraMiddleware) {
    router.use(mw);
  }

  // ── 4. Routes ─────────────────────────────────────────────────────────────
  router.get(`${base}/`, handlers.handleDashboard);
  router.get(`${base}`, handlers.handleDashboard);

  // Specific routes (with literal "_panel" / "_bulk" segments) MUST come before
  // the generic ":repoName/:id/..." routes so they take precedence.
  router.get(`${base}/:repoName/_panel`, handlers.handlePanel as any);
  router.post(`${base}/:repoName/_bulk/delete`, handlers.handleBulkDelete as any);
  router.post(`${base}/:repoName/_bulk/update`, handlers.handleBulkUpdate as any);
  router.post(`${base}/:repoName/_bulk/backfill`, handlers.handleBulkBackfill as any);

  router.get(`${base}/:repoName`, handlers.handleList);

  router.get(`${base}/:repoName/create`, handlers.handleCreateForm);
  router.post(`${base}/:repoName/create`, handlers.handleCreateSubmit as any);

  router.get(`${base}/:repoName/:id/edit`, handlers.handleEditForm as any);
  router.post(`${base}/:repoName/:id/edit`, handlers.handleEditSubmit as any);

  router.get(`${base}/:repoName/:id/history`, handlers.handleHistory as any);

  router.post(`${base}/:repoName/:id/delete`, handlers.handleDelete as any);

  // ── Request handler ─────────────────────────────────────────────────────
  const handler = async (req: HttpRequest, res: HttpResponse): Promise<void> => {
    await router.handle(req as any, res as any);
  };
  if (httpsOptions) (handler as any).httpsOptions = httpsOptions;
  return handler as ((req: any, res: any) => Promise<void>) & { httpsOptions?: HttpsOptions };
}

// Re-exports for convenience
export type { AdminRepoEntry, RepoRegistry } from "./handlers";
export { MiniRouter } from "./router";
export type { Middleware, RouteHandler } from "./router";
