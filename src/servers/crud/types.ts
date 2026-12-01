/**
 * Type definitions for the CRUD API server.
 */

import type { z } from "zod";
import type { Context } from "hono";
import type { HttpsOptions } from "firebase-functions/v2/https";
import type { ConfiguredRepository } from "../../repositories/types";
import type { FieldPath, RepositoryConfig } from "../../shared/types";
import type { AuthUser } from "../auth";
import type { HonoServerOptions } from "../hono/types";

// ---------------------------------------------------------------------------
// OpenAPI options
// ---------------------------------------------------------------------------

/**
 * Descriptor for an extra custom HTTP header parameter emitted in OpenAPI 3.1
 * (e.g. a custom header read by `actorResolver.extras`).
 */
export interface OpenAPIHeaderParamSpec {
  /** HTTP header name (e.g. `"X-App-Source"`). */
  name: string;
  /** Optional description displayed in Scalar / OpenAPI docs. */
  description?: string;
  /** Whether the header is required (default: `false`). */
  required?: boolean;
  /** Optional JSON Schema for the header value (default: `{ type: "string" }`). */
  schema?: Record<string, unknown>;
}

/**
 * Configuration controlling which history audit headers (`in: "header"`) are
 * emitted on write endpoints (`POST`, `PUT`, `PATCH`, `POST /batch`) for
 * repositories with active shadow history (`history.enabled: true`).
 */
export interface OpenAPIHistoryHeadersConfig {
  /** Header name for change reason, or `false` to omit. Default: auto-detected from `actorResolver` (`"X-History-Reason"`). */
  reasonHeader?: string | false;
  /** Header name for change comment, or `false` to omit. Default: auto-detected from `actorResolver` (`"X-History-Comment"`). */
  commentHeader?: string | false;
  /**
   * Optional extra headers (string shorthand or full descriptor) to emit alongside
   * history headers on history-enabled write endpoints (e.g. headers read by `actorResolver.extras`).
   */
  extraHeaders?: Array<string | OpenAPIHeaderParamSpec>;
}

/**
 * Options to control OpenAPI 3.1 spec generation for the CRUD server.
 * Defined here (rather than in `./openapi`) to avoid a circular import:
 * `openapi.ts` imports types from this module.
 */
export interface OpenAPISpecOptions {
  /** Document title (default: "CRUD API") */
  title?: string;
  /** API version (default: "1.0.0") */
  version?: string;
  /** Description shown in Scalar UI / Swagger */
  description?: string;
  /** Server URLs */
  servers?: { url: string; description?: string }[];
  /** Whether the API requires auth — adds securitySchemes */
  auth?: "basic" | "bearer" | false;
  /** Path served by the JSON spec (e.g. `/openapi.json`). Default: `/openapi.json`. */
  path?: string;
  /** Path serving the documentation UI. Set to `false` to disable. Default: `/docs`. */
  docsPath?: string | false;
  /** Auth guards for the docs UI (same as HonoServer DocsAuthExtension or middleware) */
  docsAuth?: import("../hono/types").OpenAPIConfig["docsAuth"];
  /**
   * Control automatic emission of history audit header parameters (`X-History-Reason`,
   * `X-History-Comment`, or custom names from `actorResolver`) on write operations
   * (`POST`, `PUT`, `PATCH`, `POST /batch`) for repositories with active shadow history.
   *
   * - Omitted: auto-detected from `actorResolver`.
   * - `false`: disable emitting history headers in the OpenAPI spec.
   * - Object: override `reasonHeader` / `commentHeader` and/or declare `extraHeaders`.
   */
  historyHeaders?: false | OpenAPIHistoryHeadersConfig;
}

// ---------------------------------------------------------------------------
// Public option types
// ---------------------------------------------------------------------------

/**
 * Extracts the model type `T` from a `ConfiguredRepository`.
 * Uses a two-step inference so it survives intersection types
 * (e.g. `RepositoryConfig<...> & { schema: ZodObject }` produced by
 * `createRepositoryConfig(schema)`).
 * @internal
 */
export type RepoModelType<TRepo> =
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
 * Extracts the auto-managed system keys (documentKey, pathKey, createdKey, updatedKey)
 * from a `ConfiguredRepository`. These keys must never appear in create/update payloads.
 * @internal
 */
export type RepoSystemKeys<TRepo> =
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
        any,
        any,
        any,
        any,
        any,
        any,
        infer TDocKey,
        infer TPathKey,
        infer TCreatedKey,
        infer TUpdatedKey,
        any
      >
      ?
          | (TDocKey extends string ? TDocKey : never)
          | (TPathKey extends string ? TPathKey : never)
          | (TCreatedKey extends string ? TCreatedKey : never)
          | (TUpdatedKey extends string ? TUpdatedKey : never)
      : never
    : never;

