import type {
  CollectionReference,
  Firestore,
  Query,
} from "firebase-admin/firestore";
import {
  getHistoryIdentityKeys,
  getHistoryShadowKey,
} from "../history/inject";
import { createHistoryMethods, type HistoryMethods } from "../history/read";
import { createAggregateMethods } from "../methods/aggregate";
import { createBatchMethods } from "../methods/batch";
import { createBulkMethods } from "../methods/bulk";
import { createCrudMethods } from "../methods/crud";
import { createGetMethods } from "../methods/get";
import { createQueryMethods } from "../methods/query";
import { createPopulateMethods } from "../methods/relations";
import { createSystemMethods } from "../methods/system";
import { createTransactionMethods } from "../methods/transaction";
import {
  buildDocumentRefFromTemplate,
  parsePathTemplate,
} from "../shared/path-template";
import type { RepositoryConfig } from "../shared/types";
import type { ConfiguredRepository } from "./types";

/**
 * Extract parent-key parameter names from a refCb function.
 * For `(db, postId, docId) => …` this returns `["postId"]` (everything
 * between the first param – the Firestore `db` – and the last param – the
 * document's own ID).
 * Returns an empty array when the function has ≤ 2 params (db + docId).
 * @internal
 */
function extractParentKeys(refCb: unknown): string[] {
  if (typeof refCb !== "function") return [];
  const src = refCb.toString();
  const match = src.match(/^\s*(?:function\s*\w*\s*)?\(([^)]*)\)/);
  if (!match?.[1]) return [];
  const params = match[1]
    .split(",")
    .map((p) => p.trim().replace(/\s*[:=].*$/, "").trim())
    .filter(Boolean);
  // (db, docId) → 0 parents; (db, parentId, docId) → 1 parent; etc.
  if (params.length <= 2) return [];
  return params.slice(1, -1);
}

/**
 * Build the **static** repository metadata that server/trigger builders read at
 * definition time (schema, system keys, path/group flags, history settings,
 * relational keys) directly from a raw repository **config** — i.e. without
 * resolving Firestore. Mirrors the same fields exposed by the resolved
 * repository, so it can back a {@link makeLazyRepo} overlay.
 */
export function buildRepoStaticMeta(config: any): Record<string, unknown> {
  const documentKey = (config?.documentKey as string | undefined) ?? "docId";
  const isGroup = !!config?.isGroup;
  const parsedPath = parsePathTemplate(
    typeof config?.path === "string" ? config.path : "",
    documentKey,
    isGroup,
  );
  const parentKeys =
    parsedPath.parentKeys.length > 0
      ? parsedPath.parentKeys
      : isGroup
        ? extractParentKeys(config?.refCb)
        : [];

  const systemKeys = [
    config?.documentKey,
    config?.pathKey,
    config?.createdKey,
    config?.updatedKey,
  ].filter((k): k is string => typeof k === "string");
  const historyConfig =
    config?.history && typeof config.history === "object"
      ? config.history
      : undefined;
  return {
    schema: config?.schema,
    _systemKeys: systemKeys,
    _pathKey: (config?.pathKey as string | undefined) ?? null,
    _isGroup: isGroup,
    _createdKey: (config?.createdKey as string | undefined) ?? null,
    _parentKeys: parentKeys,
    _documentPathTemplate: parsedPath.documentPathTemplate,
    _collectionId:
      typeof config?.path === "string" ? parsedPath.collectionId : null,
    relationalKeys: config?.relationalKeys,
    _historyConfig: historyConfig,
    _historyShadowKey: getHistoryShadowKey(historyConfig),
    _historyIdentityKeys: getHistoryIdentityKeys(historyConfig),
    _historySubcollection: historyConfig?.enabled
      ? (historyConfig.subcollection ?? "history")
      : undefined,
    // Collection path of a non-group repo (== resolved `ref.path`). Lets
    // trigger builders derive the document path without resolving the db.
    _collectionPath:
      typeof config?.path === "string" ? parsedPath.collectionPath : null,
  };
}

