/**
 * @module servers/crud/rules
 *
 * Rules and diff engine for CRUD authorization and field-level before rules.
 */
import { valuesEqual } from "../../history/diff";
import type { AuthUser } from "../auth";
import type {
  CrudUpdateRuleContext,
  DeepDiffReturn,
  Rule,
  RulesMap,
} from "./types";

const UNSAFE_PATH_SEGMENTS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function isSafePath(segments: string[]): boolean {
  return (
    segments.length > 0 &&
    segments.every((seg) => seg.length > 0 && !UNSAFE_PATH_SEGMENTS.has(seg))
  );
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  if (v instanceof Date) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === null || proto === Object.prototype;
}

function getByPath(obj: unknown, segments: string[]): unknown {
  let cur: unknown = obj;
  for (const seg of segments) {
    if (!isPlainRecord(cur)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

function setByPathImmutable(
  root: Record<string, unknown>,
  segments: string[],
  value: unknown,
): void {
  let cur: Record<string, unknown> = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    const existing = cur[seg];
    const next: Record<string, unknown> = isPlainRecord(existing)
      ? { ...existing }
      : {};
    cur[seg] = next;
    cur = next;
  }
  cur[segments[segments.length - 1]!] = value;
}

/**
 * Unfolds flat dot-notation keys (e.g. `{"a.b": 1}`) into nested plain objects
 * (`{ a: { b: 1 } }`) without mutating `input`. Returns `input` as-is when no
 * dot-notation keys are present.
 */
export function unfoldDotNotation<T extends Record<string, unknown>>(
  input: T,
): T {
  if (!input || typeof input !== "object") return input;
  const keys = Object.keys(input);
  if (!keys.some((k) => k.includes("."))) return input;

  const out: Record<string, unknown> = {};
  for (const [rawKey, val] of Object.entries(input)) {
    if (!rawKey.includes(".")) {
      if (UNSAFE_PATH_SEGMENTS.has(rawKey)) continue;
      out[rawKey] = val;
    } else {
      const segments = rawKey.split(".");
      if (!isSafePath(segments)) continue;
      setByPathImmutable(out, segments, val);
    }
  }
  return out as T;
}

/**
 * Computes a typed diff between the existing document (`before`) and the incoming partial changes (`changesInput`).
 * Only fields whose values have actually changed (via structural equality) are included in `changes`.
 *
 * Supports Firestore dot-notation keys (e.g. `{"catalogPrices.idfPrice": 0}`):
 * - Unfolds dot-paths immutably into `after` (preserving sibling sub-fields from `before` without mutating `before`).
 * - Indexes `changes` under the root model key (`changes.catalogPrices = { idfPrice: 0 }`) so `applyRules`,
 *   `applyMutations`, and `applyEffects` evaluate rules registered on `keyof T`.
 */
export function computeDeepDiff<T extends Record<string, unknown>>(
  before: T,
  changesInput: Partial<T>,
): DeepDiffReturn<T> {
  const beforeObj = before || ({} as T);
  const changes: Partial<T> = {};
  const after: T = { ...beforeObj };
  const touchedDotRoots = new Set<string>();

  for (const [key, val] of Object.entries(changesInput || {})) {
    if (!key.includes(".")) {
      if (UNSAFE_PATH_SEGMENTS.has(key)) continue;
      const oldVal = (beforeObj as any)[key];
      (after as any)[key] = val;
      if (!valuesEqual(oldVal, val)) {
        (changes as any)[key] = val;
      } else {
        delete (changes as any)[key];
      }
      touchedDotRoots.delete(key);
      continue;
    }

    const segments = key.split(".");
    if (!isSafePath(segments)) continue;

    const currentVal = getByPath(after, segments);
    if (!valuesEqual(currentVal, val)) {
      setByPathImmutable(after as Record<string, unknown>, segments, val);
      setByPathImmutable(changes as Record<string, unknown>, segments, val);
      touchedDotRoots.add(segments[0]!);
    }
  }

  for (const rootKey of touchedDotRoots) {
    if (valuesEqual((beforeObj as any)[rootKey], (after as any)[rootKey])) {
      delete (changes as any)[rootKey];
      if (Object.prototype.hasOwnProperty.call(beforeObj, rootKey)) {
        (after as any)[rootKey] = (beforeObj as any)[rootKey];
      } else {
        delete (after as any)[rootKey];
      }
    }
  }

  return {
    before: beforeObj,
    after,
    changes,
  };
}

/**
 * Helper to define field-by-field before-rules with strong typing.
 */
export function createRules<T>(
  rules: RulesMap<T>,
): RulesMap<T> {
  return rules;
}

/**
 * Executes a map of field rules against a computed diff.
 * Evaluates rules only for the keys that changed in `diff.changes`.
 * Returns `{ allowed: true }` if all rules pass, or `{ allowed: false, reason: rule.description }` on the first failure.
 */
export async function applyRules<T>(
  diff: DeepDiffReturn<T>,
  rulesMap: RulesMap<T>,
  user?: AuthUser,
): Promise<{ allowed: boolean; reason?: string }> {
  const changes = diff.changes || {};
  for (const key of Object.keys(changes) as (keyof T)[]) {
    const rules = rulesMap[key];
    if (rules && rules.length > 0) {
      for (const rule of rules) {
        const res = await rule.rule({
          diff,
          key,
          user,
          authenticatedUser: user,
        });
        if (res === false) {
          return { allowed: false, reason: rule.description };
        }
      }
    }
  }
  return { allowed: true };
}

/**
 * Wraps a rules map into a standard `rules.update` handler for `createCrudServer`.
 */
export function createBeforeRules<T>(
  rulesMap: RulesMap<T>,
): (ctx: CrudUpdateRuleContext<T>) => Promise<{ allowed: boolean; reason?: string }> {
  return async (ctx: CrudUpdateRuleContext<T>) => {
    return applyRules(ctx.diff, rulesMap, ctx.user);
  };
}
