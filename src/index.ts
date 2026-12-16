/* eslint-disable @typescript-eslint/no-empty-object-type */

import type { Firestore } from "firebase-admin/firestore";
import type { z } from "zod";

// ============================================
// Re-exports from modules
// ============================================

// Shared types
export type {
  DeepPartial,
  DotNotationUpdate,
  EffectiveRefCb,
  ExtractDocumentRefSignature,
  ExtractParentParams,
  ExtractPathParams,
  ExtractUpdateSignature,
  FieldPath,
  GetOptions,
  GetResult,
  InvalidPathParams,
  PathParamsToArgsTuple,
  QueryOptions,
  RelationalKeys,
  RelationConfig,
  RepositoryConfig,
  SynthesizedRefCb,
  ValidatedPath,
  WhereClause,
} from "./shared/types";

// Pagination
export {
  applyQueryOptions as applyPaginationQueryOptions,
  createPaginationIterator,
  executePaginatedQuery,
} from "./pagination";
export type { PaginationOptions, PaginationResult } from "./pagination";

// Query pagination with include
export type {
  IncludeConfig,
  PaginationWithIncludeOptions,
} from "./methods/query";

// Populate options
export type { PopulateOptions } from "./methods/relations";

// System maintenance (backfill of auto-managed keys)
export type {
  SystemBackfillFailure,
  SystemBackfillOptions,
  SystemBackfillResult,
} from "./methods/system";

// Query builder
export { buildAndCountQuery, buildAndExecuteQuery } from "./query-builder";

// Repository types
export type {
  ConfiguredRepository,
  GenerateGetMethods,
  GenerateQueryMethods,
  IncludeConfigTyped,
  PaginationWithIncludeOptionsTyped,
  PopulateOptionsTyped,
  UpdatableData,
} from "./repositories/types";

// Date handling (global)
export {
  coerceToDate,
  getDateHandling,
  normalizeTimestamps,
  setDateHandling,
} from "./shared/date-config";
export type { DateHandlingMode } from "./shared/date-config";

// Actor context & history shadow metadata
export {
  createActorContextMiddleware,
  createActorResolver,
  DEFAULT_HISTORY_COMMENT_HEADER,
  DEFAULT_HISTORY_REASON_HEADER,
  defaultActorResolver,
  getActorResolverHeaders,
  getCurrentActor,
  setRequestActorMeta,
  withActor,
} from "./shared/actor-context";
export type {
  ActorResolver,
  ActorResolverFieldConfig,
  ActorResolverOption,
  HistoryActor,
  ResolvedHistoryHeaderNames,
} from "./shared/actor-context";
export { DEFAULT_HISTORY_SHADOW_KEY } from "./history/types";
export type {
  HistoryCustomData,
  HistoryCustomInput,
  HistoryFallbackActor,
  HistoryShadowConfig,
  HistoryShadowFieldsConfig,
} from "./history/types";

// ============================================
// Imports for internal use
// ============================================

import { createRepository } from "./repositories/factory";
import type { ConfiguredRepository } from "./repositories/types";
import type {
  EffectiveRefCb,
  RelationConfig,
  RepositoryConfig,
  ValidatedPath,
} from "./shared/types";

// ============================================
// Repository Configuration Helper
// ============================================

/**
 * Helper to create a typed repository configuration with literal type preservation.
 * Uses currying pattern to allow type parameter inference.
 *
 * **IMPORTANT:** A Zod schema is required. The model type is automatically
 * inferred from the schema via `z.infer<TSchema>`.
 *
 * @template TSchema - Zod schema that defines the model structure
 * @param schema - The Zod schema for validation and type inference
 * @returns Builder function that accepts repository configuration
 *
 * @example
 * ```typescript
 * const userSchema = z.object({
 *   docId: z.string(),
 *   email: z.string().email(),
 *   name: z.string(),
 *   isActive: z.boolean(),
 * });
 *
 * const postSchema = z.object({
 *   docId: z.string(),
 *   userId: z.string(),
 *   title: z.string(),
 *   content: z.string(),
 *   status: z.enum(["draft", "published"]),
 * });
 *
 * const mapping = {
 *   users: createRepositoryConfig(userSchema)({
 *     path: "users",
 *     isGroup: false,
 *     foreignKeys: ["docId", "email"] as const,
 *     queryKeys: ["isActive"] as const,
 *     documentKey: "docId",
 *     refCb: (db, docId: string) => db.collection("users").doc(docId),
 *   }),
 *   posts: createRepositoryConfig(postSchema)({
 *     path: "posts",
 *     isGroup: false,
 *     foreignKeys: ["docId", "userId"] as const,
 *     queryKeys: ["status"] as const,
 *     documentKey: "docId",
 *     refCb: (db, docId: string) => db.collection("posts").doc(docId),
 *   }),
 * };
 *
 * const repos = createRepositoryMapping(() => db, mapping);
 * ```
 */