/**
 * `true` when `T` is `any`  (the `0 extends (1 & T)` trick).
 * @internal
 */
type IsAny<T> = 0 extends 1 & T ? true : false;

/**
 * Allowed roles for a field in `fieldsConfig`.
 * - `"create"` — field is accepted in create requests / create form
 * - `"mutable"` — field is accepted in update requests / edit form
 * - `"filterable"` — field can be used in query filters / filter bar
 * - `"orderable"` — field can be used in `orderBy` / sort
 */
export type FieldRole = "create" | "mutable" | "filterable" | "orderable";

/**
 * Field paths on the model, **excluding** auto-managed system keys.
 * Falls back to `string` when `TRepo` is unresolved (`any`) so that plain
 * `createCrudServer({ repos: { … } })` usage doesn't produce `never[]` errors.
 * Full autocomplete is available once `TRepo` is fully inferred.
 * @internal
 */
export type UserFieldPath<TRepo> =
  IsAny<TRepo> extends true
    ? string
    : IsAny<RepoModelType<TRepo>> extends true
      ? string
      : FieldPath<Omit<RepoModelType<TRepo>, RepoSystemKeys<TRepo>>>;

/**
 * All field paths on the model (including system keys), with `any` guard.
 * Used for `filterableFields` where system-key fields are valid.
 * @internal
 */
export type RepoFieldPath<TRepo> =
  IsAny<TRepo> extends true
    ? string
    : IsAny<RepoModelType<TRepo>> extends true
      ? string
      : FieldPath<RepoModelType<TRepo>>;

/**
 * Extracts the relational-key names from a `ConfiguredRepository`.
 * Falls back to `string` when `TRepo` is unresolved (`any`).
 * @internal
 */
export type RepoRelationKeys<TRepo> =
  IsAny<TRepo> extends true
    ? string
    : TRepo extends ConfiguredRepository<
          RepositoryConfig<
            any,
            any,
            any,
            any,
            any,
            infer TRelKeys,
            any,
            any,
            any,
            any,
            any
          >
        >
      ? IsAny<TRelKeys> extends true
        ? string
        : keyof TRelKeys & string
      : string;

/**
 * Configuration for a single repository in the CRUD server.
 *
 * @template TRepo - The `ConfiguredRepository` type; used to derive typed field names.
 */
export interface CrudRepoConfig<
  TRepo extends ConfiguredRepository<any> = ConfiguredRepository<any>,
> {
  /** The configured repository instance. Drives type inference for all other fields. */
  repo: TRepo;
  /**
   * Zod schema — required when the repo was not created with `createRepositoryConfig(schema)`.
   * Used for request validation.
   */
  schema?: z.ZodObject<any>;
  /** Firestore collection path (for routing) */
  path: string;
  /** Key used to identify documents (default: "docId") */
  documentKey?: string;
  /** Number of documents per page in list endpoint (default: 25) */
  pageSize?: number;
  /**
   * Per-field role configuration.
   * Each key is a model field (with autocomplete); the value is an array of roles.
   * Object keys are inherently unique — no duplicate field entries possible.
   *
   * Roles:
   * - `"create"` — field is accepted in create requests
   * - `"mutable"` — field is accepted in update requests (PUT/PATCH)
   * - `"filterable"` — field can be used in query filters
   * - `"orderable"` — field can be used in `orderBy` / sort. When no field
   *   declares `"orderable"`, the `"filterable"` set is reused so existing
   *   configs keep sorting on their filterable fields (fail-closed: fields
   *   that are neither filterable nor orderable cannot be sorted on).
   *
   * If `fieldsConfig` is omitted, all non-system schema fields are allowed
   * for all roles, and all fields (including system keys) are filterable.
   *
   * @example
   * ```ts
   * fieldsConfig: {
   *   title:   ["create", "mutable", "filterable"],
   *   content: ["create", "mutable"],
   *   status:  ["create", "filterable"],
   *   userId:  ["filterable"],
   * }
   * ```
   */
  fieldsConfig?: Partial<Record<RepoFieldPath<TRepo>, readonly FieldRole[]>>;
  /**
   * Whether DELETE endpoint is enabled.
   * Default: false — delete is disabled unless explicitly set to true.
   */
  allowDelete?: boolean;
  /**
   * Allowed relation keys the client can request via `includes`.
   * When set, any key not in this list is silently dropped.
   * If not set, includes are disabled.
   */
  allowedIncludes?: readonly RepoRelationKeys<TRepo>[];
  /**
   * Custom validation function called before create/update.
   * Return an error message string to reject, or undefined to accept.
   */
  validate?: (
    data: Partial<RepoModelType<TRepo>>,
    operation: "create" | "update",
  ) => string | undefined | Promise<string | undefined>;
  /**
   * Per-operation authorization rules. Evaluated **after** the global `auth`
   * middleware has populated `req.user` and **before** the handler executes.
   *
   * **Default deny**: when the server has `auth` configured AND a rule for an
   * operation is omitted, that operation returns 403. Use `allowAll` from
   * `@lpdjs/firestore-repo-service/servers/auth` to explicitly open an
   * operation. When the server has no `auth`, rules are ignored.
   *
   * Each rule receives a context with the authenticated user and any
   * operation-specific payload, and returns a boolean (sync or async).
   *
   * - `list`/`get`: pre-fetch authorization. To filter rows post-fetch
   *   (row-level security on `list` results), use `filter`.
   * - `filter`: applied to every document returned by `list`/`query`/`get`.
   *   Returning `false` removes the row from the response (or yields 404 for
   *   single-doc `get`).
   *
   * @example
   * ```ts
   * rules: {
   *   list:   () => true,
   *   get:    ({ user, doc }) => doc.public || doc.authorId === user.uid,
   *   create: ({ user })      => !!user.uid,
   *   update: ({ user, doc }) => user.uid === doc.authorId,
   *   delete: ({ user, doc }) => user.claims.role === "moderator",
   *   filter: ({ user, doc }) => doc.public || doc.authorId === user.uid,
   * }
   * ```
   */
  rules?: CrudRules<TRepo>;
  /**
   * Post-write lifecycle hooks executed **after** Firestore writes commit and
   * `await`ed before the HTTP response is sent.
   *
   * Unlike `rules` (which govern pre-write authorization and `preWrite`
   * mutations), `hooks` are dedicated to side effects (recalculations,
   * notifications, cascading writes). Errors thrown by hooks are caught and
   * forwarded to `onHookError` (or the server logger) so a committed write
   * never returns a misleading HTTP 500.
   *
   * @example
   * ```ts
   * hooks: {
   *   afterCreate: async ({ doc, id, user }) => { ... },
   *   afterUpdate: async ({ before, after, diff, pathArgs }) => { ... },
   *   afterDelete: async ({ doc, id }) => { ... },
   *   afterBatch:  async ({ created, updated, deleted }) => { ... },
   * }
   * ```
   */
  hooks?: CrudHooks<TRepo>;
}

