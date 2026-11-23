import type {
  CollectionReference,
  DocumentReference,
  DocumentSnapshot,
  Query,
  Transaction,
  WriteBatch,
} from "firebase-admin/firestore";
import type {
  SystemBackfillOptions,
  SystemBackfillResult,
} from "../methods/system";
import type { createPaginationIterator, PaginationResult } from "../pagination";
import type {
  DeepPartial,
  DotNotationUpdate,
  GetOptions,
  GetResult,
  ExtractReturnDoc,
  QueryOptions,
  RelationConfig,
  RepositoryConfig,
} from "../shared/types";

/**
 * Extract the target model type from a relation config
 * @internal
 */
type ExtractTargetModel<TRelation> =
  TRelation extends RelationConfig<any, any, any, infer TTargetModel>
    ? TTargetModel
    : never;

/**
 * Typed populate options with select based on target model keys
 */
export type PopulateOptionsTyped<
  TRelationalKeys,
  K extends keyof TRelationalKeys,
> =
  | {
      /** Single relation key to populate */
      relation: K;
      /** Fields to select for this relation (typed to target model) */
      select?: (keyof ExtractTargetModel<TRelationalKeys[K]>)[];
    }
  | {
      /** Multiple relation keys to populate */
      relations: K | K[];
      /** Fields to select per relation (keyed by relation key) */
      select?: {
        [P in K]?: (keyof ExtractTargetModel<TRelationalKeys[P]>)[];
      };
    };

/**
 * Typed include config with select based on target model keys
 */
export type IncludeConfigTyped<
  TRelationalKeys,
  K extends keyof TRelationalKeys = keyof TRelationalKeys,
> = K extends keyof TRelationalKeys
  ? {
      /** The relation key to include */
      relation: K;
      /** Fields to select from the related documents (typed to target model) */
      select?: (keyof ExtractTargetModel<TRelationalKeys[K]>)[];
    }
  : never;

/**
 * `true` when `T` is `any` (the `0 extends (1 & T)` trick).
 * @internal
 */
type IsAny<T> = 0 extends 1 & T ? true : false;

/**
 * `keyof T` for concrete models, or `any` when `T` is `any` (avoiding
 * `keyof any = string | number | symbol` which breaks contravariant method
 * assignability to `ConfiguredRepository<any>`).
 * @internal
 */
type FieldKeyOf<T> = IsAny<T> extends true ? any : keyof T;

/**
 * Typed pagination options with include support
 */
export interface PaginationWithIncludeOptionsTyped<
  T,
  TRelationalKeys,
  K extends keyof TRelationalKeys = keyof TRelationalKeys,
> {
  pageSize?: number;
  cursor?: any;
  direction?: "next" | "prev";
  orderBy?: { field: FieldKeyOf<T>; direction?: "asc" | "desc" }[];
  where?: [FieldKeyOf<T>, any, any][];
  /**
   * Simple OR: each clause is independently OR'd with the others.
   * Base `where` conditions are applied to every OR branch.
   * @example
   * orWhere: [["status", "==", "draft"], ["status", "==", "published"]]
   */
  orWhere?: [FieldKeyOf<T>, any, any][];
  /**
   * Advanced OR: each element is a GROUP of AND conditions, groups are OR'd.
   * Base `where` conditions are applied to every group.
   */
  orWhereGroups?: [FieldKeyOf<T>, any, any][][];
  select?: FieldKeyOf<T>[];
  /** Relations to include - can be relation keys or typed IncludeConfig */
  include?: IsAny<TRelationalKeys> extends true
    ? any[]
    : (K | IncludeConfigTyped<TRelationalKeys>)[];
}

/**
 * Helper type to get the system keys (documentKey + pathKey + updatedKey) that should be excluded from updates
 * @internal
 */
type SystemKeys<
  T extends RepositoryConfig<any, any, any, any, any, any, any, any, any, any, any>,
> =
  | T["documentKey"]
  | Extract<T["pathKey"], keyof T["type"]>
  | Extract<T["updatedKey"], keyof T["type"]>;

/**
 * Type for updatable data - excludes documentKey, pathKey and updatedKey (all auto-managed),
 * and supports deep-partial nested objects as well as dot-notation paths (e.g. "address.city").
 * @internal
 */
export type UpdatableData<
  T extends RepositoryConfig<any, any, any, any, any, any, any, any, any, any, any>,
> = IsAny<T> extends true
  ? any
  : DeepPartial<Omit<T["type"], SystemKeys<T>>> &
      DotNotationUpdate<Omit<T["type"], SystemKeys<T>>>;

/**
 * Type for create data - excludes pathKey, createdKey and updatedKey (auto-managed), documentKey is optional
 * @internal
 */
type CreateData<
  T extends RepositoryConfig<any, any, any, any, any, any, any, any, any, any, any>,
> = IsAny<T> extends true
  ? any
  : Omit<
      T["type"],
      | T["documentKey"]
      | Extract<T["pathKey"], keyof T["type"]>
      | Extract<T["createdKey"], keyof T["type"]>
      | Extract<T["updatedKey"], keyof T["type"]>
    > & {
      [K in T["documentKey"]]?: T["type"][K];
    };

