/**
 * Firestore Cloud Function triggers that publish {@link SyncEvent}s to
 * Google Cloud PubSub.
 *
 * Dependencies (`firebase-functions`, `@google-cloud/pubsub`) are injected
 * via the `deps` config property — no lazy loading or module resolution issues.
 *
 * Out-of-order delivery is handled at the application level: every event
 * carries a `version` (publish-time `Date.now()` in ms) which is propagated
 * to SQL as the `__sync_version` column. The worker's MERGE only updates a
 * row when the incoming `version` is strictly greater than the stored one —
 * so a stale event delivered after a newer one is silently skipped.
 *
 * @example
 * ```typescript
 * import { createSyncTriggers } from "@lpdjs/firestore-repo-service/sync";
 * import * as firestoreTriggers from "firebase-functions/v2/firestore";
 * import { PubSub } from "@google-cloud/pubsub";
 *
 * const triggers = createSyncTriggers(repos, {
 *   deps: { firestoreTriggers, pubsub: new PubSub() },
 *   topicPrefix: "my-sync",
 *   repos: { users: { exclude: ["password"] } },
 * });
 *
 * export const { users_onCreate, users_onUpdate, users_onDelete } = triggers;
 * ```
 */

import type { z } from "zod";
import { getHistoryShadowKey } from "../history/inject";
import { parsePathTemplate } from "../shared/path-template";
import { lazyProxy } from "./lazy";
import { serializeDocument } from "./serializer";
import type { RepoSyncConfig, SyncEvent, SyncTriggersConfig } from "./types";

const DEFAULT_TOPIC_PREFIX = "firestore-sync";

/**
 * Derive the Firestore document path pattern for a trigger.
 * Returns `null` when the collection path cannot be determined.
 */
function buildDocumentPath(
  repoName: string,
  collectionPath: string | null,
): string | null {
  if (!collectionPath) {
    console.warn(
      `[SyncTriggers] Cannot determine collection path for "${repoName}". Skipping.`,
    );
    return null;
  }

  return `${collectionPath}/{docId}`;
}

/** Static, db-free metadata needed to register a sync trigger. */
interface SyncRepoMeta {
  isGroup: boolean;
  documentKey: string;
  /** Collection path of a non-group repo. */
  collectionPath: string | null;
  /** Auto-derived document trigger path template when path is a full template. */
  documentPathTemplate: string | null;
  /** Shadow history field key to exclude automatically from synced payloads. */
  historyShadowKey: string | null;
  /** Optional Zod schema used for schema-aware flat serialization. */
  schema: z.ZodObject<any> | null;
}

function syncMetaFromConfig(cfg: any): SyncRepoMeta {
  const systemKeys = [
    cfg?.documentKey,
    cfg?.pathKey,
    cfg?.createdKey,
    cfg?.updatedKey,
  ].filter((k): k is string => typeof k === "string");
  const rawPath = typeof cfg?.path === "string" ? cfg.path : null;
  const parsed = rawPath
    ? parsePathTemplate(rawPath, cfg?.documentKey ?? "docId")
    : null;
  return {
    isGroup: !!cfg?.isGroup,
    documentKey: systemKeys[0] ?? "docId",
    collectionPath: parsed ? parsed.collectionPath : null,
    documentPathTemplate:
      parsed && (!cfg?.isGroup || parsed.collectionPath.includes("/"))
        ? parsed.documentPathTemplate
        : null,
    historyShadowKey: getHistoryShadowKey(cfg?.history),
    schema: cfg?.schema ?? null,
  };
}

function syncMetaFromRepo(repo: any): SyncRepoMeta {
  const collectionPath = repo?._collectionPath ?? repo?.ref?.path ?? null;
  const docTemplate =
    typeof repo?._documentPathTemplate === "string"
      ? repo._documentPathTemplate
      : null;
  return {
    isGroup: !!repo?._isGroup,
    documentKey: repo?._systemKeys?.[0] ?? "docId",
    collectionPath,
    documentPathTemplate:
      docTemplate && (!repo?._isGroup || (collectionPath && collectionPath.includes("/")))
        ? docTemplate
        : null,
    historyShadowKey:
      typeof repo?._historyShadowKey === "string"
        ? repo._historyShadowKey
        : getHistoryShadowKey(repo?._historyConfig),
    schema: repo?.schema ?? repo?._schema ?? null,
  };
}

/**
 * Create Firestore Cloud Functions (v2) triggers that publish
 * {@link SyncEvent}s to PubSub for each repository in `repoMapping`.
 *
 * For each non-group repository, three triggers are created:
 * - `{repoName}_onCreate` → publishes an `INSERT` event
 * - `{repoName}_onUpdate` → publishes an `UPSERT` event
 * - `{repoName}_onDelete` → publishes a `DELETE` event
 *
 * Each event carries a monotonic `version` (`Date.now()` in ms) used by
 * the worker to discard out-of-order PubSub deliveries.
 */