/** Return type of a diff computation comparing before and after states. */
export interface DeepDiffReturn<T> {
  /** Complete state before modification */
  before: T;
  /** Projected state after applying changes */
  after: T;
  /** Subset of keys whose value actually changed */
  changes: Partial<T>;
}

/**
 * Result returned by an authorization or before-rule.
 * - `boolean`: `true` allows the operation, `false` rejects with HTTP 403 "Forbidden".
 * - `string`: rejects with HTTP 403 and the given error reason.
 * - `{ allowed: boolean; reason?: string }`: `allowed === true` permits, `allowed === false` rejects with HTTP 403 and `reason`.
 */
export type RuleResult =
  | boolean
  | string
  | { allowed: boolean; reason?: string }
  | void;

/**
 * A business rule attached to a specific field of model `T`.
 */
export interface Rule<T> {
  description: string;
  rule: (args: {
    diff: DeepDiffReturn<T>;
    key: keyof T;
    user?: import("../auth").AuthUser;
    /** Alias for `user` for backwards compatibility with legacy rules */
    authenticatedUser?: import("../auth").AuthUser;
  }) => boolean | void | Promise<boolean | void>;
}

/**
 * Map of rules per field for model `T`.
 */
export type RulesMap<T> = Partial<Record<keyof T, Rule<T>[]>>;

/** Context passed to {@link CrudRules.list}. */
export interface CrudListRuleContext {
  user: import("../auth").AuthUser;
  query: Record<string, unknown>;
  params: Record<string, string>;
}

/** Context passed to {@link CrudRules.get}. */
export interface CrudGetRuleContext<T = Record<string, unknown>> {
  user: import("../auth").AuthUser;
  doc: T;
  params: Record<string, string>;
}

/** Context passed to {@link CrudRules.create}. */
export interface CrudCreateRuleContext<T = Record<string, unknown>> {
  user: import("../auth").AuthUser;
  body: Partial<T>;
  params: Record<string, string>;
}

/** Context passed to {@link CrudRules.update}. */
export interface CrudUpdateRuleContext<T = Record<string, unknown>> {
  user: import("../auth").AuthUser;
  doc: T;
  body: Partial<T>;
  params: Record<string, string>;
  /** Computed diff between existing document (before) and submitted changes (after) */
  diff: DeepDiffReturn<T>;
}

/** Context passed to {@link CrudRules.delete}. */
export interface CrudDeleteRuleContext<T = Record<string, unknown>> {
  user: import("../auth").AuthUser;
  doc: T;
  params: Record<string, string>;
}