export function createRepositoryConfig<TSchema extends z.ZodObject<any>>(
  schema: TSchema,
): <
  const TForeignKeys extends readonly (keyof z.infer<TSchema>)[],
  const TQueryKeys extends readonly (keyof z.infer<TSchema>)[],
  const TIsGroup extends boolean,
  const TDocumentKey extends keyof z.infer<TSchema>,
  const TPath extends string = string,
  const TPathKey extends keyof z.infer<TSchema> | undefined = undefined,
  const TCreatedKey extends keyof z.infer<TSchema> | undefined = undefined,
  const TUpdatedKey extends keyof z.infer<TSchema> | undefined = undefined,
  const THistoryEnabled extends boolean = false,
  TRefCb = undefined,
>(config: {
  path: ValidatedPath<TPath, z.infer<TSchema>>;
  isGroup: TIsGroup;
  foreignKeys: TForeignKeys;
  queryKeys: TQueryKeys;
  documentKey: TDocumentKey;
  pathKey?: TPathKey;
  createdKey?: TCreatedKey;
  updatedKey?: TUpdatedKey;
  /**
   * @deprecated `refCb` is no longer needed — `documentRef` is automatically generated from `path`
   * (e.g. `path: "residences/{residenceId}/res_events"`). Kept optional for backward compatibility.
   */
  refCb?: TRefCb;
  /**
   * Optional change-history configuration. Set `enabled: true` to expose
   * `repo.history.*` and have `createHistoryTriggers(...)` register a trigger
   * for this repo.
   */
  history?: import("./history/types").HistoryConfigForModel<
    z.infer<TSchema>
  > & { enabled: THistoryEnabled };
}) => RepositoryConfig<
  z.infer<TSchema>,
  TForeignKeys,
  TQueryKeys,
  TIsGroup,
  EffectiveRefCb<TPath, TDocumentKey & string, TIsGroup, TRefCb>,
  {},
  TDocumentKey,
  TPathKey,
  TCreatedKey,
  TUpdatedKey,
  THistoryEnabled
> & { schema: TSchema } {
  return (config: any): any => ({
    ...config,
    schema,
    type: null as any,
    documentRef: null as any,
    update: null as any,
  });
}

/**
 * Helper type to resolve a single relation configuration
 * Extracts the target model type from the mapping
 */
type ResolveRelation<TMapping, TRelationConfig> = TRelationConfig extends {
  repo: infer R;
  key: infer FK;
  type: infer RT;
}
  ? R extends keyof TMapping
    ? TMapping[R] extends { type: infer TTarget }
      ? RelationConfig<R & string, FK & string, RT & ("one" | "many"), TTarget>
      : never
    : never
  : never;

/**
 * Helper to add relations to a repository mapping with full type validation
 * Validates that repo names and foreign keys exist in the mapping
 * @template TMapping - The complete repository mapping for validation
 * @template TRelations - Relations configuration with strict typing
 * @param mapping - The base repository mapping
 * @param relations - Relations configuration for each repository
 * @returns Updated mapping with relations and full type safety
 * @example
 * ```typescript
 * const mapping = {
 *   users: createRepositoryConfig<UserModel>()({ ... }),
 *   posts: createRepositoryConfig<PostModel>()({ ... }),
 * };
 *
 * const mappingWithRelations = buildRepositoryRelations(mapping, {
 *   posts: {
 *     // Using the property name directly as the relation key (sourceKey is inferred)
 *     userId: { repo: "users", key: "docId", type: "one" }
 *   },
 *   users: {
 *     // Using an arbitrary name with a specific sourceKey (useful for multiple relations from same field)
 *     userPosts: { repo: "posts", key: "userId", type: "many", sourceKey: "docId" },
 *     userDrafts: { repo: "posts", key: "userId", type: "many", sourceKey: "docId" }
 *   }
 * });
 *
 * const repos = createRepositoryMapping(() => db, mappingWithRelations);
 * ```
 */
