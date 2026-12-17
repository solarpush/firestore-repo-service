/**
 * @module servers/create-servers
 *
 * Unified factory that pre-binds a repository mapping to all server builders
 * (admin UI, CRUD REST API, Firestore→SQL sync admin).
 *
 * The goal is purely DX: instead of repeating `repo: repos.posts` for each
 * entry — and losing strong inference on `keyof Model` paths because the key
 * `"posts"` is decoupled from the value `repos.posts` — the bound builders
 * derive the repo (and thus the model type) from the registry key:
 *
 * ```ts
 * const servers = createServers(repos, { onRequest });
 *
 * export const admin = servers.admin({
 *   basePath: "/admin",
 *   repos: {
 *     posts: { path: "posts", fieldsConfig: { title: ["create"] } },
 *     //                                       ^ typed against repos.posts model
 *   },
 * });
 *
 * export const api = servers.crud({
 *   basePath: "/api",
 *   repos: {
 *     posts: { path: "posts", allowDelete: true },
 *   },
 * });
 *
 * export const { functions } = servers.sync({
 *   deps: { firestoreTriggers, pubsubHandler, pubsub },
 *   adapter,
 *   admin: { auth: { type: "basic", username: "admin", password: "secret" } },
 * });
 * ```
 *
 * When `onRequest` is provided to `createServers`, the admin and CRUD
 * builders return a ready-to-export Cloud Function (wrapped with the
 * caller-provided `onRequest`). Otherwise they return the raw handler.
 */

import type { DocumentOptions } from "firebase-functions/v2/firestore";
import type { HttpsOptions, onRequest as OnRequestFn } from "firebase-functions/v2/https";
import type { ActorResolverOption } from "../shared/actor-context";
import { createHistoryTriggers } from "../history/triggers";
import type { HistoryTriggersConfig } from "../history/types";
import type { ConfiguredRepository } from "../repositories/types";
import { makeLazyRepo } from "../repositories/factory";
import type { FirestoreSyncConfig, OrFactory } from "../sync/types";
import { createFirestoreSync } from "../sync/create-sync";
import {
  defineMeilisearchAdapter,
  type MeilisearchAdapterOptions,
} from "../sync/adapters/meilisearch";
import {
  type AdminRepoConfig,
  type AdminServerOptions,
  createAdminServer,
} from "./admin/index";
import { createCrudServer } from "./crud/index";
import type { CrudRepoConfig, CrudServerOptions } from "./crud/types";

// ---------------------------------------------------------------------------
// Bound option types
// ---------------------------------------------------------------------------

/** Per-repo admin config with `repo` omitted (auto-bound from the registry key). */
export type BoundAdminRepoConfig<TRepo extends ConfiguredRepository<any>> = Omit<
  AdminRepoConfig<TRepo>,
  "repo"
>;

/** Per-repo CRUD config with `repo` omitted (auto-bound from the registry key). */
export type BoundCrudRepoConfig<TRepo extends ConfiguredRepository<any>> = Omit<
  CrudRepoConfig<TRepo>,
  "repo"
>;

/**
 * Admin server options for the bound builder.
 * `repos` becomes a partial record so callers can expose a subset of the
 * underlying registry, and each entry omits `repo` (injected from the key).
 */
export interface BoundAdminServerOptions<
  TRepos extends Record<string, ConfiguredRepository<any>>,
> extends Omit<AdminServerOptions<TRepos>, "repos"> {
  repos: { [K in keyof TRepos]?: BoundAdminRepoConfig<TRepos[K]> };
}

/** CRUD server options for the bound builder. */
export interface BoundCrudServerOptions<
  TRepos extends Record<string, ConfiguredRepository<any>>,
> extends Omit<CrudServerOptions<TRepos>, "repos"> {
  repos: { [K in keyof TRepos]?: BoundCrudRepoConfig<TRepos[K]> };
}

/**
 * Sync config for the bound builder — identical to `FirestoreSyncConfig`
 * but the top-level `repoMapping` argument is supplied by `createServers`.
 */
export type BoundFirestoreSyncConfig<TRepos extends Record<string, any>> =
  FirestoreSyncConfig<TRepos>;

// ---------------------------------------------------------------------------
// Shared deps
// ---------------------------------------------------------------------------