/** Context passed to {@link CrudRules.filter}. */
export interface CrudFilterRuleContext<T = Record<string, unknown>> {
  user: import("../auth").AuthUser;
  doc: T;
  params: Record<string, string>;
}

/**
 * Per-repo, per-operation authorization rules.
 * @template TRepo - The configured repository (used to type `doc` and `body`).
 */
export interface CrudRules<
  TRepo extends ConfiguredRepository<any> = ConfiguredRepository<any>,
> {
  list?: (ctx: CrudListRuleContext) => RuleResult | Promise<RuleResult>;
  get?: (
    ctx: CrudGetRuleContext<RepoModelType<TRepo>>,
  ) => RuleResult | Promise<RuleResult>;
  create?: (
    ctx: CrudCreateRuleContext<RepoModelType<TRepo>>,
  ) => RuleResult | Promise<RuleResult>;
  update?: (
    ctx: CrudUpdateRuleContext<RepoModelType<TRepo>>,
  ) => RuleResult | Promise<RuleResult>;
  delete?: (
    ctx: CrudDeleteRuleContext<RepoModelType<TRepo>>,
  ) => RuleResult | Promise<RuleResult>;
  /** Row-level filter applied to every doc returned by `list` / `query` / `get`. */
  filter?: (
    ctx: CrudFilterRuleContext<RepoModelType<TRepo>>,
  ) => boolean | Promise<boolean>;
}

/** Erased rules type stored on the runtime registry entry. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyCrudRules = CrudRules<any>;

// ---------------------------------------------------------------------------
// Pre-write mutations (synchronous / async payload normalization)
// ---------------------------------------------------------------------------

/** Write operations that support pre-write mutations. */
export type CrudWriteOperation = "create" | "update";

/** Context passed to each pre-write mutation entry. */
export interface MutationContext<T> {
  /** Validated payload mutated by reference before writing to Firestore. */
  body: Partial<T>;
  /** Existing document (`null` on `create`). */
  doc: T | null;
  /** Current diff (on `create`: `before = {}`, `changes = body`). */
  diff: DeepDiffReturn<T>;
  /** Triggering field key, or `"*"` for global mutations executed on every write. */
  key: keyof T | "*";
  operation: CrudWriteOperation;
  user?: AuthUser;
}

/** Bare pre-write mutation callback. */
export type PreWriteMutationFn<T> = (
  ctx: MutationContext<T>,
) => void | Promise<void>;

/** Declarative pre-write mutation rule with description and optional operation filter. */
export interface MutationRule<T> {
  description: string;
  /** Restrict execution to `"create"` or `"update"` (default: both). */
  operations?: CrudWriteOperation[];
  mutation: PreWriteMutationFn<T>;
}

/** A single pre-write mutation entry (either a bare function or a structured rule). */
export type PreWriteMutation<T> = MutationRule<T> | PreWriteMutationFn<T>;

/**
 * Map of pre-write mutations indexed by model field key, plus an optional `"*"`
 * wildcard bucket executed on every write after per-field mutations.
 */
export type MutationsMap<T> = Partial<Record<keyof T, PreWriteMutation<T>[]>> & {
  "*"?: PreWriteMutation<T>[];
};

// ---------------------------------------------------------------------------
// Post-write effects (reactive side effects)
// ---------------------------------------------------------------------------

/** Operations that can trigger reactive effects. */
export type CrudEffectOperation = "create" | "update" | "delete";

/** Arguments passed to a {@link RuleEffect.rule} predicate. */
export interface EffectPredicateArgs<T> {
  diff: DeepDiffReturn<T>;
  key: keyof T | "*";
  operation?: CrudEffectOperation;
  user?: AuthUser;
}

/** A reactive post-write effect attached to a field (or `"*"`). */
export interface RuleEffect<T, TContext> {
  description: string;
  rule: (
    args: EffectPredicateArgs<T>,
  ) => boolean | void | Promise<boolean | void>;
  /** May return corrective fields (`Partial<T>`) to patch onto the current document. */
  handler: (
    ctx: TContext,
  ) => Promise<void | Partial<T>> | void | Partial<T>;
}

/**
 * Map of post-write effects indexed by model field key, plus an optional `"*"`
 * wildcard bucket executed after per-field effects (e.g. cross-field recalculations).
 */
export type EffectsMap<T, TContext> = Partial<
  Record<keyof T, RuleEffect<T, TContext>[]>
> & {
  "*"?: RuleEffect<T, TContext>[];
};

/** Execution outcome for a single {@link RuleEffect}. */
export interface EffectExecutionResult {
  key: string;
  description: string;
  isCalled: boolean;
  error: null | unknown;
}

/** Aggregated result returned by {@link applyEffects}. */
export interface ApplyEffectsResult<T> {
  results: EffectExecutionResult[];
  changesNeeded: Partial<T>;
  hasErrors: boolean;
}