/**
 * Wrap a repository behind a lazy Proxy: **static** metadata (see
 * {@link buildRepoStaticMeta}) is served from `config` without resolving
 * Firestore, while every dynamic access (`ref`, `get`, `query`, `history.*`, …)
 * resolves the real repository on first use via `resolve()` and memoizes it.
 *
 * Lets server builders read static config at module-load time without forcing
 * `getFirestore()` — the db is only touched when a request handler actually
 * uses a repository method.
 */
export function makeLazyRepo<R>(config: any, resolve: () => R): R {
  const overlay = buildRepoStaticMeta(config);
  let resolved: R | undefined;
  const ensure = (): R => {
    const res = resolved ??= resolve();
    if (!res) {
      const path = (overlay as any)._collectionPath || "unknown";
      throw new Error(`[makeLazyRepo] Failed to resolve repository for path "${path}". The repository mapping resolved to undefined. This almost always indicates a circular import where the repository was exported as undefined.`);
    }
    return res;
  };
  return new Proxy(overlay as any, {
    get(_t, prop) {
      if (typeof prop === "string" && prop in overlay) {
        return (overlay as any)[prop];
      }
      return (ensure() as any)[prop];
    },
    has(_t, prop) {
      if (typeof prop === "string" && prop in overlay) return true;
      return prop in (ensure() as any);
    },
  }) as R;
}

/**
 * Creates a configured repository instance with all methods
 */
export function createRepository<
  T extends RepositoryConfig<any, any, any, any, any, any, any, any, any, any, any>,
