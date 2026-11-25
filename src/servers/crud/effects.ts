/**
 * @module servers/crud/effects
 *
 * Reactive post-write effects engine aligned with `rules.ts` / `mutations.ts`.
 * Evaluates field-level and wildcard `"*"` effect rules against a recomputed diff,
 * captures per-rule errors without aborting sibling effects, and aggregates
 * optional follow-up document patches (`changesNeeded`).
 */

import type { AuthUser } from "../auth";
import type {
  ApplyEffectsResult,
  CrudAfterUpdateContext,
  CrudEffectOperation,
  DeepDiffReturn,
  EffectExecutionResult,
  EffectsMap,
  RuleEffect,
} from "./types";

/**
 * Helper to define field-by-field (and wildcard `"*"`) post-write effects
 * with strong typing.
 */
export function createEffects<T, TContext>(
  effects: EffectsMap<T, TContext>,
): EffectsMap<T, TContext> {
  return effects;
}

async function runEffectList<T, TContext>(
  rules: RuleEffect<T, TContext>[] | undefined,
  key: keyof T | "*",
  diff: DeepDiffReturn<T>,
  context: TContext,
  results: EffectExecutionResult[],
  changesNeeded: Partial<T>,
  user?: AuthUser,
  operation?: CrudEffectOperation,
): Promise<Partial<T>> {
  if (!rules?.length) return changesNeeded;
  let merged = changesNeeded;

  for (const rule of rules) {
    let err: unknown = null;
    let isCalled = false;
    try {
      isCalled = Boolean(await rule.rule({ diff, key, user, operation }));
      if (isCalled) {
        const patch = await rule.handler(context);
        if (patch) merged = { ...merged, ...patch };
      }
    } catch (error) {
      err = error;
    }
    results.push({
      key: String(key),
      description: rule.description,
      isCalled,
      error: err,
    });
  }
  return merged;
}

/**
 * Executes a map of reactive effects against a computed `diff`:
 * 1. Runs per-field effects for every key in `diff.changes`.
 * 2. Runs wildcard `"*"` effects after per-field effects.
 *
 * Each effect is isolated in a `try/catch` so one failure never prevents
 * remaining effects from executing. Any `Partial<T>` patches returned by
 * handlers are merged into `changesNeeded`.
 */
export async function applyEffects<T, TContext>(
  diff: DeepDiffReturn<T>,
  effectsMap: EffectsMap<T, TContext>,
  context: TContext,
  user?: AuthUser,
  operation: CrudEffectOperation = "update",
): Promise<ApplyEffectsResult<T>> {
  const results: EffectExecutionResult[] = [];
  let changesNeeded = {} as Partial<T>;

  for (const key of Object.keys(diff.changes) as (keyof T)[]) {
    changesNeeded = await runEffectList(
      effectsMap[key],
      key,
      diff,
      context,
      results,
      changesNeeded,
      user,
      operation,
    );
  }

  changesNeeded = await runEffectList(
    effectsMap["*"],
    "*",
    diff,
    context,
    results,
    changesNeeded,
    user,
    operation,
  );

  return {
    results,
    changesNeeded,
    hasErrors: results.some((r) => r.error !== null),
  };
}

/**
 * Wraps an {@link EffectsMap} into a `hooks.afterUpdate` handler
 * (analogous to `createBeforeRules`).
 */
export function createAfterUpdateEffects<T, TContext>(
  effectsMap: EffectsMap<T, TContext>,
  buildContext: (ctx: CrudAfterUpdateContext<T>) => TContext,
  options?: {
    onRuleError?: (
      result: EffectExecutionResult,
      ctx: CrudAfterUpdateContext<T>,
    ) => void | Promise<void>;
  },
): (ctx: CrudAfterUpdateContext<T>) => Promise<void | Partial<T>> {
  return async (
    ctx: CrudAfterUpdateContext<T>,
  ): Promise<void | Partial<T>> => {
    const context = buildContext(ctx);
    const { results, changesNeeded } = await applyEffects(
      ctx.diff,
      effectsMap,
      context,
      ctx.user,
      "update",
    );

    if (options?.onRuleError) {
      for (const r of results) {
        if (r.error) {
          await options.onRuleError(r, ctx);
        }
      }
    }

    return Object.keys(changesNeeded).length > 0 ? changesNeeded : undefined;
  };
}
