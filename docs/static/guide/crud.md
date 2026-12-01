# CRUD Server

The CRUD REST API server is built via `createServers(repos).crud(...)` — a unified factory that exposes standard RESTful endpoints and advanced query APIs for all registered repositories.

**Features:**
- Auto-generated REST endpoints (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`)
- Advanced query endpoint (`POST /:repoName/query`) with `where`, `orWhere`, `orWhereGroups`, and `includes`
- Atomic batch endpoint (`POST /:repoName/batch`)
- Server-side total counting (`withTotal`) powered by Firestore `.count()` aggregation
- Automatic OpenAPI 3.1 spec (`/openapi.json`) and Scalar documentation UI (`/docs`)
- Zod schema validation for input payloads
- Hono middleware support (Auth, logging, CORS, rate-limiting)

---

## Basic setup

```typescript
import { onRequest } from "firebase-functions/v2/https";
import { createServers } from "@lpdjs/firestore-repo-service";

const servers = createServers(repos, {
  onRequest,
  httpsOptions: { invoker: "public" },
});

export const api = servers.crud({
  basePath: "/api",
  middlewares: [
    async (c, next) => {
      // Custom auth / middleware logic
      await next();
    },
  ],
  repos: {
    users: {
      path: "users",
      filterableFields: ["email", "status", "role"],
      orderableFields: ["createdAt", "name"],
      allowDelete: true,
    },
    posts: {
      path: "posts",
      allowedIncludes: ["userId"],
      allowDelete: false,
    },
  },
  openapi: {
    title: "My CRUD API",
    version: "1.0.0",
    description: "RESTful API powered by Firestore Repo Service",
  },
});
```

---

## Endpoints overview

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/:repoName` | List documents (paginated, with query filters and `withTotal`) |
| `GET` | `/:repoName/:id` | Get single document by ID |
| `POST` | `/:repoName` | Create a new document (Zod validated) |
| `PUT` | `/:repoName/:id` | Replace document |
| `PATCH` | `/:repoName/:id` | Partial update document |
| `DELETE` | `/:repoName/:id` | Delete document |
| `POST` | `/:repoName/query` | Advanced query (AND, OR groups, includes, total count) |
| `POST` | `/:repoName/batch` | Execute atomic batch write operations |
| `GET` | `/openapi.json` | OpenAPI 3.1 JSON specification |
| `GET` | `/docs` | Interactive Scalar API documentation |

---

## Listing documents (`GET /:repoName`)

Query parameters:
- `pageSize`: Number of items per page (default: 25, max: 100)
- `cursor`: Base64 cursor token for pagination
- `direction`: Pagination direction (`next` | `prev`)
- `orderBy`: Field to sort by
- `orderDir`: Sort direction (`asc` | `desc`)
- `select`: Comma-separated list of fields to project
- `includes`: Comma-separated list of relations to populate
- `withTotal`: Set to `true` to request total matching document count
- Filter params: `?field=value`, `?field__gt=10`, `?field__in=a,b`, `?field__containsAny=x,y`

**Example:**
`GET /api/users?status=active&pageSize=10&withTotal=true`

**Response:**
```json
{
  "success": true,
  "data": {
    "items": [ ... ],
    "nextCursor": "eyJ...",
    "prevCursor": null,
    "hasNextPage": true,
    "hasPrevPage": false,
    "totalCount": 142,
    "totalCountIsExact": true
  },
  "meta": {
    "pageSize": 10,
    "hasMore": true,
    "totalCount": 142,
    "totalCountIsExact": true
  }
}
```

---

## Advanced query (`POST /:repoName/query`)

Send complex filter conditions including `where` (AND), `orWhere` (simple OR), and `orWhereGroups` (compound OR).

**Request Body:**
```json
{
  "where": [["status", "==", "active"]],
  "orWhereGroups": [
    [["role", "==", "admin"], ["age", ">=", 18]],
    [["role", "==", "moderator"]]
  ],
  "orderBy": [{ "field": "createdAt", "direction": "desc" }],
  "pageSize": 10,
  "withTotal": true
}
```

**Total Count Behavior (`withTotal`):**
- **Pure AND queries & split `in` clauses**: Uses server-side `.count()` aggregation. `totalCountIsExact` is `true` (for split `array-contains-any` > 30 values, `totalCountIsExact` is `false`).
- **OR queries (`orWhere`, `orWhereGroups`)**: Uses Firestore's native `Filter.or()` server-side `.count()` aggregation when eligible (≤ 30 DNF disjunctions, compatible operators, composite indexes present) — deduplicated on the server with `totalCountIsExact: true`. Automatically falls back to parallel per-branch `.count()` aggregation (`totalCountIsExact: false`) when Firestore limits or missing composite indexes prevent native `Filter.or()`.

---

## Configuration options (`CrudServerOptions`)

| Option | Type | Description |
|---|---|---|
| `basePath` | `string` | Base path prefix (e.g., `"/api/v1"`) |
| `middlewares` | `MiddlewareHandler[]` | Custom Hono middleware array |
| `repos` | `Record<string, CrudRepoConfig>` | Per-repository configuration mapping |
| `indexesError` | `(err: { repoName, error, indexUrl, c }) => void` | Callback triggered when a Firestore missing-index error occurs |
| `onHookError` | `(ctx: CrudHookErrorContext) => void \| Promise<void>` | Callback invoked when a post-write hook (or `changesNeeded` follow-up update) throws |
| `openapi` | `OpenAPISpecOptions` | OpenAPI 3.1 documentation settings |
| `verbose` | `boolean` | Include detailed error messages in HTTP 500 responses |

---

## Per-Repository Configuration (`CrudRepoConfig`)

| Option | Type | Description |
|---|---|---|
| `path` | `string` | Collection path |
| `filterableFields` | `string[]` | List of allowed fields for filtering |
| `orderableFields` | `string[]` | List of allowed fields for ordering |
| `allowedIncludes` | `string[]` | List of relation keys allowed in `includes` |
| `allowDelete` | `boolean` | Whether `DELETE /:id` is enabled |
| `rules` | `CrudRules<TRepo>` | Per-operation authorization, before-rules & `preWrite` mutations |
| `hooks` | `CrudHooks<TRepo>` | Post-write lifecycle hooks (`afterCreate`, `afterUpdate`, `afterDelete`, `afterBatch`) |
| `pageSize` | `number` | Default page size for list requests |

---

## Before Rules & Diff Engine (`rules`)

You can define validation rules executed before document mutation (`PUT`, `PATCH`, and `POST /:repoName/batch`). The rule receives the existing document state (`before`), the simulated document state (`after`), the dictionary of modified fields (`changes`), operation type (`op`), document ID, and the Hono context (`c`).

```typescript
repos: {
  events: {
    path: "events",
    rules: [
      {
        description: "Cannot cancel an event once invoiced",
        run: ({ before, changes }) => {
          if (changes.status === "cancelled" && before.isInvoiced) {
            return false; // Rejects with 403 and the rule description
          }
          return true;
        },
      },
      {
        description: "Only admins can change event ownership",
        run: ({ changes, c }) => {
          if (changes.organizerId) {
            const user = c.get("user");
            if (user?.role !== "admin") return "Forbidden: admin role required";
          }
          return true;
        },
      },
    ],
  },
}
```

If a rule returns `false` or a string error message, the mutation is rejected with `HTTP 403 Forbidden` without writing to Firestore.

---

## Lifecycle Hooks, Mutations & Effects (`hooks`)

While `rules` govern authorization and before-validation checks, `hooks` manage both **pre-write mutations** and **post-write reactive side effects** with full model type inference from each repository:

- **`beforeCreate`** (`POST /:repoName` & batch `create`): runs after validation and `rules.create`. Mutate `ctx.body` in place to normalize or inject server-derived fields.
- **`beforeUpdate`** (`PUT/PATCH /:repoName/:id` & batch `update`): runs after validation and `rules.update`. Mutate `ctx.body` in place; `diff` is **recomputed afterward** so mutated fields are captured by `afterUpdate` / `afterBatch`.
- **`afterCreate`** (`POST /:repoName`): receives `{ user, doc, id, pathArgs, params, c }`. May optionally return a non-empty `Partial<T>` to patch the newly created document via `repo.update(...pathArgs, changes)` and return the patched document in the HTTP 201 response.
- **`afterUpdate`** (`PUT/PATCH /:repoName/:id`): receives `{ user, before, after, body, diff, id, pathArgs, params, c }`. The `diff` is **recomputed after `rules.update` and `beforeUpdate`**, so fields added or modified during pre-write are present in `diff.changes` and `diff.after`. May optionally return a non-empty `Partial<T>` to apply follow-up changes to the current document and return the final document in the HTTP 200 response.
- **`afterDelete`** (`DELETE /:repoName/:id`): receives `{ user, doc, id, pathArgs, params, c }` where `doc` is the snapshot captured prior to deletion.
- **`afterBatch`** (`POST /:repoName/batch`): called **once after `batch.commit()`** with `{ user, created, updated, deleted, params, c }` (each `updated` item carries its `diff` recomputed after pre-write mutations). If `afterBatch` is omitted, the server automatically falls back to invoking `afterCreate` / `afterUpdate` / `afterDelete` sequentially on each committed item.
- **`onAfterError`**: per-repo error callback `(err, phase) => void` invoked when any `after*` hook fails (in addition to server-wide `onHookError`).

### Built-in helpers (`mutations` & `effects`)

Aligned with `createRules` / `applyRules` / `createBeforeRules`, the package exports declarative builders ready to plug into `hooks`:

- **Pre-write mutations**: `createMutations`, `applyMutations`, `createBeforeCreateMutations`, `createBeforeUpdateMutations` (indexed by model field key plus `"*"` wildcard, with optional `operations: ["create"] | ["update"]` filter).
- **Post-write effects**: `createEffects`, `applyEffects`, `createAfterUpdateEffects` (indexed by model field key plus `"*"` wildcard, with isolated per-rule error capture via `onRuleError` and automatic `changesNeeded` aggregation).

```typescript
import {
  createAfterUpdateEffects,
  createBeforeCreateMutations,
  createBeforeUpdateMutations,
  createEffects,
  createMutations,
  withActor,
} from "@lpdjs/firestore-repo-service";

const eventMutations = createMutations<PreventionEvent>({
  proId: [
    {
      description: "Auto-accept when a pro is assigned",
      operations: ["update"],
      mutation: ({ body, diff }) => {
        if (diff.changes.proId) {
          body.status = "accepted";
          body.publicationStatus = "toRepublish";
        }
      },
    },
  ],
  "*": [
    ({ body }) => {
      if (typeof body.title === "string") body.title = body.title.trim();
    },
  ],
});

const eventEffects = createEffects<PreventionEvent, { after: PreventionEvent }>({
  status: [
    {
      description: "Notify when accepted",
      rule: ({ diff }) => diff.changes.status === "accepted",
      handler: async ({ after }) => {
        await notifyAssignment(after);
        return { notifiedAt: new Date() }; // optional follow-up patch
      },
    },
  ],
});

export const api = servers.crud({
  basePath: "/api",
  onHookError: ({ hook, repoName, id, error }) => {
    logger.error(`[CRUD ${hook}] failed on ${repoName}/${id ?? "batch"}`, error);
  },
  repos: {
    preventionEvents: {
      path: "prevention/prev_rules/prev_workshops/{workshopId}/prev_events",
      hooks: {
        beforeCreate: createBeforeCreateMutations(eventMutations),
        beforeUpdate: createBeforeUpdateMutations(eventMutations),
        afterUpdate: createAfterUpdateEffects(
          eventEffects,
          (ctx) => ({ after: ctx.after }),
          {
            onRuleError: (r) =>
              logger.error(`[afterUpdate] Effect failed: ${r.description}`, r.error),
          },
        ),
        afterBatch: async ({ updated }) => {
          // Runs ONCE after batch.commit() — ideal for deduplicating recalculations
          const workshopIds = new Set(updated.map((u) => u.pathArgs[0]));
          await withActor({ userId: "system" }, async () => {
            for (const wid of workshopIds) {
              await recalculateWorkshop(wid);
            }
          });
        },
        onAfterError: (err, phase) => {
          logger.error(`[preventionEvents:${phase}]`, err);
        },
      },
    },
  },
});
```

**Execution guarantees:**
- Every hook is **`await`ed before sending the HTTP response** (safe on Cloud Functions v2, where CPU is throttled once the response finishes).
- Post-write hook errors (and errors from follow-up `changesNeeded` patches) are **caught and routed to `hooks.onAfterError` / `onHookError`** (falling back to the Hono `logger` or `console.error`) so a committed write never returns a misleading HTTP 500.
- The `actorResolver` `AsyncLocalStorage` scope remains active during hook execution: cascading repository writes automatically inherit the HTTP actor's `_historyMeta`, or can override it with `withActor({ userId: "system" }, ...)`.

---

## Automatic History Audit Headers in OpenAPI (`historyHeaders`)

When a repository has shadow history enabled (`history: { enabled: true }` with `autoInjectMeta !== false`), the CRUD OpenAPI 3.1 generator automatically exposes the optional audit headers (`X-History-Reason`, `X-History-Comment`, or the custom header names configured in `actorResolver` / `createActorResolver`) as `in: "header"` parameters on write endpoints (`POST /:repo`, `PUT /:repo/:id`, `PATCH /:repo/:id`, `POST /:repo/batch`).

- Repositories without active shadow history (and read/delete endpoints) remain untouched.
- Disabled shadow fields (e.g. `history.shadow.fields.comment = false`) or disabled resolver headers (`commentHeader: false`) are automatically omitted.
- CORS `Access-Control-Allow-Headers` is automatically kept in sync with any custom `actorResolver` header names and `extraHeaders`.
- Customize or opt out via `openapi.historyHeaders`:

```typescript
export const api = servers.crud({
  basePath: "/api",
  openapi: {
    title: "My CRUD API",
    historyHeaders: {
      // Optional extra headers (string shorthand or full descriptor)
      extraHeaders: [
        "X-App-Source",
        { name: "X-Correlation-Id", description: "Client trace identifier" },
      ],
    },
    // Or set `historyHeaders: false` to omit history headers from OpenAPI
  },
  repos: { ... },
});
```

---

## Missing Index Detection (`indexesError` & HTTP 424)

When a complex filter or compound query requires a composite index that has not yet been built in Firestore, the CRUD server automatically catches the Firestore `FAILED_PRECONDITION` error:

1. **Invokes `indexesError` callback**: Passes `{ repoName, error, indexUrl, c }` for error tracking, alerting, or Sentry logging.
2. **Returns `HTTP 424 Failed Dependency`**: Includes the direct link to the Firebase Console index creator in the JSON response:

```json
{
  "success": false,
  "error": "The query requires a composite index.",
  "indexUrl": "https://console.firebase.google.com/v1/r/project/my-project/firestore/indexes?create_composite=..."
}
```