// ---------------------------------------------------------------------------
// Lifecycle hooks (pre-write & post-write on CrudRepoConfig)
// ---------------------------------------------------------------------------

/** Context passed to {@link CrudHooks.beforeCreate}. */
export interface CrudBeforeCreateContext<T = Record<string, unknown>> {
  user: AuthUser;
  /** Validated payload mutated by reference before persisting to Firestore. */
  body: Partial<T>;
  params: Record<string, string>;
  /** Hono request context (headers, auth, etc.). */
  c: Context;
}

/** Context passed to {@link CrudHooks.beforeUpdate}. */
export interface CrudBeforeUpdateContext<T = Record<string, unknown>> {
  user: AuthUser;
  /** Existing document snapshot before update. */
  doc: T;
  /** Validated payload mutated by reference before persisting to Firestore. */
  body: Partial<T>;
  /** Current diff before `beforeUpdate` mutations. */
  diff: DeepDiffReturn<T>;
  params: Record<string, string>;
  /** Hono request context (headers, auth, etc.). */
  c: Context;
}

/** Context passed to {@link CrudHooks.afterCreate}. */
export interface CrudAfterCreateContext<T = Record<string, unknown>> {
  user: AuthUser;
  /** Created document as persisted in Firestore. */
  doc: T;
  /** Created document ID. */
  id: string;
  /** Positional Firestore document path arguments (e.g. `[docId]` or `[workshopId, docId]`). */
  pathArgs: string[];
  params: Record<string, string>;
  /** Hono request context (headers, auth, etc.). */
  c: Context;
}

/** Context passed to {@link CrudHooks.afterUpdate}. */
export interface CrudAfterUpdateContext<T = Record<string, unknown>> {
  user: AuthUser;
  /** Existing document snapshot BEFORE write. */
  before: T;
  /** Document returned AFTER write (including `preWrite` mutations). */
  after: T;
  /** Final persisted payload (after `rules.update` / `preWrite` mutations). */
  body: Partial<T>;
  /** Diff recomputed AFTER `rules.update` (`preWrite`) so mutated fields are captured. */
  diff: DeepDiffReturn<T>;
  id: string;
  /** Positional Firestore document path arguments (e.g. `[docId]` or `[workshopId, eventId]`). */
  pathArgs: string[];
  params: Record<string, string>;
  /** Hono request context (headers, auth, etc.). */
  c: Context;
}

/** Context passed to {@link CrudHooks.afterDelete}. */
export interface CrudAfterDeleteContext<T = Record<string, unknown>> {
  user: AuthUser;
  /** Deleted document snapshot captured before deletion. */
  doc: T;
  id: string;
  /** Positional Firestore document path arguments. */
  pathArgs: string[];
  params: Record<string, string>;
  /** Hono request context (headers, auth, etc.). */
  c: Context;
}

/** Created item metadata passed inside {@link CrudAfterBatchContext.created}. */
export interface CrudAfterBatchCreatedItem<T = Record<string, unknown>> {
  id: string;
  pathArgs: string[];
  doc: T;
}

/** Updated item metadata passed inside {@link CrudAfterBatchContext.updated}. */
export interface CrudAfterBatchUpdatedItem<T = Record<string, unknown>> {
  id: string;
  pathArgs: string[];
  before: T;
  /** Projected state after applying the final payload (including `preWrite` mutations). */
  after: T;
  body: Partial<T>;
  /** Diff recomputed AFTER `rules.update` (`preWrite`). */
  diff: DeepDiffReturn<T>;
}

/** Deleted item metadata passed inside {@link CrudAfterBatchContext.deleted}. */
export interface CrudAfterBatchDeletedItem<T = Record<string, unknown>> {
  id: string;
  pathArgs: string[];
  doc: T;
}

/** Context passed to {@link CrudHooks.afterBatch}. */
export interface CrudAfterBatchContext<T = Record<string, unknown>> {
  user: AuthUser;
  created: Array<CrudAfterBatchCreatedItem<T>>;
  updated: Array<CrudAfterBatchUpdatedItem<T>>;
  deleted: Array<CrudAfterBatchDeletedItem<T>>;
  params: Record<string, string>;
  /** Hono request context (headers, auth, etc.). */
  c: Context;
}

/**
 * Per-repo post-write lifecycle hooks.
 *
 * All hooks are `await`ed before sending the HTTP response (critical on
 * Cloud Functions v2 where CPU is throttled once the response finishes) while
 * the `actorResolver` `AsyncLocalStorage` scope is still active.
 *
 * @template TRepo - The configured repository (used to type `doc`, `before`, `after`, `body`, `diff`).
 */
export interface CrudHooks<
  TRepo extends ConfiguredRepository<any> = ConfiguredRepository<any>,
