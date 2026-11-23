/**
 * Types and interfaces for the history (change-log) module.
 *
 * The package writes history entries in **schema v2** (1 Firestore document
 * per `update`/`create`/`delete` event, with a `changes` map keyed by field
 * name). It reads both v1 (legacy: 1 doc per modified field) and v2 by
 * normalising them into a unified {@link HistoryEntry} shape.
 */

import type { Timestamp } from "firebase-admin/firestore";
import type {
  DocumentOptions,
  onDocumentWritten,
} from "firebase-functions/v2/firestore";

/**
 * Cloud Functions v2 options forwarded to `onDocumentWritten()` for history triggers.
 * The `document` field is omitted because the library sets it itself from the collection path.
 */
export type TriggerOptions = Omit<DocumentOptions, "document">;
export type HistoryTriggerOptions = TriggerOptions;

/* ------------------------------------------------------------------------- */
/* Public unified shape                                                      */
/* ------------------------------------------------------------------------- */

export type HistoryOperation = "create" | "update" | "delete" | "custom";

/**
 * Structured payload attached to `operation: "custom"` history entries
 * (business actions independent of model fields, e.g. manual invoice creation,
 * PDF export, email sent, etc.).
 */
export interface HistoryCustomData {
  /** Human-readable title (e.g. `"Création de la facture"`). */
  title: string;
  /** Optional human-readable description (e.g. `"Facture #F-2026-042 créée manuellement"`). */
  description?: string;
  /** Optional business action key for filtering/grouping/icons (e.g. `"invoice_create_manually"`). */
  key?: string;
  /** Optional front-end visibility flag (default: `true`). */
  display?: boolean;
  /** Optional arbitrary structured business payload (e.g. `{ invoiceId, amount }`). */
  data?: Record<string, unknown>;
}

/** Input payload accepted by `repo.history.recordCustom(...)`. */
export interface HistoryCustomInput extends HistoryCustomData {
  /**
   * Optional metadata overrides (`reason`, `comment`, `extras`, `userId`,
   * `userEmail`). Automatically merged on top of the active ALS actor.
   */
  meta?: HistoryMeta;
}

/**
 * Detected JS/Firestore type of a value as stored in a history entry.
 * Matches the values returned by {@link valueType}.
 */
export type HistoryValueType =
  | "string"
  | "number"
  | "boolean"
  | "timestamp"
  | "date"
  | "array"
  | "object"
  | "null"
  | "undefined";

/** A single field change inside a history entry. */
export interface HistoryFieldChange {
  oldValue: unknown;
  newValue: unknown;
  type: { old: HistoryValueType; new: HistoryValueType };
}

/** Captured metadata for a history entry. */
export interface HistoryMeta {
  userId?: string | null;
  userEmail?: string | null;
  reason?: string | null;
  comment?: string | null;
  /** Free-form extra fields copied from the source document. */
  extras?: Record<string, unknown>;
}

/**
 * Unified history entry returned by `repo.history.list(...)`.
 * Both v1 and v2 documents are normalised into this shape.
 */
export interface HistoryEntry<T = Record<string, unknown>> {
  /** Stable id of the underlying Firestore history document (the v1+v2 storage doc). */
  historyDocId: string;
  /** Id of the entity this entry belongs to. */
  historyToObjectId: string;
  /** When the change was recorded. */
  historySetAt: Timestamp;
  /** Source schema version. v1 = legacy (1 doc/field), v2 = current (1 doc/update). */
  schemaVersion: 1 | 2;
  /** v2 only — v1 is always normalised to "update". */
  operation: HistoryOperation;
  /** Captured author / context information. */
  meta: HistoryMeta;
  /** Present on `operation: "custom"` entries (business actions independent of model fields). */
  custom?: HistoryCustomData;
  /** Per-field changes. Keys are field names of T. */
  changes: { [K in keyof T & string]?: HistoryFieldChange } & {
    [field: string]: HistoryFieldChange;
  };
}

/* ------------------------------------------------------------------------- */
/* Storage-level shapes (what is actually written / read in Firestore)       */
/* ------------------------------------------------------------------------- */

/** v2 document layout. */
export interface V2HistoryDoc {
  schemaVersion: 2;
  historyDocId: string;
  historyToObjectId: string;
  historySetAt: Timestamp;
  operation: HistoryOperation;
  meta: HistoryMeta;
  /** Present on `operation: "custom"` entries. */
  custom?: HistoryCustomData;
  changes: Record<string, HistoryFieldChange>;
  /** Optional TTL marker (Firestore deletes the doc after this date). */
  expiresAt?: Timestamp;
  /** Set when the doc had to be truncated to fit the 1 MiB limit. */
  _truncated?: boolean;
}

