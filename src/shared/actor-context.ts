/**
 * Request-scoped & programmatic actor context backed by `AsyncLocalStorage`.
 *
 * Uses a `globalThis[Symbol.for(...)]` singleton so separate tsup bundles
 * (`dist/index`, `dist/servers/hono`, `dist/servers/crud`, `dist/history`,
 * `dist/servers/index`) always share the exact same `AsyncLocalStorage`
 * instance.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { Context, MiddlewareHandler } from "hono";

/** Actor & audit metadata captured for history writes. */
export interface HistoryActor {
  userId?: string | null;
  userEmail?: string | null;
  reason?: string | null;
  comment?: string | null;
  extras?: Record<string, unknown>;
}

/** Function resolving the current actor lazily from a Hono `Context`. */
export type ActorResolver = (c: Context) => HistoryActor | null | undefined;

/**
 * Declarative configuration for {@link createActorResolver} so projects can
 * customize context keys, nested user property paths, and request headers
 * without writing a full resolver from scratch.
 */
export interface ActorResolverFieldConfig {
  /**
   * Hono context keys inspected in order via `c.get(key)`.
   * Default: `["user", "docsUser"]`.
   */
  contextKeys?: string[];
  /**
   * Property paths on the user object checked in order for `userId`.
   * Supports dot-notation (e.g. `"baseUser.id"`).
   * Default: `["uid", "id", "sub"]`.
   */
  userIdFields?: string[];
  /**
   * Property paths on the user object checked in order for `userEmail`.
   * Supports dot-notation (e.g. `"baseUser.email"`).
   * Default: `["email"]`.
   */
  userEmailFields?: string[];
  /**
   * HTTP header name for change reason, or `false` to disable header lookup.
   * Default: `"x-history-reason"`.
   */
  reasonHeader?: string | false;
  /**
   * HTTP header name for change comment, or `false` to disable header lookup.
   * Default: `"x-history-comment"`.
   */
  commentHeader?: string | false;
  /**
   * Optional extractor to populate `actor.extras` from `(c, user)`.
   */
  extras?: (
    c: Context,
    user: Record<string, unknown> | null,
  ) => Record<string, unknown> | undefined;
}

/**
 * Accepted by `HonoServerOptions.actorResolver`, `ApiRegistryOptions.actorResolver`,
 * `CrudServerOptions.actorResolver`, and `CreateServersDeps.actorResolver`:
 * either a custom resolver function or a declarative field-mapping config.
 */
export type ActorResolverOption = ActorResolver | ActorResolverFieldConfig;

/** Canonical default HTTP header name for change reason. */
export const DEFAULT_HISTORY_REASON_HEADER = "X-History-Reason";

/** Canonical default HTTP header name for change comment. */
export const DEFAULT_HISTORY_COMMENT_HEADER = "X-History-Comment";

/** Resolved history audit header names exposed by an `actorResolver`. */
export interface ResolvedHistoryHeaderNames {
  reasonHeader: string | false;
  commentHeader: string | false;
}

const ACTOR_RESOLVER_HEADERS_SYMBOL = Symbol.for(
  "@lpdjs/firestore-repo-service:actorResolverHeaders",
);

interface ActorStore {
  c?: Context;
  resolver?: ActorResolver;
  override?: Partial<HistoryActor>;
}

const ALS_SYMBOL = Symbol.for("@lpdjs/firestore-repo-service:actorContext");
const g = globalThis as Record<
  symbol,
  AsyncLocalStorage<ActorStore> | undefined
>;
const actorStorage = (g[ALS_SYMBOL] ??= new AsyncLocalStorage<ActorStore>());