> {
  /**
   * Called after schema validation and `rules.create` pass, right before
   * persisting the new document (`POST /:repoName` and batch `create`).
   * Mutate `ctx.body` in place to normalize or inject server-derived fields.
   */
  beforeCreate?: (
    ctx: CrudBeforeCreateContext<RepoModelType<TRepo>>,
  ) => void | Promise<void>;
  /**
   * Called after schema validation and `rules.update` pass, right before
   * persisting the update (`PUT/PATCH /:repoName/:id` and batch `update`).
   * Mutate `ctx.body` in place; `diff` is recomputed afterward for `afterUpdate` / `afterBatch`.
   */
  beforeUpdate?: (
    ctx: CrudBeforeUpdateContext<RepoModelType<TRepo>>,
  ) => void | Promise<void>;
  /**
   * Called after a document is created (`POST /:repoName`).
   * Returning a non-empty `Partial<T>` patches the newly created document via
   * `repo.update(...pathArgs, changes)` and returns the updated document in the response.
   */
  afterCreate?: (
    ctx: CrudAfterCreateContext<RepoModelType<TRepo>>,
  ) =>
    | Promise<void | Partial<RepoModelType<TRepo>>>
    | void
    | Partial<RepoModelType<TRepo>>;
  /**
   * Called after a document is updated (`PUT/PATCH /:repoName/:id`).
   * Returning a non-empty `Partial<T>` patches the updated document via
   * `repo.update(...pathArgs, changes)` and returns the final document in the response.
   */
  afterUpdate?: (
    ctx: CrudAfterUpdateContext<RepoModelType<TRepo>>,
  ) =>
    | Promise<void | Partial<RepoModelType<TRepo>>>
    | void
    | Partial<RepoModelType<TRepo>>;
  /**
   * Called after a document is deleted (`DELETE /:repoName/:id`).
   */
  afterDelete?: (
    ctx: CrudAfterDeleteContext<RepoModelType<TRepo>>,
  ) => Promise<void> | void;
  /**
   * Called ONCE after `batch.commit()` (`POST /:repoName/batch`).
   * When omitted, the server falls back to calling `afterCreate` / `afterUpdate` /
   * `afterDelete` sequentially on each committed item.
   */
  afterBatch?: (
    ctx: CrudAfterBatchContext<RepoModelType<TRepo>>,
  ) => Promise<void> | void;
  /**
   * Per-repo error callback for `after*` hooks (and follow-up `changesNeeded`
   * patches), since the primary Firestore write has already committed.
   */
  onAfterError?: (
    err: unknown,
    phase: CrudHookName,
  ) => void | Promise<void>;
}

/** Erased hooks type stored on the runtime registry entry. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyCrudHooks = CrudHooks<any>;

/** Hook name reported to {@link CrudHookErrorCallback}. */
export type CrudHookName =
  | "afterCreate"
  | "afterUpdate"
  | "afterDelete"
  | "afterBatch";

/** Context provided to {@link CrudServerOptions.onHookError} when a post-write hook throws. */
export interface CrudHookErrorContext {
  /** Hook that threw (or whose follow-up `changesNeeded` update failed). */
  hook: CrudHookName;
  /** Repository name in the CRUD registry. */
  repoName: string;
  /** Firestore collection path. */
  path: string;
  /** Document ID (present for single-doc hooks and batch fallback; undefined for `afterBatch`). */
  id?: string;
  /** Positional path args (present for single-doc hooks and batch fallback; undefined for `afterBatch`). */
  pathArgs?: string[];
  /** Authenticated user (or `null` when auth is off). */
  user: AuthUser | null;
  /** The thrown error. */
  error: unknown;
  /** Hono request context. */
  c: Context;
}

/**
 * Callback invoked when a CRUD post-write hook throws an error.
 * Because the primary Firestore write is already committed, the HTTP request
 * still succeeds and this callback lets you log / alert without returning a 500.
 */
export type CrudHookErrorCallback = (
  ctx: CrudHookErrorContext,
) => void | Promise<void>;

/**
 * Internal repo entry for the CRUD server.
 */