/**
 * Cloud Functions v2 options forwarded to `onDocumentWritten()` for Firestore triggers
 * (sync & history). The `document` field is omitted because the library sets it
 * itself from the collection / document path.
 */
export type TriggerOptions = Omit<DocumentOptions, "document">;

/** Optional dependencies shared across every server. */
export interface CreateServersDeps {
  /**
   * `onRequest` from `firebase-functions/v2/https`. When provided, the
   * admin/CRUD builders return a ready-to-export Cloud Function instead of
   * the raw handler. Also forwarded to the sync admin (so the bundled
   * `adminsync` Cloud Function is generated automatically).
   */
  onRequest?: typeof OnRequestFn;
  /**
   * Default `httpsOptions` applied to every server. Per-server options
   * override these defaults.
   */
  httpsOptions?: HttpsOptions;
  /**
   * Default `triggerOptions` applied to Firestore triggers (`servers.sync` & `servers.history`).
   * Per-pipeline or per-repo options override these defaults.
   */
  triggerOptions?: TriggerOptions;
  /**
   * Default `actorResolver` applied to Hono-backed servers (e.g. `servers.crud()`).
   * Per-server options override this default.
   */
  actorResolver?: ActorResolverOption;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

type RawHandler = ((req: any, res: any) => any) & {
  httpsOptions?: HttpsOptions;
};

function maybeWrap<H extends RawHandler>(
  handler: H,
  deps: CreateServersDeps,
): H | ReturnType<typeof OnRequestFn> {
  if (!deps.onRequest) return handler;
  const opts = handler.httpsOptions ?? deps.httpsOptions;
  const wrapped = opts ? deps.onRequest(opts, handler) : deps.onRequest(handler);
  // Preserve the programmatic OpenAPI accessor (CRUD's `.spec()`) on the
  // wrapped Cloud Function so a static spec export still works after wrapping.
  const spec = (handler as { spec?: unknown }).spec;
  if (typeof spec === "function") {
    (wrapped as { spec?: unknown }).spec = spec;
  }
  return wrapped;
}

function injectRepos<
  TRepos extends Record<string, ConfiguredRepository<any>>,
  TBoundCfg,
>(
  repos: TRepos,
  bound: { [K in keyof TRepos]?: TBoundCfg },
  serverName: string,
): Record<string, TBoundCfg & { repo: ConfiguredRepository<any> }> {
  const out: Record<string, any> = {};
  // Prefer the raw mapping (exposed by `createRepositoryMapping`) so we can
  // validate repo existence and wrap each repo in a lazy proxy WITHOUT
  // resolving Firestore — the db is only touched when a request handler uses a
  // repository method. Falls back to eager access for a plain repo object.
  const rawMapping: Record<string, any> | undefined = (repos as any)?.rawMapping;
  for (const [name, cfg] of Object.entries(bound)) {
    if (!cfg) continue;
    const exists = rawMapping ? name in rawMapping : !!repos[name as keyof TRepos];
    if (!exists) {
      throw new Error(
        `[createServers.${serverName}] Unknown repo "${name}" — not present in the registry passed to createServers().`,
      );
    }
    const repo = rawMapping
      ? makeLazyRepo(rawMapping[name], () => repos[name as keyof TRepos])
      : repos[name as keyof TRepos];
    out[name] = { ...(cfg as object), repo } as any;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Pre-binds a repository mapping to all server builders.
 *
 * @template TRepos - Repository registry; inferred at the call site.
 * @param repos - The repository mapping (e.g. result of `createRepositoryMapping`).
 * @param deps  - Optional shared deps (notably `onRequest` for auto-wrapping).
 *
 * @example
 * ```ts
 * import { onRequest } from "firebase-functions/v2/https";
 * import { createServers } from "@lpdjs/firestore-repo-service/servers";
 *
 * const servers = createServers(repos, { onRequest });
 *
 * export const admin = servers.admin({
 *   basePath: "/admin",
 *   repos: {
 *     posts: { path: "posts", allowDelete: true },
 *     users: { path: "users" },
 *   },
 * });
 * ```
 */
export function createServers<
  TRepos extends Record<string, ConfiguredRepository<any>>,
>(repos: TRepos, deps: CreateServersDeps = {}) {
  return {
    /**
     * Build the admin UI handler with `repo` auto-injected from each registry key.
     * Returns a Cloud Function when `onRequest` was passed to `createServers`,
     * otherwise the raw HTTP handler.
     */
    admin(options: BoundAdminServerOptions<TRepos>) {
      const fullRepos = injectRepos<TRepos, BoundAdminRepoConfig<any>>(
        repos,
        options.repos,
        "admin",
      );
      const handler = createAdminServer({
        ...options,
        repos: fullRepos as AdminServerOptions<TRepos>["repos"],
        httpsOptions: options.httpsOptions ?? deps.httpsOptions,
      });
      return maybeWrap(handler, deps);
    },

    /**
     * Build the CRUD REST API handler with `repo` auto-injected from each
     * registry key. Returns a Cloud Function when `onRequest` was passed to
     * `createServers`, otherwise the raw HTTP handler (which still exposes
     * `.spec()` and `.httpsOptions` on the raw form).
     */
    crud(options: BoundCrudServerOptions<TRepos>) {
      const fullRepos = injectRepos<TRepos, BoundCrudRepoConfig<any>>(
        repos,
        options.repos,
        "crud",
      );
      const handler = createCrudServer({
        ...options,
        repos: fullRepos as CrudServerOptions<TRepos>["repos"],
        httpsOptions: options.httpsOptions ?? deps.httpsOptions,
        actorResolver: options.actorResolver ?? deps.actorResolver,
      });
      return maybeWrap(handler, deps);
    },

    /**
     * Build the Firestore→SQL sync pipeline using the bound registry.
     * Forwards the shared `onRequest` to the sync admin config so the
     * bundled `adminsync` Cloud Function is auto-generated.
     */
    sync(config: BoundFirestoreSyncConfig<TRepos>) {
      const triggerOptions =
        deps.triggerOptions || config.triggerOptions
          ? { ...deps.triggerOptions, ...config.triggerOptions }
          : undefined;
      const merged: BoundFirestoreSyncConfig<TRepos> = {
        ...config,
        ...(triggerOptions ? { triggerOptions } : {}),
      };
      if (deps.onRequest && merged.admin && !merged.admin.onRequest) {
        merged.admin = {
          ...merged.admin,
          onRequest: deps.onRequest as any,
          httpsOptions: merged.admin.httpsOptions ?? deps.httpsOptions,
        };
      }
      return createFirestoreSync(repos, merged);
    },

    /**
     * Create a Meilisearch adapter factory strongly typed against the bound repositories.
     * Repositories and nested field paths in `indexesSettings` are automatically autocompleted
     * and type-checked without needing to supply manual generic type arguments.
     *
     * @example
     * ```ts
     * export const syncServer = servers.sync({
     *   deps: { ... },
     *   adapters: [
     *     servers.meilisearchAdapter({
     *       client: createMeilisearchClient(),
     *       indexesSettings: {
     *         adminUsers: {
     *           searchableAttributes: ["docId", "baseUser.email"],
     *         },
     *       },
     *     }),
     *   ],
     * });
     * ```
     */
    meilisearchAdapter(
      options: OrFactory<MeilisearchAdapterOptions<TRepos>>,
    ) {
      return defineMeilisearchAdapter<TRepos>(options);
    },

    /**
     * Build Firestore history (change-log) triggers for every repo whose
     * config has `history.enabled === true`. Returns the trigger map
     * (keys: `${repoName}_onHistory`).
     *
     * Triggers inherit `triggerOptions` declared on `createServers` (e.g. `region`,
     * `vpcConnector`), which can also be overridden per pipeline in `config.triggerOptions`
     * or per repository.
     *
     * @example
     * ```ts
     * import * as firestoreTriggers from "firebase-functions/v2/firestore";
     *
     * export const historyTriggers = servers.history({
     *   deps: { onDocumentWritten: firestoreTriggers.onDocumentWritten },
     *   defaults: { ttl: { days: 365 } },
     *   triggerOptions: { region: "europe-west1" },
     * });
     * // export const { posts_onHistory } = historyTriggers;
     * ```
     */
    history(config: HistoryTriggersConfig<TRepos>): Record<string, any> {
      const triggerOptions =
        deps.triggerOptions || config.triggerOptions
          ? { ...deps.triggerOptions, ...config.triggerOptions }
          : undefined;
      const merged: HistoryTriggersConfig<TRepos> = {
        ...config,
        ...(triggerOptions ? { triggerOptions } : {}),
      };
      return createHistoryTriggers(repos, merged);
    },
  };
}