/**
 * Helper type to extract populated data structure from a single relation.
 * Keyed by the **field name** (TFieldKey), not the repo name, to avoid collisions
 * when two different fields point to the same repository.
 * @internal
 */
type ExtractPopulatedFromRelation<TRelation, TFieldKey extends string> =
  TRelation extends RelationConfig<any, any, infer TType, infer TTargetModel>
    ? {
        [P in TFieldKey]: TType extends "one"
          ? TTargetModel | null
          : TTargetModel[];
      }
    : Record<string, never>;

/**
 * Helper type to merge multiple populated objects into one
 * @internal
 */
type UnionToIntersection<U> = (U extends any ? (k: U) => void : never) extends (
  k: infer I,
) => void
  ? I
  : never;

/**
 * Generates get.by* methods from foreign keys.
 * The second parameter accepts a boolean (returnDoc) or a GetOptions object.
 * Return type is narrowed based on whether returnDoc is true.
 * @internal
 */
export type GenerateGetMethods<
  TConfig extends RepositoryConfig<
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
  >,
> = {
  [K in TConfig["foreignKeys"][number] as K extends string
    ? `by${Capitalize<K>}`
    : never]: K extends TConfig["documentKey"]
    ? <O extends boolean | GetOptions<TConfig["type"]> = false>(
        ...args:
          | [
              ...Parameters<TConfig["documentRef"]>,
              O?
            ]
          | [
              TConfig["type"][K extends keyof TConfig["type"] ? K : never],
              O?
            ]
      ) => Promise<GetResult<TConfig["type"], O>>
    : <O extends boolean | GetOptions<TConfig["type"]> = false>(
        value: TConfig["type"][K extends keyof TConfig["type"] ? K : never],
        options?: O,
      ) => Promise<GetResult<TConfig["type"], O>>;
};

/**
 * Generates query.by* methods from query keys
 * @internal
 */
export type GenerateQueryMethods<
  TConfig extends RepositoryConfig<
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
  >,
> = {
  [K in TConfig["queryKeys"][number] as K extends string
    ? `by${Capitalize<K>}`
    : never]: (
    value: TConfig["type"][K],
    options?: QueryOptions<TConfig["type"]>,
  ) => Promise<TConfig["type"][]>;
};

/**
 * Conditional `history` namespace property derived from `THistoryEnabled`:
 * - `ConfiguredRepository<any>` → optional `{ history?: HistoryMethods<any, any[]> }`
 * - `history: { enabled: true }` → required `{ history: HistoryMethods<T, PathArgs> }`
 * - `history` omitted or `enabled: false` → `{}` (`history` is absent from the type)
 * - dynamic `enabled: boolean` → optional `{ history?: HistoryMethods<T, PathArgs> }`
 * @internal
 */
type HistoryProperty<T> = IsAny<T> extends true
  ? {
      history?: import("../history/read").HistoryMethods<any, any[]>;
    }
  : T extends RepositoryConfig<
        infer TModel,
        any,
        any,
        any,
        any,
        any,
        any,
        any,
        any,
        any,
        infer THistoryEnabled
      >
    ? [THistoryEnabled] extends [true]
      ? {
          history: import("../history/read").HistoryMethods<
            TModel,
            T["documentRef"] extends (...args: infer P) => any ? P : any[]
          >;
        }
      : [THistoryEnabled] extends [false]
        ? // eslint-disable-next-line @typescript-eslint/no-empty-object-type
          {}
        : {
            history?: import("../history/read").HistoryMethods<
              TModel,
              T["documentRef"] extends (...args: infer P) => any ? P : any[]
            >;
          }
    : // eslint-disable-next-line @typescript-eslint/no-empty-object-type
      {};

/**
 * Core methods shared by every configured repository. Kept as a dedicated named
 * alias so TypeScript's type-argument shortcut keeps `ConfiguredRepository<T>`
 * assignable to `ConfiguredRepository<any>` even with the conditional
 * {@link HistoryProperty} intersection.
 * @internal
 */
type ConfiguredRepositoryBase<
  T extends RepositoryConfig<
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
  >,