export interface CrudRepoEntry {
  name: string;
  path: string;
  repo: ConfiguredRepository<
    RepositoryConfig<any, any, any, any, any, any, any, any, any, any, any>
  >;
  schema: z.ZodObject<any>;
  /** Keys automatically managed by Firestore (docId, path, timestamps) — excluded from create/update payloads */
  systemKeys: string[];
  documentKey: string;
  /** Field name that stores the full Firestore document path (e.g. "documentPath") */
  pathKey?: string;
  /** Whether this repo is a collection group (subcollection) */
  isGroup?: boolean;
  /** Parent key field names needed to build a subcollection document ref (auto-detected from path template or refCb) */
  parentKeys?: string[];
  /** Full Firestore document path pattern with `{param}` placeholders */
  documentPathTemplate?: string;
  /** Field name for the creation timestamp (auto-set on create) */
  createdKey?: string;
  pageSize: number;
  /** Resolved from fieldsConfig: fields with role "filterable" */
  filterableFields?: string[];
  /** Resolved from fieldsConfig: fields with role "orderable" (falls back to filterableFields) */
  orderableFields?: string[];
  /** Resolved from fieldsConfig: fields with role "mutable" */
  mutableFields?: string[];
  /** Resolved from fieldsConfig: fields with role "create" */
  createFields?: string[];
  allowDelete: boolean;
  allowedIncludes?: string[];
  validate?: (
    data: any,
    operation: "create" | "update",
  ) => string | undefined | Promise<string | undefined>;
  /** Per-operation authorization rules (see {@link CrudRules}). */
  rules?: AnyCrudRules;
  /** Post-write lifecycle hooks (see {@link CrudHooks}). */
  hooks?: AnyCrudHooks;
  /**
   * Active history shadow header flags (auto-detected when `history.enabled`
   * is true, `autoInjectMeta !== false`, and shadow storage is active).
   * Used by OpenAPI generation to emit optional audit headers on write endpoints.
   */
  historyHeaders?: {
    reason: boolean;
    comment: boolean;
  };
}

export type CrudRepoRegistry = Record<string, CrudRepoEntry>;

/**
 * Options for `createCrudServer`.
 *
 * Made generic so TypeScript can infer the model type of each repo entry
 * and provide autocomplete + type-checking on `filterableFields`, `mutableFields`,
 * `createFields`, and `allowedIncludes`.
 *
 * @template TRepos - Shape of the repos map (inferred automatically at the call site)
 */
export interface CrudServerOptions<
  TRepos extends Record<string, ConfiguredRepository<any>> = Record<
    string,
    ConfiguredRepository<any>
  >,
> extends Omit<HonoServerOptions<any>, "routes" | "api" | "openapi"> {
  /**
   * Repository entries keyed by a name (used as route prefix).
   * TypeScript infers the model type from each `repo` field,
   * so `fieldsConfig` keys and `allowedIncludes` are typed to that model.
   *
   * @example
   * ```ts
   * repos: {
   *   posts: {
   *     repo: repos.posts,
   *     path: "posts",
   *     fieldsConfig: {
   *       title:   ["create", "mutable", "filterable"],
   *       content: ["create", "mutable"],
   *       status:  ["create", "filterable"],
   *       userId:  ["filterable"],
   *     },
   *     allowDelete: true,
   *   },
   * }
   * ```
   */
  repos: { [K in keyof TRepos]: CrudRepoConfig<TRepos[K]> };

  /** Whether to parse JSON bodies. Default: true. */
  parseBody?: boolean;

  /**
   * Baseline security response headers (X-Frame-Options, nosniff,
   * Referrer-Policy, Cache-Control, optional CSP). Enabled by default; for
   * this JSON API the CSP is omitted unless you provide one (so the bundled
   * `/__docs` UI keeps working). Pass an options object to customise or
   * `false` to disable (issue #12).
   */
  securityHeaders?: import("../utils/security-headers").SecurityHeadersOptions | false;

  /**
   * Whether to include detailed error messages in responses.
   * Default: false (production-safe).
   */
  verbose?: boolean;

  /**
   * OpenAPI documentation options.
   * Set to `false` to disable spec generation & doc endpoints entirely.
   * When unset or an object, `/__spec.json` and `/__docs` routes are exposed.
   */
  openapi?: OpenAPISpecOptions | false;

  /**
   * Options forwarded to `onRequest()` from `firebase-functions/v2/https`.
   * Stored on the returned handler as `.httpsOptions` for easy access.
   *
   * @example
   * ```ts
   * const handler = createCrudServer({ httpsOptions: { invoker: "public" }, ... });
   * export const crud = onRequest(handler.httpsOptions!, handler);
   * ```
   */
  httpsOptions?: HttpsOptions;

  /**
   * Callback invoked whenever a missing Firestore composite index error is detected.
   * Useful for logging or writing the missing index URL into a Firestore collection for alerting / auto-provisioning.
   *
   * @example
   * ```ts
   * createCrudServer({
   *   indexesError: async ({ indexUrl, repoName, path }) => {
   *     await db.collection("missing_indexes").add({ indexUrl, repoName, path, createdAt: new Date() });
   *   },
   *   repos: { ... },
   * })
   * ```
   */
  indexesError?: IndexErrorCallback;

  /**
   * Alias for {@link indexesError}.
   */
  onIndexError?: IndexErrorCallback;

  /**
   * Callback invoked when a post-write lifecycle hook (`afterCreate`,
   * `afterUpdate`, `afterDelete`, `afterBatch`) or its optional `changesNeeded`
   * follow-up update throws.
   *
   * Because the primary Firestore write has already committed, hook errors are
   * caught so the client does not receive a misleading HTTP 500. When omitted,
   * errors are logged via the server `logger` (if configured) or `console.error`.
   */
  onHookError?: CrudHookErrorCallback;
}