/** Safely traverse a dot-notation path (e.g. `"baseUser.email"`) on an object. */
function readFieldPath(
  obj: Record<string, unknown>,
  path: string,
): unknown {
  if (!path.includes(".")) return obj[path];
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** Pick the first non-empty string/number value across candidate paths. */
function pickFirstString(
  obj: Record<string, unknown>,
  paths: string[],
): string | null {
  for (const p of paths) {
    const val = readFieldPath(obj, p);
    if (typeof val === "string" && val.length > 0) return val;
    if (typeof val === "number") return String(val);
  }
  return null;
}

/** Read an HTTP header safely from a Hono `Context` (tolerates minimal mocks). */
function readHeader(c: Context, name: string | false): string | undefined {
  if (name === false) return undefined;
  const headerFn = (c as any)?.req?.header;
  if (typeof headerFn !== "function") return undefined;
  const val = headerFn.call((c as any).req, name);
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

/**
 * Build an {@link ActorResolver} from a declarative field/header configuration.
 *
 * @example
 * ```ts
 * const actorResolver = createActorResolver({
 *   contextKeys: ["authUser", "user"],
 *   userIdFields: ["docId", "uid"],
 *   userEmailFields: ["baseUser.email", "email"],
 *   reasonHeader: "x-audit-reason",
 * });
 * ```
 */
export function createActorResolver(
  config: ActorResolverFieldConfig = {},
): ActorResolver {
  const contextKeys = config.contextKeys ?? ["user", "docsUser"];
  const userIdFields = config.userIdFields ?? ["uid", "id", "sub"];
  const userEmailFields = config.userEmailFields ?? ["email"];
  const reasonHeader =
    config.reasonHeader === undefined ? "x-history-reason" : config.reasonHeader;
  const commentHeader =
    config.commentHeader === undefined
      ? "x-history-comment"
      : config.commentHeader;
  const displayReasonHeader: string | false =
    config.reasonHeader === undefined
      ? DEFAULT_HISTORY_REASON_HEADER
      : config.reasonHeader;
  const displayCommentHeader: string | false =
    config.commentHeader === undefined
      ? DEFAULT_HISTORY_COMMENT_HEADER
      : config.commentHeader;
  const extrasFn = config.extras;

  const resolver: ActorResolver = (c: Context): HistoryActor | null => {
    let user: Record<string, unknown> | null = null;
    const getFn = (c as any)?.get;
    if (typeof getFn === "function") {
      for (const key of contextKeys) {
        const candidate = getFn.call(c, key);
        if (candidate && typeof candidate === "object") {
          user = candidate as Record<string, unknown>;
          break;
        }
      }
    }

    const reason = readHeader(c, reasonHeader);
    const comment = readHeader(c, commentHeader);
    const extras = extrasFn ? extrasFn(c, user) : undefined;

    if (!user) {
      if (reason === undefined && comment === undefined && !extras) {
        return null;
      }
      return {
        ...(reason !== undefined ? { reason } : {}),
        ...(comment !== undefined ? { comment } : {}),
        ...(extras ? { extras } : {}),
      };
    }

    return {
      userId: pickFirstString(user, userIdFields),
      userEmail: pickFirstString(user, userEmailFields),
      ...(reason !== undefined ? { reason } : {}),
      ...(comment !== undefined ? { comment } : {}),
      ...(extras ? { extras } : {}),
    };
  };

  Object.defineProperty(resolver, ACTOR_RESOLVER_HEADERS_SYMBOL, {
    value: {
      reasonHeader: displayReasonHeader,
      commentHeader: displayCommentHeader,
    } satisfies ResolvedHistoryHeaderNames,
    enumerable: false,
    configurable: false,
  });

  return resolver;
}

/**
 * Inspect an {@link ActorResolverOption} (declarative config object, resolver
 * created via {@link createActorResolver}, custom function, or `undefined`)
 * and return the effective history audit header names for OpenAPI / CORS.
 */
export function getActorResolverHeaders(
  option?: ActorResolverOption,
): ResolvedHistoryHeaderNames {
  if (!option) {
    return {
      reasonHeader: DEFAULT_HISTORY_REASON_HEADER,
      commentHeader: DEFAULT_HISTORY_COMMENT_HEADER,
    };
  }
  if (typeof option === "function") {
    const meta = (option as any)[ACTOR_RESOLVER_HEADERS_SYMBOL] as
      | ResolvedHistoryHeaderNames
      | undefined;
    if (meta) return { ...meta };
    return {
      reasonHeader: DEFAULT_HISTORY_REASON_HEADER,
      commentHeader: DEFAULT_HISTORY_COMMENT_HEADER,
    };
  }
  return {
    reasonHeader:
      option.reasonHeader === undefined
        ? DEFAULT_HISTORY_REASON_HEADER
        : option.reasonHeader,
    commentHeader:
      option.commentHeader === undefined
        ? DEFAULT_HISTORY_COMMENT_HEADER
        : option.commentHeader,
  };
}

/**
 * Default actor resolver compatible with Firebase JWT / `firebaseBearerAuth` /
 * custom auth middlewares setting `c.get("user")` or `c.get("docsUser")`.
 */
export const defaultActorResolver: ActorResolver = createActorResolver();

/** Normalize either a function resolver or a declarative config object. */
export function normalizeActorResolver(
  option?: ActorResolverOption,
): ActorResolver | undefined {
  if (!option) return undefined;
  return typeof option === "function" ? option : createActorResolver(option);
}

/**
 * Hono middleware mounted automatically at the top of `HonoServer`.
 * Stores `{ c, resolver }` in `AsyncLocalStorage` so downstream repository
 * writes resolve the authenticated user lazily after auth middlewares run.
 */
export function createActorContextMiddleware(
  resolver?: ActorResolverOption,
): MiddlewareHandler {
  const normalized = normalizeActorResolver(resolver);
  return async (c, next) => {
    await actorStorage.run({ c, resolver: normalized }, async () => {
      await next();
    });
  };
}

/**
 * Resolve the active {@link HistoryActor} for the current async execution
 * context, or `null` when outside any scope or when no actor is available.
 */
export function getCurrentActor(): HistoryActor | null {
  const store = actorStorage.getStore();
  if (!store) return null;

  let fromReq: HistoryActor | null | undefined = null;
  if (store.c) {
    try {
      fromReq = (store.resolver ?? defaultActorResolver)(store.c);
    } catch {
      fromReq = null;
    }
  }

  if (!fromReq && !store.override) return null;

  const merged: HistoryActor = { ...(fromReq ?? {}) };
  if (store.override) {
    if (store.override.userId !== undefined) {
      merged.userId = store.override.userId;
    }
    if (store.override.userEmail !== undefined) {
      merged.userEmail = store.override.userEmail;
    }
    if (store.override.reason !== undefined) {
      merged.reason = store.override.reason;
    }
    if (store.override.comment !== undefined) {
      merged.comment = store.override.comment;
    }
    if (store.override.extras !== undefined) {
      merged.extras = {
        ...(fromReq?.extras ?? {}),
        ...store.override.extras,
      };
    }
  }

  return merged;
}

/**
 * Execute `fn` within an isolated actor scope — ideal for crons, Pub/Sub
 * workers, scripts, and unit tests.
 *
 * @example
 * ```ts
 * await withActor({ userId: "cron:invoicing", reason: "monthly-run" }, async () => {
 *   await repos.invoices.create(payload);
 * });
 * ```
 */
export function withActor<T>(actor: HistoryActor, fn: () => T): T {
  return actorStorage.run({ override: { ...actor } }, fn);
}

/**
 * Enrich or override actor metadata (`reason`, `comment`, `extras`, …) for the
 * current active request / `withActor` scope without touching repository calls.
 *
 * Safe no-op returning `false` when called outside any active ALS scope.
 */
export function setRequestActorMeta(meta: Partial<HistoryActor>): boolean {
  const store = actorStorage.getStore();
  if (!store) return false;

  const prev = store.override ?? {};
  const nextOverride: Partial<HistoryActor> = { ...prev, ...meta };
  if (prev.extras || meta.extras) {
    nextOverride.extras = {
      ...(prev.extras ?? {}),
      ...(meta.extras ?? {}),
    };
  }
  store.override = nextOverride;
  return true;
}
