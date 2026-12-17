/**
 * Meilisearch adapter — streams Firestore changes to Meilisearch indexes.
 *
 * @example
 * ```ts
 * import { MeilisearchAdapter } from "@lpdjs/firestore-repo-service/sync/meilisearch";
 *
 * const adapter = new MeilisearchAdapter({
 *   host: "http://localhost:7700",
 *   apiKey: "masterKey",
 *   indexesSettings: {
 *     users: {
 *       filterableAttributes: ["role", "status", "createdAt"],
 *       sortableAttributes: ["createdAt", "name"],
 *       searchableAttributes: ["name", "email"],
 *     },
 *   },
 * });
 * ```
 */

import { createRequire } from "node:module";
import type { z } from "zod";
import { unflattenDocument } from "../serializer";
import type {
  ExtractRepoFieldPaths,
  OrFactory,
  RepoSyncConfig,
  SyncAdapter,
  SyncHealthResult,
} from "../types";

/**
 * Minimal structural shape of a Meilisearch client.
 */
export interface MeilisearchLike {
  index(indexUid: string): {
    addDocuments(documents: any[], options?: { primaryKey?: string }): Promise<any>;
    deleteDocuments(documentIds: string[] | number[]): Promise<any>;
    getStats(): Promise<any>;
    getRawInfo(): Promise<any>;
    updateSettings(settings: any): Promise<any>;
    [key: string]: any;
  };
  getIndex(indexUid: string): Promise<any>;
  createIndex(indexUid: string, options?: { primaryKey?: string }): Promise<any>;
  isHealthy?(): Promise<any>;
  health?(): Promise<any>;
  getVersion?(): Promise<any>;
}

export interface MeilisearchIndexSettings<Fields extends string = string> {
  /**
   * Fields displayed in the returned documents. Defaults to `["*"]`.
   */
  displayedAttributes?: (Fields | "*")[];
  /**
   * Alias for `displayedAttributes` (Algolia-style naming).
   */
  retrievableAttributes?: (Fields | "*")[];
  /**
   * Alias for `displayedAttributes`.
   */
  attributesToRetrieve?: (Fields | "*")[];
  /**
   * Fields that are searched for query words. Defaults to `["*"]`.
   */
  searchableAttributes?: (Fields | "*")[];
  /**
   * Fields that can be filtered using the `filter` search parameter.
   */
  filterableAttributes?: Fields[];
  /**
   * Fields that can be sorted using the `sort` search parameter.
   */
  sortableAttributes?: Fields[];
  /**
   * Custom ranking rules for search result scoring.
   */
  rankingRules?: string[];
  /**
   * List of words ignored during search queries.
   */
  stopWords?: string[];
  /**
   * Custom synonyms map.
   */
  synonyms?: Record<string, string[]>;
  /**
   * Field used to deduplicate search results.
   */
  distinctAttribute?: Fields | null;
  /**
   * Typo tolerance settings.
   */
  typoTolerance?: Record<string, any>;
  /**
   * Faceting settings.
   */
  faceting?: Record<string, any>;
  /**
   * Pagination limits (e.g. `maxTotalHits`).
   */
  pagination?: { maxTotalHits?: number; [key: string]: any };
  /**
   * Custom separator tokens.
   */
  separatorTokens?: string[];
  /**
   * Custom non-separator tokens.
   */
  nonSeparatorTokens?: string[];
  /**
   * Custom dictionary words.
   */
  dictionary?: string[];
  /**
   * Proximity precision mode ("byWord" or "byAttribute").
   */
  proximityPrecision?: "byWord" | "byAttribute";
  /**
   * Maximum search duration before timeout in ms.
   */
  searchCutoffMs?: number;
  [key: string]: any;
}

/**
 * Typed index settings map constrained to the repos in repository mapping `M`.
 * Field attributes autocomplete and check dot-notation nested paths.
 */
export type TypedMeilisearchIndexesSettings<M> = {
  [K in string & keyof M]?: MeilisearchIndexSettings<ExtractRepoFieldPaths<M[K]>>;
};