> = {
  /** @internal Phantom property to expose the model type for generic extraction */
  readonly _modelType: T["type"];
  /** @internal Whether this is a collectionGroup repository */
  readonly _isGroup: T["isGroup"];

  ref: CollectionReference | Query;

  get: GenerateGetMethods<T> & {
    byList: <K extends keyof T["type"], O extends boolean | GetOptions<T["type"]> = false>(
      key: K,
      values: T["type"][K][],
      operator?: "in" | "array-contains-any",
      options?: O,
    ) => Promise<
      ExtractReturnDoc<O> extends true
        ? Array<{ data: T["type"]; doc: DocumentSnapshot }>
        : T["type"][]
    >;
  };

  query: GenerateQueryMethods<T> & {
    by: (options: QueryOptions<T["type"]>) => Promise<T["type"][]>;
    getAll: (options?: QueryOptions<T["type"]>) => Promise<T["type"][]>;
    onSnapshot: (
      options: QueryOptions<T["type"]>,
      onNext: (data: T["type"][]) => void,
      onError?: (error: Error) => void,
    ) => () => void;
    paginate: <
      TIncludeKeys extends keyof NonNullable<T["relationalKeys"]> = never,
    >(
      options: PaginationWithIncludeOptionsTyped<
        T["type"],
        NonNullable<T["relationalKeys"]>,
        TIncludeKeys
      >,
    ) => Promise<
      [TIncludeKeys] extends [never]
        ? PaginationResult<T["type"]>
        : PaginationResult<T["type"] & { populated: Record<string, any> }>
    >;
    paginateAll(
      options: Omit<
        PaginationWithIncludeOptionsTyped<
          T["type"],
          NonNullable<T["relationalKeys"]>,
          keyof NonNullable<T["relationalKeys"]>
        >,
        "cursor" | "direction"
      >,
    ): ReturnType<typeof createPaginationIterator<T["type"]>>;
  };

  aggregate: {
    count: (options?: QueryOptions<T["type"]>) => Promise<number>;
    sum: <K extends keyof T["type"]>(
      field: K,
      options?: QueryOptions<T["type"]>,
    ) => Promise<number>;
    average: <K extends keyof T["type"]>(
      field: K,
      options?: QueryOptions<T["type"]>,
    ) => Promise<number | null>;
  };

  documentRef: T["documentRef"];

  create(data: CreateData<T>): Promise<T["type"]>;

  set(
    ...args: [
      ...Parameters<T["documentRef"]>,
      UpdatableData<T>,
      { merge?: boolean }?,
    ]
  ): Promise<T["type"]>;

  update(
    ...args: [...Parameters<T["documentRef"]>, UpdatableData<T>]
  ): Promise<T["type"]>;

  delete(...args: Parameters<T["documentRef"]>): Promise<void>;

  batch: {
    create(): {
      batch: WriteBatch;
      set(
        ...args: [
          ...Parameters<T["documentRef"]>,
          UpdatableData<T>,
          { merge?: boolean }?,
        ]
      ): void;
      update(
        ...args: [...Parameters<T["documentRef"]>, UpdatableData<T>]
      ): void;
      delete(...args: Parameters<T["documentRef"]>): void;
      commit(): Promise<void>;
    };
  };

  transaction: {
    run<R>(
      updateFunction: (transaction: {
        get(
          ...args: Parameters<T["documentRef"]>
        ): Promise<T["type"] | null>;
        set(
          ...args: [
            ...Parameters<T["documentRef"]>,
            UpdatableData<T>,
            { merge?: boolean }?,
          ]
        ): void;
        update(
          ...args: [...Parameters<T["documentRef"]>, UpdatableData<T>]
        ): void;
        delete(...args: Parameters<T["documentRef"]>): void;
        raw: Transaction;
      }) => Promise<R>,
    ): Promise<R>;
  };

  bulk: {
    set(
      items: Array<{
        docRef: DocumentReference;
        data: UpdatableData<T>;
        merge?: boolean;
      }>,
    ): Promise<void>;
    update(
      items: Array<{ docRef: DocumentReference; data: UpdatableData<T> }>,
    ): Promise<void>;
    delete(docRefs: DocumentReference[]): Promise<void>;
  };

  /**
   * Collection-wide maintenance helpers. `backfillKeys` fills the auto-managed
   * system fields (documentKey, pathKey, createdKey, updatedKey) on legacy
   * documents written outside this package — idempotent and write-minimal.
   */
  system: {
    backfillKeys(
      options?: SystemBackfillOptions,
    ): Promise<SystemBackfillResult>;
  };

  populate<
    K extends keyof NonNullable<T["relationalKeys"]>,
    TDoc extends Pick<T["type"], K & keyof T["type"]>,
  >(
    document: TDoc,
    relationKeyOrOptions:
      | K
      | K[]
      | PopulateOptionsTyped<NonNullable<T["relationalKeys"]>, K>,
  ): Promise<
    TDoc & {
      populated: UnionToIntersection<
        K extends keyof NonNullable<T["relationalKeys"]>
          ? ExtractPopulatedFromRelation<
              NonNullable<T["relationalKeys"]>[K],
              K & string
            >
          : Record<string, never>
      >;
    }
  >;
};

/**
 * Configured repository with organized methods.
 *
 * The `history` namespace is typed conditionally from `history.enabled`:
 * - `history: { enabled: true }` → `repo.history` is required (no `!` / `?.` needed)
 * - `history` omitted or `enabled: false` → `repo.history` is absent from the type
 * - dynamic `enabled: boolean` → `repo.history` is optional (`HistoryMethods | undefined`)
 */
export type ConfiguredRepository<
  T extends RepositoryConfig<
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
  >,
> = ConfiguredRepositoryBase<T> & HistoryProperty<T>;