>(
  db: Firestore,
  config: T,
  allRepositories: Record<string, any> = {},
): ConfiguredRepository<T> {
  const documentKey = config.documentKey as string;
  const parsedPath = parsePathTemplate(
    config.path,
    documentKey,
    !!config.isGroup,
  );
  const parentKeys =
    parsedPath.parentKeys.length > 0
      ? parsedPath.parentKeys
      : config.isGroup
        ? extractParentKeys(config.refCb)
        : [];

  // Create collection reference
  const collectionRef: CollectionReference | Query = config.isGroup
    ? db.collectionGroup(parsedPath.collectionId)
    : db.collection(parsedPath.collectionPath);

  // Keep actual collection for create operations
  const actualCollection = config.isGroup
    ? null
    : db.collection(parsedPath.collectionPath);

  // Create document reference function (auto-generated from path template when refCb is omitted)
  const documentRef =
    typeof config.refCb === "function"
      ? (...args: any[]) => (config.refCb as any)(db, ...args)
      : (...args: any[]) =>
          buildDocumentRefFromTemplate(
            db,
            parsedPath.documentPathTemplate ??
              `${parsedPath.collectionPath}/{${documentKey}}`,
            args,
          );

  // History config & shadow metadata resolution
  const historyConfig = (config as any).history as
    | { enabled: boolean; [k: string]: any }
    | undefined;
  const historyShadowKey = getHistoryShadowKey(historyConfig as any);
  const historyIdentityKeys = getHistoryIdentityKeys(historyConfig as any);

  // Create all method groups
  const getMethods = createGetMethods(
    collectionRef as Query,
    config.foreignKeys,
    actualCollection,
    documentRef,
    documentKey,
    historyShadowKey,
  );
  const queryMethods = createQueryMethods(
    collectionRef as Query,
    config.queryKeys,
    config.relationalKeys as Record<string, any> | undefined,
    allRepositories,
    historyShadowKey,
  );
  const aggregateMethods = createAggregateMethods(collectionRef as Query);
  const crudMethods = createCrudMethods(
    actualCollection,
    documentRef,
    documentKey,
    config.pathKey as string | undefined,
    config.createdKey as string | undefined,
    config.updatedKey as string | undefined,
    parentKeys,
    parsedPath.documentPathTemplate,
    historyConfig as any,
  );
  const batchMethods = createBatchMethods(
    db,
    documentRef,
    config.documentKey as string,
    config.pathKey as string | undefined,
    config.createdKey as string | undefined,
    config.updatedKey as string | undefined,
    historyConfig as any,
  );
  const transactionMethods = createTransactionMethods(
    db,
    documentRef,
    config.documentKey as string,
    config.pathKey as string | undefined,
    config.createdKey as string | undefined,
    config.updatedKey as string | undefined,
    historyConfig as any,
  );
  const bulkMethods = createBulkMethods(
    db,
    config.createdKey as string | undefined,
    config.updatedKey as string | undefined,
    historyConfig as any,
  );
  const systemMethods = createSystemMethods(
    db,
    collectionRef,
    config.documentKey as string,
    config.pathKey as string | undefined,
    config.createdKey as string | undefined,
    config.updatedKey as string | undefined,
  );
  const populateMethods = createPopulateMethods(config, allRepositories);

  // History namespace (opt-in via config.history.enabled)
  const history: HistoryMethods<any> | null =
    historyConfig?.enabled
      ? (createHistoryMethods(
          documentRef,
          [
            config.documentKey as string,
            config.pathKey as string | undefined,
            config.createdKey as string | undefined,
            config.updatedKey as string | undefined,
          ].filter((k): k is string => typeof k === "string"),
          (config as any).path ?? "(unknown)",
          historyConfig as any,
        ) as HistoryMethods<any>)
      : null;

  return {
    ref: collectionRef,
    documentRef,
    get: getMethods,
    query: queryMethods,
    aggregate: aggregateMethods,
    ...crudMethods,
    batch: batchMethods,
    transaction: transactionMethods,
    bulk: bulkMethods,
    system: systemMethods,
    ...populateMethods,
    ...(history ? { history } : {}),
    // Expose the configured history subcollection name (when history is enabled)
    // so external consumers (admin UI, etc.) can display / link it correctly.
    _historySubcollection: history
      ? (historyConfig?.subcollection ?? "history")
      : undefined,
    // Expose the raw history config so trigger builders (createHistoryTriggers)
    // can introspect `enabled`, `meta`, `include`, `exclude`, `ttl`, `subcollection`.
    // The public `history` key is intentionally the methods namespace, not the
    // config — this private field bridges the two without breaking that API.
    _historyConfig: historyConfig,
    _historyShadowKey: historyShadowKey,
    _historyIdentityKeys: historyIdentityKeys,
    // Pass through the Zod schema if one was attached via createRepositoryConfig(schema)
    schema: (config as any).schema,
    // Pass through relational keys built by buildRepositoryRelations
    relationalKeys: (config as any).relationalKeys,
    // Auto-managed keys that should never be accepted in user-provided payloads
    _systemKeys: [
      config.documentKey as string,
      config.pathKey as string | undefined,
      config.createdKey as string | undefined,
      config.updatedKey as string | undefined,
    ].filter((k): k is string => typeof k === "string"),
    // Expose pathKey name so server handlers can extract path args from documents
    _pathKey: (config.pathKey as string | undefined) ?? null,
    // Whether this is a collectionGroup repository
    _isGroup: !!config.isGroup,
    // Parent key field names auto-detected from path template or refCb signature
    _parentKeys: parentKeys,
    // Full document path template (e.g. "prevention/prev_rules/prev_workshops/{workshopId}/prev_events/{docId}")
    _documentPathTemplate: parsedPath.documentPathTemplate,
    // Resolved collection ID and collection path
    _collectionId: parsedPath.collectionId,
    _collectionPath: parsedPath.collectionPath,
    // Expose createdKey so server handlers can inject it when using set() for creates
    _createdKey: (config.createdKey as string | undefined) ?? null,
  } as unknown as ConfiguredRepository<T>;
}