/** v1 document layout (legacy — read-only support). */
export interface V1HistoryDoc {
  // schemaVersion is absent in v1.
  schemaVersion?: undefined;
  historyDocId: string;
  historyToObjectId: string;
  historyUserId?: string;
  historyUserEmail?: string;
  historySetAt: Timestamp;
  field: string;
  changes: { oldValue: unknown; newValue: unknown };
  types?: { oldValue: string; newValue: string };
  // Extra freeform metadata seen in legacy code.
  historyDetails?: Record<string, unknown> | null;
  extraHistoryDetails?: {
    comment?: string;
    reason?: string;
    toKey?: string;
    force?: boolean;
  } | null;
  extraContentKeys?: Record<string, unknown> | null;
  objectType?: string;
}

/* ------------------------------------------------------------------------- */
/* Configuration                                                             */
/* ------------------------------------------------------------------------- */

/** Default top-level shadow field name stored on Firestore documents for auto-injected history metadata. */
export const DEFAULT_HISTORY_SHADOW_KEY = "_historyMeta";

/**
 * Customize (or disable via `false`) the sub-field names stored inside the
 * shadow metadata object on Firestore documents.
 */
export interface HistoryShadowFieldsConfig {
  /** Key inside the shadow object for author userId, or `false` to omit. Default: `"userId"`. */
  userId?: string | false;
  /** Key inside the shadow object for author userEmail, or `false` to omit. Default: `"userEmail"`. */
  userEmail?: string | false;
  /** Key inside the shadow object for change reason, or `false` to omit. Default: `"reason"`. */
  reason?: string | false;
  /** Key inside the shadow object for change comment, or `false` to omit. Default: `"comment"`. */
  comment?: string | false;
  /** Key inside the shadow object for extras map, or `false` to omit. Default: `"extras"`. */
  extras?: string | false;
}

/**
 * Configuration for the internal shadow field used to transport actor metadata
 * to Firestore `onDocumentWritten` triggers without modifying Zod schemas.
 */
export interface HistoryShadowConfig {
  /**
   * Top-level field name stored on the Firestore document (not required in the
   * Zod schema, automatically excluded from diffs and sync, and stripped on read).
   * Default: `"_historyMeta"`.
   */
  key?: string;
  /**
   * Customize or disable individual sub-field names inside the shadow object.
   * Default: `{ userId: "userId", userEmail: "userEmail", reason: "reason", comment: "comment", extras: "extras" }`.
   */
  fields?: HistoryShadowFieldsConfig;
}

/**
 * Fallback author values written when no actor is active in `AsyncLocalStorage`
 * (crons, scripts, admin UI, public routes).
 */
export interface HistoryFallbackActor {
  userId?: string | null;
  userEmail?: string | null;
}

/**
 * Per-repo history configuration. Attached on the repository config under
 * the `history` key. All meta sub-keys must reference fields that exist on
 * the model (compile-time enforced by {@link HistoryConfigForModel}).
 */
export interface HistoryConfigBase {
  /** Master switch — when false/absent, no triggers are generated and no `repo.history` API is exposed. */
  enabled: boolean;
  /** Subcollection name used to store history docs. Default: "history". */
  subcollection?: string;
  /**
   * Automatically inject actor metadata from `AsyncLocalStorage` into the
   * shadow field on repository writes (`create`, `set`, `update`, `batch`,
   * `transaction`, `bulk`). Default: `true` when `enabled: true`.
   */
  autoInjectMeta?: boolean;
  /**
   * Shadow field configuration (zero Zod schema changes).
   *
   * - Omitted or `true` (when `meta` is absent): uses `"_historyMeta"` with default sub-fields.
   * - `string`: shorthand for `{ key: "<customKey>" }`.
   * - `HistoryShadowConfig`: customize both `key` and nested `fields`.
   * - `false`: disable shadow metadata injection/reading.
   */
  shadow?: boolean | string | HistoryShadowConfig;
  /**
   * Fallback actor written when no actor is active in `AsyncLocalStorage` so
   * previous author metadata never leaks onto subsequent writes.
   * Default: `{ userId: null, userEmail: null }`.
   */
  fallbackActor?: HistoryFallbackActor;
  /**
   * Optional Firestore TTL configuration. When set, every written history doc
   * gets an `expiresAt` Timestamp at `now + days`. You still need to enable
   * the TTL policy on the `expiresAt` field via gcloud / console.
   */
  ttl?: { days: number };
  /**
   * Cloud Functions v2 options forwarded to `onDocumentWritten()` for this
   * repository's history trigger (e.g. `region`, `vpcConnector`, `memory`, etc.).
   */
  triggerOptions?: HistoryTriggerOptions;
}