export function createSyncTriggers<M extends Record<string, any>>(
  repoMapping: M,
  config: SyncTriggersConfig<NoInfer<M>>,
): Record<string, any> {
  const { onDocumentWritten } = config.deps.firestoreTriggers;
  const pubsub = lazyProxy(config.deps.pubsub);

  const topicPrefix = config?.topicPrefix ?? DEFAULT_TOPIC_PREFIX;
  const triggers: Record<string, any> = {};

  // Cache topic clients so the publisher reuses the same batching state
  // for a given topic across invocations.
  const topicCache = new Map<string, any>();
  function getTopic(topicName: string): any {
    let t = topicCache.get(topicName);
    if (t) return t;
    t = (pubsub as any).topic(topicName);
    topicCache.set(topicName, t);
    return t;
  }

  async function publish(
    topicName: string,
    syncEvent: SyncEvent,
  ): Promise<void> {
    const topic = getTopic(topicName);
    await topic.publishMessage({ json: syncEvent });
  }

  // Prefer the raw mapping config (exposed by `createRepositoryMapping`) so
  // triggers register WITHOUT resolving Firestore. Falls back to introspecting
  // resolved repositories when a plain repo object is passed.
  const rawMapping: Record<string, any> | undefined = (repoMapping as any)
    ?.rawMapping;
  const entries: [string, SyncRepoMeta][] = rawMapping
    ? Object.entries(rawMapping).map(([name, cfg]) => [
        name,
        syncMetaFromConfig(cfg),
      ])
    : (Object.entries(repoMapping) as [string, any][]).map(([name, repo]) => [
        name,
        syncMetaFromRepo(repo),
      ]);

  const repoConfigsMap = config?.repos as
    | Record<string, RepoSyncConfig<string> | undefined>
    | undefined;
  const configuredKeys = Object.keys(repoConfigsMap ?? {});
  const hasExplicitRepos = configuredKeys.length > 0;

  for (const [repoName, meta] of entries) {
    if (hasExplicitRepos && (!repoConfigsMap || !(repoName in repoConfigsMap))) {
      continue;
    }

    const repoCfg = repoConfigsMap?.[repoName];

    let documentPath: string | null;

    if (meta.isGroup) {
      const resolvedGroupPath =
        repoCfg?.triggerPath ?? meta.documentPathTemplate;
      if (!resolvedGroupPath) {
        console.warn(
          `[SyncTriggers] Skipping collection-group repo "${repoName}". ` +
            "Provide a triggerPath in the sync repos config for group collections or use a full path template.",
        );
        continue;
      }
      documentPath = resolvedGroupPath;
    } else {
      documentPath =
        repoCfg?.triggerPath ??
        meta.documentPathTemplate ??
        buildDocumentPath(repoName, meta.collectionPath);
    }
    if (!documentPath) continue;

    const documentKey: string = meta.documentKey;
    const effectiveExclude = meta.historyShadowKey
      ? Array.from(new Set([...(repoCfg?.exclude ?? []), meta.historyShadowKey]))
      : repoCfg?.exclude;
    const topicName = `${topicPrefix}-${repoName}`;

    const effectiveTriggerOptions = {
      ...config?.triggerOptions,
      ...repoCfg?.triggerOptions,
    };
    const hasTriggerOptions = Object.keys(effectiveTriggerOptions).length > 0;

    const triggerHandler = async (event: any) => {
        const before = event.data?.before;
        const after = event.data?.after;

        if (!before && !after) return;

        const beforeExists = !!before?.exists;
        const afterExists = !!after?.exists;

        if (!beforeExists && afterExists) {
          // CREATE -> INSERT
          const data = after.data() as Record<string, unknown> | undefined;
          if (!data) return;

          const docId = String(data[documentKey] ?? after.id);
          const sourceData =
            data[documentKey] == null
              ? { [documentKey]: docId, ...data }
              : data;
          const serialized = serializeDocument(sourceData, {
            schema: meta.schema ?? undefined,
            exclude: effectiveExclude,
            columnMap: repoCfg?.columnMap,
            flat: repoCfg?.flat,
            transformDoc: repoCfg?.transformDoc,
          });

          const syncEvent: SyncEvent = {
            operation: "INSERT",
            repoName,
            docId,
            data: serialized,
            timestamp: new Date().toISOString(),
            version: Date.now(),
          };

          await publish(topicName, syncEvent);
        } else if (beforeExists && afterExists) {
          // UPDATE -> UPSERT
          const data = after.data() as Record<string, unknown> | undefined;
          if (!data) return;

          const docId = String(data[documentKey] ?? after.id);
          const sourceData =
            data[documentKey] == null
              ? { [documentKey]: docId, ...data }
              : data;
          const serialized = serializeDocument(sourceData, {
            schema: meta.schema ?? undefined,
            exclude: effectiveExclude,
            columnMap: repoCfg?.columnMap,
            flat: repoCfg?.flat,
            transformDoc: repoCfg?.transformDoc,
          });

          const syncEvent: SyncEvent = {
            operation: "UPSERT",
            repoName,
            docId,
            data: serialized,
            timestamp: new Date().toISOString(),
            version: Date.now(),
          };

          await publish(topicName, syncEvent);
        } else if (beforeExists && !afterExists) {
          // DELETE
          const data = before.data() as Record<string, unknown> | undefined;
          const docId = String(data?.[documentKey] ?? before.id);

          const syncEvent: SyncEvent = {
            operation: "DELETE",
            repoName,
            docId,
            data: null,
            timestamp: new Date().toISOString(),
            version: Date.now(),
          };

          await publish(topicName, syncEvent);
        }
      };

    triggers[`${repoName}_onSync`] = hasTriggerOptions
      ? onDocumentWritten(
          { document: documentPath, ...effectiveTriggerOptions } as any,
          triggerHandler,
        )
      : onDocumentWritten(documentPath, triggerHandler);
  }

  return triggers;
}
