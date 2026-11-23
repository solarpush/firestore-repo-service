/**
 * History module — opt-in change-log capture & read API.
 *
 * @example
 * ```ts
 * import { createHistoryTriggers } from "@lpdjs/firestore-repo-service/history";
 * ```
 *
 * @packageDocumentation
 */

export { createHistoryTriggers } from "./triggers";
export { createHistoryMethods } from "./read";
export type { HistoryMethods } from "./read";
export {
  buildHistoryEntry,
  extractMeta,
  metaFieldsOf,
  writeHistoryEntry,
} from "./write";
export {
  getHistoryIdentityKeys,
  getHistoryShadowKey,
  injectHistoryMeta,
  resolveShadowConfig,
  stripHistoryShadowField,
  type ResolvedShadowConfig,
  type ResolvedShadowFields,
} from "./inject";
export {
  createActorContextMiddleware,
  createActorResolver,
  defaultActorResolver,
  getCurrentActor,
  setRequestActorMeta,
  withActor,
  type ActorResolver,
  type ActorResolverFieldConfig,
  type ActorResolverOption,
  type HistoryActor,
} from "../shared/actor-context";
export { computeDiff, valueType, valuesEqual } from "./diff";
export {
  normalizeHistoryDocs,
  DEFAULT_GROUP_TOLERANCE_MS,
} from "./normalize";

export { DEFAULT_HISTORY_SHADOW_KEY } from "./types";
export type {
  HistoryConfigBase,
  HistoryConfigForModel,
  HistoryCustomData,
  HistoryCustomInput,
  HistoryEntry,
  HistoryFallbackActor,
  HistoryFieldChange,
  HistoryFirestoreTriggersDep,
  HistoryListOptions,
  HistoryMeta,
  HistoryOperation,
  HistoryRawListOptions,
  HistoryShadowConfig,
  HistoryShadowFieldsConfig,
  HistoryTriggerOptions,
  TriggerOptions,
  HistoryTriggerRepoOverride,
  HistoryTriggersConfig,
  HistoryValueType,
  V1HistoryDoc,
  V2HistoryDoc,
} from "./types";