export interface MeilisearchTransformContext {
  /** Target Meilisearch index UID. */
  targetName: string;
  /** Primary key field name for the index. */
  primaryKey: string;
}

export interface MeilisearchAdapterOptions<
  M extends Record<string, any> = Record<string, any>,
> {
  /**
   * Host URL of the Meilisearch instance (e.g. `http://localhost:7700` or `https://ms-xxxx.meilisearch.io`),
   * or a lazy factory `() => string` (useful for Firebase `defineString` / `defineSecret`).
   * Required if `client` is not provided.
   */
  host?: OrFactory<string>;
  /**
   * API Key (e.g. master key or admin key) with permissions to read/write indexes,
   * or a lazy factory `() => string` (useful for Firebase `defineSecret().value()`).
   */
  apiKey?: OrFactory<string>;
  /**
   * Existing pre-built Meilisearch client instance, or a lazy factory `() => client`.
   */
  client?: OrFactory<MeilisearchLike | any>;
  /**
   * Custom index settings per target index name (e.g. filterableAttributes, sortableAttributes).
   * When typed with repository mapping `M`, keys are constrained to repo names and attributes
   * are typed with dot-notation field paths.
   */
  indexesSettings?: string extends keyof M
    ? Record<string, MeilisearchIndexSettings>
    : TypedMeilisearchIndexesSettings<M>;
  /**
   * Whether to automatically unflatten double-underscore keys (`address__city` → `address.city`)
   * and parse stringified JSON arrays back into native arrays.
   * Default: `true`.
   */
  unflatten?: boolean;
  /**
   * Optional custom document transformation before indexing in Meilisearch.
   */
  transformDoc?: (
    doc: Record<string, unknown>,
    context: MeilisearchTransformContext,
  ) => Record<string, unknown>;
}

function instantiateMeilisearch(
  mod: any,
  host: string,
  apiKey?: string,
): MeilisearchLike {
  // `meilisearch` >= 0.55 exports `Meilisearch` (lowercase 's'); < 0.55 exported `MeiliSearch`.
  const Ctor =
    mod?.Meilisearch ??
    mod?.MeiliSearch ??
    mod?.default?.Meilisearch ??
    mod?.default?.MeiliSearch ??
    (typeof mod?.default === "function" ? mod.default : undefined);
  if (typeof Ctor !== "function") {
    throw new Error(
      'Could not find `Meilisearch` / `MeiliSearch` constructor in the "meilisearch" package.',
    );
  }
  return new Ctor({
    host,
    apiKey,
  });
}

/** Sync lazy-loader for the optional `meilisearch` peer dependency (`adapter.client` getter). */
function loadMeilisearchClientSync(
  options: MeilisearchAdapterOptions<any>,
): MeilisearchLike {
  if (options.client) {
    return typeof options.client === "function"
      ? options.client()
      : options.client;
  }
  const host =
    typeof options.host === "function" ? options.host() : options.host;
  if (!host) {
    throw new Error(
      "MeilisearchAdapter requires either a `client` instance or a `host` option.",
    );
  }
  const apiKey =
    typeof options.apiKey === "function" ? options.apiKey() : options.apiKey;
  try {
    const baseUrl =
      // @ts-ignore — `import.meta` is only used in ESM builds when `__filename` is absent
      typeof __filename === "string" ? __filename : import.meta.url;
    const req = createRequire(baseUrl);
    const mod = req("meilisearch");
    return instantiateMeilisearch(mod, host, apiKey);
  } catch (err: any) {
    throw new Error(
      `Failed to load the "meilisearch" package. Please install it with:\n` +
        `  bun add meilisearch   # or npm install meilisearch\n` +
        `Original error: ${err?.message ?? String(err)}`,
    );
  }
}

