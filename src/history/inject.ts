/**
 * Shadow metadata injection, resolution, and read-stripping helpers for the
 * history module.
 *
 * Writes actor metadata from the cross-bundle `AsyncLocalStorage` context into
 * a configurable shadow object (default `_historyMeta`) on Firestore documents
 * without requiring any changes to model Zod schemas.
 */

import { getCurrentActor } from "../shared/actor-context";
import {
  DEFAULT_HISTORY_SHADOW_KEY,
  type HistoryConfigForModel,
} from "./types";

export interface ResolvedShadowFields {
  userId: string | false;
  userEmail: string | false;
  reason: string | false;
  comment: string | false;
  extras: string | false;
}

export interface ResolvedShadowConfig {
  key: string;
  fields: ResolvedShadowFields;
}

/**
 * Resolve the effective shadow storage configuration for a repository's
 * `history` config, or `null` when shadow storage is inactive.
 *
 * Shadow storage is active whenever `history.enabled` is `true`, `shadow` is
 * not `false`, and either `meta` is omitted or `shadow` is explicitly provided.
 */
export function resolveShadowConfig(
  config: HistoryConfigForModel<any> | undefined | null,
): ResolvedShadowConfig | null {
  if (!config?.enabled) return null;
  if (config.shadow === false) return null;
  if (config.meta && config.shadow === undefined) return null;

  const shadowOpt = config.shadow;
  const key =
    typeof shadowOpt === "string" && shadowOpt.trim().length > 0
      ? shadowOpt.trim()
      : typeof shadowOpt === "object" &&
          shadowOpt !== null &&
          typeof shadowOpt.key === "string" &&
          shadowOpt.key.trim().length > 0
        ? shadowOpt.key.trim()
        : DEFAULT_HISTORY_SHADOW_KEY;

  const customFields =
    typeof shadowOpt === "object" && shadowOpt !== null
      ? shadowOpt.fields
      : undefined;

  return {
    key,
    fields: {
      userId: customFields?.userId ?? "userId",
      userEmail: customFields?.userEmail ?? "userEmail",
      reason: customFields?.reason ?? "reason",
      comment: customFields?.comment ?? "comment",
      extras: customFields?.extras ?? "extras",
    },
  };
}

/**
 * Return the active shadow key for a repository's history config, or `null`
 * when shadow storage is inactive.
 */
export function getHistoryShadowKey(
  config: HistoryConfigForModel<any> | undefined | null,
): string | null {
  return resolveShadowConfig(config)?.key ?? null;
}

/**
 * Return the reserved identity/shadow keys that must be stripped from incoming
 * CRUD payloads (anti-spoofing) and omitted from Create/Update OpenAPI schemas.
 */
export function getHistoryIdentityKeys(
  config: HistoryConfigForModel<any> | undefined | null,
): string[] {
  const shadow = resolveShadowConfig(config);
  return shadow ? [shadow.key] : [];
}

/**
 * Strip the internal shadow field from a document returned by repository
 * read/write methods (`get`, `query`, `paginate`, `create`, `set`, `update`,
 * `transaction.get`). Zero-overhead no-op when `shadowKey` is `null` or absent.
 */
export function stripHistoryShadowField<T>(
  value: T,
  shadowKey: string | null | undefined,
): T {
  if (!shadowKey || !value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const rec = value as Record<string, unknown>;
  if (!(shadowKey in rec)) return value;

  const { [shadowKey]: _dropped, ...rest } = rec;
  return rest as T;
}

/**
 * Inject the current ALS actor metadata into the configurable shadow field on
 * a Firestore write payload (`create`, `set`, `update`, `batch`, `transaction`,
 * `bulk`).
 *
 * Always writes explicit `null` for absent `reason`, `comment`, `extras`, and
 * applies `fallbackActor` when no actor is active so previous write metadata
 * never leaks — including across Firestore `set(..., { merge: true })`.
 */
export function injectHistoryMeta(
  payload: Record<string, unknown>,
  historyConfig: HistoryConfigForModel<any> | undefined,
): void {
  if (!historyConfig?.enabled || historyConfig.autoInjectMeta === false) return;

  const shadow = resolveShadowConfig(historyConfig);
  if (!shadow) return;

  const actor = getCurrentActor();
  const fallback = historyConfig.fallbackActor ?? {};
  const userId =
    actor?.userId !== undefined ? actor.userId : (fallback.userId ?? null);
  const userEmail =
    actor?.userEmail !== undefined
      ? actor.userEmail
      : (fallback.userEmail ?? null);
  const reason = actor?.reason ?? null;
  const comment = actor?.comment ?? null;
  const extras =
    actor?.extras && Object.keys(actor.extras).length > 0 ? actor.extras : null;

  const shadowObj: Record<string, unknown> = {};
  const { fields } = shadow;
  if (fields.userId !== false) shadowObj[fields.userId] = userId;
  if (fields.userEmail !== false) shadowObj[fields.userEmail] = userEmail;
  if (fields.reason !== false) shadowObj[fields.reason] = reason;
  if (fields.comment !== false) shadowObj[fields.comment] = comment;
  if (fields.extras !== false) shadowObj[fields.extras] = extras;

  payload[shadow.key] = shadowObj;
}