export function buildRepositoryRelations<
  TMapping extends Record<string, any>,
  const TRelations extends {
    [K in keyof TMapping]?: TMapping[K] extends RepositoryConfig<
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
      ? {
          [RK in keyof TRelations[K]]?: {
            [R in keyof TMapping]: TMapping[R] extends RepositoryConfig<
              infer TTargetModel,
              infer TForeignKeys extends readonly any[],
              infer TQueryKeys extends readonly any[],
              any,
              any,
              any,
              any,
              any,
              any,
              any,
              any
            >
              ? (
                  | ({
                      repo: R;
                      key: TForeignKeys[number];
                      type: "one";
                    } & (RK extends keyof T
                      ? { sourceKey?: keyof T }
                      : { sourceKey: keyof T }))
                  | ({
                      repo: R;
                      key: TQueryKeys[number];
                      type: "many";
                    } & (RK extends keyof T
                      ? { sourceKey?: keyof T }
                      : { sourceKey: keyof T }))
                )
              : never;
          }[keyof TMapping];
        }
      : never;
  },
>(
  mapping: TMapping,
  relations: TRelations,
): {
  [K in keyof TMapping]: K extends keyof TRelations
    ? TMapping[K] extends RepositoryConfig<
        infer T,
        infer TForeignKeys,
        infer TQueryKeys,
        infer TIsGroup,
        infer TRefCb,
        any,
        infer TDocumentKey,
        infer TPathKey,
        infer TCreatedKey,
        infer TUpdatedKey,
        infer THistoryEnabled
      >
      ? RepositoryConfig<
          T,
          TForeignKeys,
          TQueryKeys,
          TIsGroup,
          TRefCb,
          {
            [RK in keyof TRelations[K]]: ResolveRelation<
              TMapping,
              TRelations[K][RK]
            >;
          },
          TDocumentKey,
          TPathKey,
          TCreatedKey,
          TUpdatedKey,
          THistoryEnabled
        > &
          (TMapping[K] extends { schema: infer TSchema }
            ? { schema: TSchema }
            : {})
      : TMapping[K]
    : TMapping[K];
} {
  const result: any = { ...mapping };

  for (const repoKey in relations) {
    if (relations[repoKey]) {
      result[repoKey] = {
        ...mapping[repoKey],
        relationalKeys: relations[repoKey],
      };
    }
  }

  return result as any;
}

// ============================================
// Repository Mapping Class
// ============================================

/**
 * Repository mapping class that manages Firestore repositories with type safety
 * @template T - Record of repository configurations
 */
export class RepositoryMapping<T extends Record<string, any>> {
  private dbFactory: () => Firestore;
  private _db: Firestore | undefined;
  private mapping: T;
  private allRepositories: Record<string, any> = {};
  private initialized = false;

  /**
   * Creates a new RepositoryMapping instance
   * @param dbFactory - Factory returning a Firestore instance from
   *   firebase-admin. Invoked lazily on first repository access so
   *   `getFirestore()` runs after `initializeApp()`.
   * @param mapping - Repository configuration mapping
   */
  constructor(dbFactory: () => Firestore, mapping: T) {
    this.dbFactory = dbFactory;
    this.mapping = mapping;
  }

  /**
   * Resolve and memoize the Firestore instance. Deferred so the factory
   * (typically `() => getFirestore()`) is only called at runtime, never
   * during module import.
   * @private
   */
  private get db(): Firestore {
    return (this._db ??= this.dbFactory());
  }

  /**
   * Raw repository configs (the `mapping` passed to the factory), readable
   * **without** triggering lazy Firestore resolution. Lets definition-time
   * consumers (e.g. `createHistoryTriggers`) introspect static config such as
   * the collection `path` / `history` settings before `initializeApp()` /
   * `getFirestore()` would otherwise run.
   */
  get rawMapping(): T {
    return this.mapping;
  }

  /**
   * Build every repository once, on first access, so cross-references and
   * circular relations are wired in a single two-pass init.
   * @private
   */
  private ensureInitialized() {
    if (this.initialized) return;
    this.initializeRepositories();
    this.initialized = true;
  }

  /**
   * Initialize all repositories in two passes to handle circular dependencies
   * @private
   */
  private initializeRepositories() {
    const db = this.db;
    // Pass 1: Create all repositories without populate methods
    for (const key of Object.keys(this.mapping)) {
      this.allRepositories[key] = createRepository(db, this.mapping[key], {});
    }

    // Pass 2: Update all repositories with complete allRepositories map
    for (const key of Object.keys(this.mapping)) {
      this.allRepositories[key] = createRepository(
        db,
        this.mapping[key],
        this.allRepositories,
      );
    }
  }