/** Async lazy-loader using `import()` — works across all Node ESM/CJS versions and Bun. */
async function loadMeilisearchClientAsync(
  options: MeilisearchAdapterOptions<any>,
): Promise<MeilisearchLike> {
  if (options.client) {
    return typeof options.client === "function"
      ? options.client()
      : options.client;
  }
  const host =
    typeof options.host === "function" ? options.host() : options.host;
  if (!host) {
    throw new Error(
      "MeilisearchAdapter requires either a `client` instance or a `host` option.",
    );
  }
  const apiKey =
    typeof options.apiKey === "function" ? options.apiKey() : options.apiKey;
  try {
    // @ts-ignore — `meilisearch` >= 0.55 exposes types only via `exports`, which classic `moduleResolution: "node"` does not resolve
    const mod = await import("meilisearch");
    return instantiateMeilisearch(mod, host, apiKey);
  } catch (err: any) {
    throw new Error(
      `Failed to load the "meilisearch" package. Please install it with:\n` +
        `  bun add meilisearch   # or npm install meilisearch\n` +
        `Original error: ${err?.message ?? String(err)}`,
    );
  }
}

function areMeiliSettingsEqual(current: any, desired: any): boolean {
  if (!current || !desired) return false;
  for (const [key, value] of Object.entries(desired)) {
    if (value === undefined) continue;
    const curVal = current[key];
    if (Array.isArray(value)) {
      if (!Array.isArray(curVal)) return false;
      if (value.length !== curVal.length) return false;
      for (let i = 0; i < value.length; i++) {
        if (value[i] !== curVal[i]) return false;
      }
    } else if (typeof value === "object" && value !== null) {
      if (JSON.stringify(value) !== JSON.stringify(curVal)) return false;
    } else {
      if (value !== curVal) return false;
    }
  }
  return true;
}

/**
 * SyncAdapter implementation for Meilisearch.
 */
export class MeilisearchAdapter<
  M extends Record<string, any> = Record<string, any>,
