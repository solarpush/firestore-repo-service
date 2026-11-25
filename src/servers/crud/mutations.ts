/**
 * @module servers/crud/mutations
 *
 * Pre-write mutation engine for CRUD payload normalization and server-derived
 * field injection before persisting to Firestore.
 */

import type { AuthUser } from "../auth";
import { computeDeepDiff } from "./rules";
import type {
  CrudBeforeCreateContext,
  CrudBeforeUpdateContext,
  CrudWriteOperation,
  DeepDiffReturn,
  MutationsMap,
  PreWriteMutation,
} from "./types";

/**
 * Helper to define field-by-field (and wildcard `"*"`) pre-write mutations
 * with strong typing.
 */
export function createMutations<T>(
  mutations: MutationsMap<T>,
): MutationsMap<T> {
  return mutations;
}

async function runEntries<T>(
  entries: PreWriteMutation<T>[] | undefined,
  ctx: {
    body: Partial<T>;
    doc: T | null;
    diff: DeepDiffReturn<T>;
    key: keyof T | "*";
    operation: CrudWriteOperation;
    user?: AuthUser;
  },
): Promise<void> {
  if (!entries?.length) return;
  for (const entry of entries) {
    if (typeof entry === "function") {
      await entry(ctx);
    } else if (entry && typeof entry.mutation === "function") {
      if (entry.operations && !entry.operations.includes(ctx.operation)) {
        continue;
      }
      await entry.mutation(ctx);
    }
  }
}

/**
 * Executes a map of pre-write mutations against `body` / `diff`:
 * 1. Runs per-field mutations for each key present in `diff.changes`.
 * 2. Runs wildcard `"*"` mutations unconditionally after per-field mutations.
 */
export async function applyMutations<T>(
  body: Partial<T>,
  doc: T | null,
  diff: DeepDiffReturn<T>,
  mutationsMap: MutationsMap<T>,
  user?: AuthUser,
  operation: CrudWriteOperation = doc ? "update" : "create",
): Promise<void> {
  for (const key of Object.keys(diff.changes) as (keyof T)[]) {
    await runEntries(mutationsMap[key], {
      body,
      doc,
      diff,
      key,
      operation,
      user,
    });
  }
  await runEntries(mutationsMap["*"], {
    body,
    doc,
    diff,
    key: "*",
    operation,
    user,
  });
}

/**
 * Wraps a {@link MutationsMap} into a `hooks.beforeUpdate` handler
 * (analogous to `createBeforeRules`).
 */
export function createBeforeUpdateMutations<T>(
  mutationsMap: MutationsMap<T>,
): (ctx: CrudBeforeUpdateContext<T>) => Promise<void> {
  return async (ctx: CrudBeforeUpdateContext<T>): Promise<void> => {
    await applyMutations(
      ctx.body,
      ctx.doc,
      ctx.diff,
      mutationsMap,
      ctx.user,
      "update",
    );
  };
}

/**
 * Wraps a {@link MutationsMap} into a `hooks.beforeCreate` handler
 * (analogous to `createBeforeRules`).
 */
export function createBeforeCreateMutations<T>(
  mutationsMap: MutationsMap<T>,
): (ctx: CrudBeforeCreateContext<T>) => Promise<void> {
  return async (ctx: CrudBeforeCreateContext<T>): Promise<void> => {
    const diff = computeDeepDiff(
      {} as Record<string, unknown>,
      ctx.body as Record<string, unknown>,
    ) as DeepDiffReturn<T>;
    await applyMutations(
      ctx.body,
      null,
      diff,
      mutationsMap,
      ctx.user,
      "create",
    );
  };
}