  /**
   * Gets a repository (lazily initialized on first access)
   * @template K - Repository key
   * @param key - Repository identifier
   * @returns Configured repository instance
   */
  getRepository<K extends keyof T>(key: K): ConfiguredRepository<T[K]> {
    this.ensureInitialized();
    return this.allRepositories[key as string];
  }
}

// ============================================
// Repository Mapping Factory
// ============================================

/**
 * Helper function to create a RepositoryMapping instance with full typing
 * @template T - Record of repository configurations
 * @param dbFactory - Factory returning a Firestore instance from
 *   firebase-admin. Invoked lazily on first repository access, so
 *   `getFirestore()` runs after `initializeApp()` — never at import time.
 * @param mapping - Repository configurations
 * @returns RepositoryMapping instance with repository access via getters
 * @example
 * ```typescript
 * import * as admin from 'firebase-admin';
 * import { getFirestore } from 'firebase-admin/firestore';
 *
 * admin.initializeApp();
 *
 * const repos = createRepositoryMapping(() => getFirestore(), {
 *   users: createRepositoryConfig<UserModel>()({
 *     path: "users",
 *     isGroup: false,
 *     foreignKeys: ["docId", "email"] as const,
 *     queryKeys: ["isActive"] as const,
 *     refCb: (db, docId: string) => db.collection("users").doc(docId),
 *   }),
 * });
 *
 * // Access repositories directly
 * const user = await repos.users.get.byDocId("123");
 * ```
 */
export function createRepositoryMapping<T extends Record<string, any>>(
  dbFactory: () => Firestore,
  mapping: T,
): { [K in keyof T]: ConfiguredRepository<T[K]> } {
  const instance = new RepositoryMapping(dbFactory, mapping);

  const mappingKeys = Object.keys(mapping);

  // Proxy exposes only the mapping keys as own properties,
  // hiding internal class fields (db, repositoryCache, etc.)
  return new Proxy(instance, {
    get(target, prop) {
      if (typeof prop === "string" && prop in mapping) {
        return target.getRepository(prop as keyof T);
      }
      return (target as any)[prop];
    },
    has(target, prop) {
      if (typeof prop === "string" && prop in mapping) {
        return true;
      }
      return prop in (target as object);
    },
    ownKeys() {
      return mappingKeys;
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (typeof prop === "string" && prop in mapping) {
        return { configurable: true, enumerable: true, writable: false };
      }
      return undefined;
    },
  }) as any;
}

// ============================================
// Servers (admin ORM & CRUD API)
// ============================================
export {
  applyEffects,
  applyMutations,
  applyRules,
  computeDeepDiff,
  createAfterUpdateEffects,
  createBeforeCreateMutations,
  createBeforeRules,
  createBeforeUpdateMutations,
  createEffects,
  createMutations,
  createRules,
  createServers,
  MiniRouter,
  unfoldDotNotation,
} from "./servers/index";
export type {
  AdminRepoConfig,
  AdminRepoEntry,
  AdminServerOptions,
  ApiResponse,
  ApplyEffectsResult,
  BasicAuthConfig,
  BoundAdminRepoConfig,
  BoundAdminServerOptions,
  BoundCrudRepoConfig,
  BoundCrudServerOptions,
  BoundFirestoreSyncConfig,
  CreateServersDeps,
  CrudAfterBatchContext,
  CrudAfterBatchCreatedItem,
  CrudAfterBatchDeletedItem,
  CrudAfterBatchUpdatedItem,
  CrudAfterCreateContext,
  CrudAfterDeleteContext,
  CrudAfterUpdateContext,
  CrudBeforeCreateContext,
  CrudBeforeUpdateContext,
  CrudEffectOperation,
  CrudHookErrorCallback,
  CrudHookErrorContext,
  CrudHookName,
  CrudHooks,
  CrudRepoConfig,
  CrudServerOptions,
  CrudWriteOperation,
  DeepDiffReturn,
  EffectExecutionResult,
  EffectPredicateArgs,
  EffectsMap,
  FieldRole,
  ListResponseData,
  MutationContext,
  MutationRule,
  MutationsMap,
  OpenAPIHeaderParamSpec,
  OpenAPIHistoryHeadersConfig,
  PreWriteMutation,
  PreWriteMutationFn,
  QueryRequestBody,
  RepoFieldPath,
  RepoRelationKeys,
  RuleEffect,
  UserFieldPath,
} from "./servers/index";