> implements SyncAdapter {
  readonly name = "meilisearch";
  private _client: MeilisearchLike | null = null;
  private readonly options: MeilisearchAdapterOptions<M>;

  constructor(options: MeilisearchAdapterOptions<M>) {
    this.options = options;
    if (options.client && typeof options.client !== "function") {
      this._client = options.client;
    }
  }

  /** Configured index settings */
  get indexesSettings(): MeilisearchAdapterOptions<M>["indexesSettings"] {
    return this.options.indexesSettings;
  }

  /** Resolved Meilisearch client instance. */
  get client(): MeilisearchLike {
    if (!this._client) {
      this._client = loadMeilisearchClientSync(this.options);
    }
    return this._client;
  }

  private async resolveClient(): Promise<MeilisearchLike> {
    if (!this._client) {
      this._client = await loadMeilisearchClientAsync(this.options);
    }
    return this._client;
  }

  // ---------------------------------------------------------------------------
  // SyncAdapter Methods
  // ---------------------------------------------------------------------------

  async targetExists(targetName: string): Promise<boolean> {
    try {
      const client = await this.resolveClient();
      await client.getIndex(targetName);
      return true;
    } catch (err: any) {
      if (
        err?.code === "index_not_found" ||
        err?.cause?.code === "index_not_found" ||
        err?.statusCode === 404 ||
        err?.status === 404 ||
        err?.response?.status === 404 ||
        err?.cause?.status === 404 ||
        err?.cause?.statusCode === 404 ||
        err?.cause?.response?.status === 404
      ) {
        return false;
      }
      throw err;
    }
  }

  async upsert(
    targetName: string,
    items: Record<string, unknown>[],
    primaryKey: string,
  ): Promise<void> {
    if (items.length === 0) return;
    const shouldUnflatten = this.options.unflatten !== false;
    const docs = items.map((item) => {
      let doc = shouldUnflatten ? unflattenDocument(item) : item;
      if (typeof this.options.transformDoc === "function") {
        doc = this.options.transformDoc(doc, { targetName, primaryKey });
      }
      return doc;
    });
    const client = await this.resolveClient();
    const index = client.index(targetName);
    await index.addDocuments(docs, { primaryKey });
  }

  async delete(
    targetName: string,
    _primaryKey: string,
    ids: string[],
  ): Promise<void> {
    if (ids.length === 0) return;
    const client = await this.resolveClient();
    const index = client.index(targetName);
    await index.deleteDocuments(ids);
  }

  async ensureTarget(options: {
    targetName: string;
    primaryKey: string;
    schema?: z.ZodObject<any>;
    exclude?: string[];
    columnMap?: Record<string, string>;
  }): Promise<void> {
    const { targetName, primaryKey } = options;
    const client = await this.resolveClient();
    const exists = await this.targetExists(targetName);
    if (!exists) {
      await client.createIndex(targetName, { primaryKey });
    }

    const rawSettings = this.options.indexesSettings?.[targetName];
    if (rawSettings) {
      const { retrievableAttributes, attributesToRetrieve, ...rest } = rawSettings;
      const settings = {
        ...rest,
        displayedAttributes:
          rest.displayedAttributes ?? retrievableAttributes ?? attributesToRetrieve,
      };
      if (settings.displayedAttributes === undefined) {
        delete (settings as any).displayedAttributes;
      }

      const index = client.index(targetName);
      if (typeof index.getSettings === "function") {
        try {
          const current = await index.getSettings();
          if (areMeiliSettingsEqual(current, settings)) {
            return;
          }
        } catch {
          // If reading current settings fails, fallback to updating
        }
      }

      await index.updateSettings(settings);
    }
  }

  async healthCheck(options: {
    targetName: string;
    primaryKey: string;
    schema?: z.ZodObject<any>;
    repoConfig?: RepoSyncConfig<string>;
  }): Promise<SyncHealthResult> {
    const { targetName } = options;
    try {
      const exists = await this.targetExists(targetName);
      if (!exists) {
        return {
          healthy: false,
          targetName,
          targetExists: false,
          error: `Meilisearch index "${targetName}" does not exist`,
        };
      }
      const client = await this.resolveClient();
      const index = client.index(targetName);
      const stats = await index.getStats();
      const rawInfo = typeof index.getRawInfo === "function" ? await index.getRawInfo() : {};

      return {
        healthy: true,
        targetName,
        targetExists: true,
        error: null,
        details: {
          numberOfDocuments: stats?.numberOfDocuments ?? 0,
          isIndexing: stats?.isIndexing ?? false,
          fieldDistribution: stats?.fieldDistribution ?? {},
          primaryKey: rawInfo?.primaryKey ?? options.primaryKey,
        },
      };
    } catch (err: any) {
      return {
        healthy: false,
        targetName,
        targetExists: false,
        error: err?.message ?? String(err),
      };
    }
  }

  /** Verify overall connection and connectivity to the Meilisearch instance. */
  async checkConnection(): Promise<{
    healthy: boolean;
    version?: string;
    error?: string;
  }> {
    try {
      const client = await this.resolveClient();
      let isHealthy = true;
      if (typeof client.isHealthy === "function") {
        const res = await client.isHealthy();
        isHealthy = res?.status === "available" || res === true;
      } else if (typeof client.health === "function") {
        const res = await client.health();
        isHealthy = res?.status === "available" || res === true;
      }
      let version: string | undefined;
      if (typeof client.getVersion === "function") {
        const v = await client.getVersion();
        version = v?.pkgVersion;
      }
      return { healthy: isHealthy, version };
    } catch (e: any) {
      return { healthy: false, error: e?.message ?? String(e) };
    }
  }
}

/**
 * Type-safe factory helper for creating a Meilisearch adapter bound to a repository mapping `M`.
 * Provides full autocompletion and strict type checking on repository names and nested field paths.
 *
 * @example
 * ```ts
 * const adapter = defineMeilisearchAdapter<typeof repos>({
 *   client: createMeilisearchClient(),
 *   indexesSettings: {
 *     adminUsers: {
 *       searchableAttributes: ["docId", "baseUser.email"],
 *     },
 *   },
 * });
 * ```
 */
export function defineMeilisearchAdapter<
  M extends Record<string, any> = Record<string, any>,
>(options: OrFactory<MeilisearchAdapterOptions<M>>): () => MeilisearchAdapter<M> {
  const factory = () =>
    new MeilisearchAdapter<M>(
      typeof options === "function" ? options() : options,
    );
  (factory as any).adapterName = "meilisearch";
  return factory;
}