/**
 * Strongly-typed history config bound to a model `T`.
 *
 * - `meta.*` keys must be keyof T (or string for `extras` entries).
 * - `include` / `exclude` accept keyof T.
 */
export interface HistoryConfigForModel<T> extends HistoryConfigBase {
  meta?: {
    /** Field on T that holds the author user id. */
    userId?: keyof T & string;
    /** Field on T that holds the author email. */
    userEmail?: keyof T & string;
    /** Field on T that holds an optional change reason. */
    reason?: keyof T & string;
    /** Field on T that holds an optional change comment. */
    comment?: keyof T & string;
    /** Free-form extra field names copied verbatim into `meta.extras`. */
    extras?: (keyof T & string)[];
  };
  /** When set, only these top-level fields are diffed. */
  include?: (keyof T & string)[];
  /** Always excluded from the diff (in addition to meta + system keys). */
  exclude?: (keyof T & string)[];
  /**
   * Optional async hook to enrich/mutate an entry before it's written.
   * Return `null` to drop the entry entirely.
   */
  onBeforeWrite?: (
    entry: V2HistoryDoc,
    ctx: { repoName: string; docId: string; before: T | null; after: T | null },
  ) => V2HistoryDoc | null | Promise<V2HistoryDoc | null>;
}

/* ------------------------------------------------------------------------- */
/* Read API options                                                          */
/* ------------------------------------------------------------------------- */

export interface HistoryListOptions<T = unknown> {
  /** Max number of normalised entries to return. Default: 50. */
  limit?: number;
  /** Cursor for pagination (use `historySetAt` of the last received entry). */
  cursor?: Timestamp;
  /** Sort direction on `historySetAt`. Default: "desc". */
  direction?: "asc" | "desc";
  /** Restrict to entries that touch any of these fields (post-filter). */
  fields?: (keyof T & string)[];
  /** Restrict to entries with these operations (v2 only — v1 is always "update"). */
  operations?: HistoryOperation[];
}

export interface HistoryRawListOptions {
  limit?: number;
  cursor?: Timestamp;
  direction?: "asc" | "desc";
}

/* ------------------------------------------------------------------------- */
/* Trigger factory configuration                                             */
/* ------------------------------------------------------------------------- */

/**
 * Firestore trigger constructors injected by the consumer.
 * Mirrors the DI pattern used by `createSyncTriggers`.
 */
export interface HistoryFirestoreTriggersDep {
  // Either onDocumentWritten alone is enough; we keep the more granular ones
  // available so the worker can stay efficient.
  onDocumentWritten: typeof onDocumentWritten;
}

/** Per-repo override at the `createHistoryTriggers` call site. */
export interface HistoryTriggerRepoOverride {
  /**
   * Explicit Firestore document path pattern. Required for collection-group
   * repositories whose path cannot be auto-detected.
   * @example "residences/{residenceId}/workshops/{docId}"
   */
  triggerPath?: string;
  /**
   * Cloud Functions v2 options forwarded to `onDocumentWritten()` for this
   * repository's history trigger. Overrides global `triggerOptions`.
   */
  triggerOptions?: HistoryTriggerOptions;
}

export interface HistoryTriggersConfig<M = Record<string, any>> {
  deps: HistoryFirestoreTriggersDep;
  /** Defaults applied to every repo unless overridden. */
  defaults?: { ttl?: { days: number } };
  /**
   * Cloud Functions v2 options forwarded to `onDocumentWritten()` for every
   * history trigger handler. Use to configure `region`, `vpcConnector`,
   * `memory`, `cpu`, `timeoutSeconds`, `maxInstances`, `secrets`, etc.
   */
  triggerOptions?: HistoryTriggerOptions;
  /** Per-repo overrides keyed by repo name in the mapping. */
  repos?: Partial<Record<keyof M & string, HistoryTriggerRepoOverride>>;
}