/**
 * Context provided to the `indexesError` callback when a Firestore query fails due to a missing composite index.
 */
export interface IndexErrorContext {
  /** The generated or extracted Firebase Console URL to create the required index */
  indexUrl: string;
  /** Name of the repository where the index error occurred */
  repoName: string;
  /** Firestore collection path */
  path: string;
  /** Whether the query was on a collection-group */
  isGroup: boolean;
  /** Active query filters when the error occurred */
  filters: import("../admin/components/types").FilterState[];
  /** Active sort / orderBy when the error occurred */
  sort?: import("../admin/components/types").SortState;
  /** Original raw error object thrown by Firestore */
  error: unknown;
  /** Hono Context (provides access to req, headers, auth user, etc.) */
  c?: any;
  /**
   * `true` when the missing index only affected the native `Filter.or().count()`
   * optimization and the request still succeeded (`200 OK`) via the branch-sum
   * fallback (`totalCountIsExact: false`). `undefined` for fatal `424` index errors.
   */
  nonFatal?: boolean;
}

/**
 * Callback invoked when a missing Firestore index error occurs.
 * Can be asynchronous (e.g. to write the index link into a Firestore collection).
 */
export type IndexErrorCallback = (
  ctx: IndexErrorContext,
) => void | Promise<void>;

// ---------------------------------------------------------------------------
// Response types

/**
 * Standard API response wrapper.
 */
export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  /**
   * Discriminator for known error categories. Currently:
   * - "index" → Firestore composite index missing; see `indexUrl`.
   */
  errorType?: "index";
  /**
   * Firebase Console URL to create the missing composite index.
   * Always present when `errorType === "index"`. The CRUD server fills this in
   * even for collection-group queries, where the Firestore SDK does not
   * include the link in the error message.
   */
  indexUrl?: string;
  meta?: {
    total?: number;
    totalCount?: number;
    totalCountIsExact?: boolean;
    page?: number;
    pageSize?: number;
    hasMore?: boolean;
    cursor?: string | null;
  };
}

/**
 * List response data.
 */
export interface ListResponseData<T = unknown> {
  items: T[];
  /** Cursor for next page (null if none) */
  nextCursor?: Record<string, unknown> | null;
  /** Cursor for previous page (null if none) */
  prevCursor?: Record<string, unknown> | null;
  /** Whether there is a next page */
  hasNextPage: boolean;
  /** Whether there is a previous page */
  hasPrevPage: boolean;
  /** Total count of items matching the query (when withTotal is true) */
  totalCount?: number;
  /** Whether totalCount is exact (true) or estimated via branch-sum fallback (false) */
  totalCountIsExact?: boolean;
}

/**
 * Query request body for POST /query endpoint.
 * Supports advanced filtering with OR conditions.
 */
export interface QueryRequestBody {
  /**
   * AND conditions: all must match.
   * @example [["status", "==", "published"], ["views", ">=", 100]]
   */
  where?: [string, string, unknown][];
  /**
   * Simple OR: each clause is independently OR'd.
   * Base `where` conditions are applied to every OR branch.
   * @example [["status", "==", "draft"], ["status", "==", "published"]]
   */
  orWhere?: [string, string, unknown][];
  /**
   * Advanced OR groups: each group is AND'd internally, groups are OR'd.
   * Base `where` conditions are applied to every group.
   * @example [[["type", "==", "A"], ["active", "==", true]], [["type", "==", "B"]]]
   */
  orWhereGroups?: [string, string, unknown][][];
  /**
   * Order by fields.
   * @example [{ "field": "createdAt", "direction": "desc" }]
   */
  orderBy?: { field: string; direction?: "asc" | "desc" }[];
  /**
   * Fields to select (projection).
   * @example ["title", "status", "createdAt"]
   */
  select?: string[];
  /**
   * Number of items per page (min 1, max 1000).
   * @default 25
   */
  pageSize?: number;
  /**
   * Cursor for pagination (JSON object or stringified JSON).
   */
  cursor?: string | Record<string, unknown>;
  /**
   * Direction of pagination (default: "next").
   */
  direction?: "next" | "prev";
  /**
   * Relations to include (populate).
   * Each entry is either a relation key (string) or a config object.
   * @example ["author", { "relation": "comments", "select": ["text"] }]
   */
  includes?: (string | { relation: string; select?: string[] })[];
  /**
   * Whether to calculate and return total count of matching items.
   */
  withTotal?: boolean;
}
