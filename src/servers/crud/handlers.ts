/**
 * HTTP route handlers for the CRUD API server.
 *
 * Routes:
 *   GET    /:repoName           → list documents (paginated)
 *   GET    /:repoName/:id       → get single document
 *   POST   /:repoName           → create document
 *   PUT    /:repoName/:id       → update document (full)
 *   PATCH  /:repoName/:id       → update document (partial)
 *   DELETE /:repoName/:id       → delete document
 */

import { z } from "zod";
import {
  coerceToDate,
  getDateHandling,
  maybeNormalize,
} from "../../shared/date-config";
import {
  extractPathArgsFromDoc,
  generateFirestoreId,
} from "../../shared/path-template";
import { getArrayElementType } from "../../shared/zod-compat";
import { toQueryError, type QueryErrorContext } from "../admin/index-url";
import { computeDeepDiff, unfoldDotNotation } from "./rules";
import type {
  ApiResponse,
  CrudHookErrorCallback,
  CrudHookErrorContext,
  CrudRepoEntry,
  CrudRepoRegistry,
  DeepDiffReturn,
  IndexErrorCallback,
  ListResponseData,
  QueryRequestBody,
  RuleResult,
} from "./types";

// ---------------------------------------------------------------------------
// Pagination validation
// ---------------------------------------------------------------------------

const MAX_CRUD_PAGE_SIZE = 1000;

function parseCrudPageSize(
  raw: unknown,
  defaultPageSize: number,
): { success: true; value: number } | { success: false; error: string } {
  if (raw === undefined) {
    return {
      success: true,
      value: Math.min(Math.max(1, defaultPageSize), MAX_CRUD_PAGE_SIZE),
    };
  }
  const num =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : NaN;
  if (!Number.isInteger(num) || num <= 0 || num > MAX_CRUD_PAGE_SIZE) {
    return {
      success: false,
      error: `Invalid pageSize: must be an integer between 1 and ${MAX_CRUD_PAGE_SIZE}`,
    };
  }
  return { success: true, value: num };
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

function sendJson<T>(c: any, data: ApiResponse<T>, status = 200) {
  const payload = maybeNormalize(data);
  return c.json(payload, status as any);
}

function sendSuccess<T>(
  c: any,
  data: T,
  meta?: ApiResponse["meta"],
  status = 200,
) {
  return sendJson(c, { success: true, data, meta }, status);
}

function sendError(c: any, error: string, status = 400) {
  return sendJson(c, { success: false, error }, status);
}

/**
 * Invoke the user's `indexesError` / `onIndexError` callback when a missing
 * composite index error is detected. Always wrapped in try/catch so a failing
 * callback never masks the response.
 */
async function notifyIndexError(
  c: any,
  err: unknown,
  ctx: QueryErrorContext & { repoName?: string },
  verbose: boolean,
  onIndexError?: IndexErrorCallback,
  nonFatal?: boolean,
): Promise<ReturnType<typeof toQueryError>> {
  const qe = toQueryError(err, ctx);
  if (qe.type === "index" && qe.indexUrl && onIndexError) {
    try {
      const res = onIndexError({
        indexUrl: qe.indexUrl,
        repoName: ctx.repoName ?? "",
        path: ctx.path,
        isGroup: ctx.isGroup,
        filters: ctx.filters,
        sort: ctx.sort,
        error: err,
        c,
        ...(nonFatal ? { nonFatal: true } : {}),
      });
      if (res instanceof Promise) {
        await res;
      }
    } catch (cbErr) {
      if (verbose) {
        // eslint-disable-next-line no-console
        console.error("[crudServer] Error in indexesError callback:", cbErr);
      }
    }
  }
  return qe;
}

/**
 * Send a structured error response. When the underlying Firestore error is a
 * missing-index (`FAILED_PRECONDITION` / code 9), include `errorType: "index"`
 * and an `indexUrl` pointing to the Firebase Console index-creation wizard —
 * crucial for collection-group queries where the SDK omits the link.
 */
async function sendQueryError(
  c: any,
  err: unknown,
  ctx: QueryErrorContext & { repoName?: string },
  fallbackMessage: string,
  verbose: boolean,
  onIndexError?: IndexErrorCallback,
) {
  const qe = await notifyIndexError(c, err, ctx, verbose, onIndexError);
  const isIndex = qe.type === "index";
  const status = isIndex ? 424 : 500;
  const message = isIndex
    ? qe.message
    : verbose && err instanceof Error
      ? err.message
      : fallbackMessage;
  const payload: ApiResponse = { success: false, error: message };
  if (isIndex) {
    payload.errorType = "index";
    if (qe.indexUrl) {
      payload.indexUrl = qe.indexUrl;
    }
  }
  return sendJson(c, payload, status);
}

// ---------------------------------------------------------------------------
// Zod schema helpers
// ---------------------------------------------------------------------------

/**
 * Recursively wrap z.date() with z.preprocess(coerceToDate) so that ISO strings,
 * Firestore Timestamps and {_seconds,_nanoseconds} payloads are accepted as input.
 * Only invoked when global date handling mode is "normalize".
 */
function wrapDateSchemas(schema: z.ZodType): z.ZodType {
  const def = (schema as any)._def ?? (schema as any).def;
  if (!def) return schema;
  const typeName = def.typeName ?? def.type;

  if (typeName === "ZodDate" || typeName === "date") {
    return z.preprocess((v) => coerceToDate(v) ?? v, schema as z.ZodDate);
  }
  if (typeName === "ZodObject" || typeName === "object") {
    const shape = (schema as z.ZodObject<any>).shape;
    const wrapped: Record<string, z.ZodType> = {};
    for (const [k, v] of Object.entries(shape)) {
      wrapped[k] = wrapDateSchemas(v as z.ZodType);
    }
    return z.object(wrapped);
  }
  if (typeName === "ZodArray" || typeName === "array") {
    const inner = def.element ?? def.type;
    if (inner) return z.array(wrapDateSchemas(inner));
  }
  if (typeName === "ZodOptional" || typeName === "optional") {
    const inner = def.innerType;
    if (inner) return wrapDateSchemas(inner).optional();
  }
  if (typeName === "ZodNullable" || typeName === "nullable") {
    const inner = def.innerType;
    if (inner) return wrapDateSchemas(inner).nullable();
  }
  if (typeName === "ZodDefault" || typeName === "default") {
    const inner = def.innerType;
    const dflt = def.defaultValue;
    if (inner) {
      const wrapped = wrapDateSchemas(inner);
      return typeof dflt === "function"
        ? wrapped.default(dflt())
        : wrapped.default(dflt);
    }
  }
  return schema;
}

/**
 * Pick only specified fields from a Zod schema, always excluding system-managed keys.
 *
 * - `fields` undefined or empty  → all schema fields minus systemKeys
 * - `fields` with values          → only those fields, minus systemKeys
 *
 * Security contract (issue #17): the returned schema is rebuilt from scratch
 * with `z.object(...)`, which **strips** any key not explicitly listed —
 * even when the user's root schema was declared `.passthrough()`. This
 * guarantees attacker-supplied keys (e.g. `__sync_version`, forged
 * timestamps, arbitrary metadata) can never reach Firestore via create /
 * update payloads. System keys are removed here too, so they cannot be
 * client-overridden.
 *
 * Note: a field explicitly declared as `z.any()` / `z.record(z.unknown())`
 * in the user schema is still accepted as-is by design — document such
 * free-form fields carefully, as their contents are persisted verbatim.
 */
const UNSAFE_FIELD_SEGMENTS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function isPlainInputObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  if (v instanceof Date) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === null || proto === Object.prototype;
}

export function isSystemFieldPath(path: string, systemKeys: string[]): boolean {
  if (systemKeys.includes(path)) return true;
  const parts = path.split(".");
  for (let i = 1; i < parts.length; i++) {
    if (systemKeys.includes(parts.slice(0, i).join("."))) return true;
  }
  return false;
}

export function isFieldPathAllowed(path: string, fields: string[]): boolean {
  if (fields.includes(path)) return true;
  const parts = path.split(".");
  for (let i = 1; i < parts.length; i++) {
    if (fields.includes(parts.slice(0, i).join("."))) return true;
  }
  return false;
}

function hasDescendantInFields(prefix: string, fields: string[]): boolean {
  const p = `${prefix}.`;
  return fields.some((f) => f.startsWith(p));
}

function subSystemKeysFor(prefix: string, systemKeys: string[]): string[] {
  const p = `${prefix}.`;
  const out: string[] = [];
  for (const sk of systemKeys) {
    if (sk.startsWith(p)) out.push(sk.slice(p.length));
  }
  return out;
}

function restrictFieldSchema(
  fieldSchema: z.ZodType,
  subFields: string[] | undefined,
  subSystemKeys: string[],
): z.ZodType {
  if ((!subFields || subFields.length === 0) && subSystemKeys.length === 0) {
    return fieldSchema;
  }
  const def = (fieldSchema as any)?._zod?.def ?? (fieldSchema as any)?._def;
  const typeName = def?.typeName ?? def?.type;

  if (typeName === "ZodObject" || typeName === "object") {
    return pickSchemaFields(
      fieldSchema as z.ZodObject<any>,
      subFields,
      subSystemKeys,
    );
  }
  if (typeName === "ZodOptional" || typeName === "optional") {
    const inner = def?.innerType as z.ZodType | undefined;
    return inner
      ? restrictFieldSchema(inner, subFields, subSystemKeys).optional()
      : fieldSchema;
  }
  if (typeName === "ZodNullable" || typeName === "nullable") {
    const inner = def?.innerType as z.ZodType | undefined;
    return inner
      ? restrictFieldSchema(inner, subFields, subSystemKeys).nullable()
      : fieldSchema;
  }
  if (typeName === "ZodDefault" || typeName === "default") {
    const inner = def?.innerType as z.ZodType | undefined;
    if (!inner) return fieldSchema;
    const dflt = def.defaultValue;
    const next = restrictFieldSchema(inner, subFields, subSystemKeys);
    return typeof dflt === "function"
      ? next.default(dflt())
      : next.default(dflt);
  }
  return fieldSchema;
}

export function pickSchemaFields(
  schema: z.ZodObject<any>,
  fields: string[] | undefined,
  systemKeys: string[] = [],
): z.ZodObject<any> {
  const shape = schema.shape;
  const picked: Record<string, z.ZodType> = {};

  if (!fields || fields.length === 0) {
    for (const key of Object.keys(shape)) {
      if (systemKeys.includes(key)) continue;
      const subSys = subSystemKeysFor(key, systemKeys);
      picked[key] =
        subSys.length > 0
          ? restrictFieldSchema(shape[key]!, undefined, subSys)
          : shape[key]!;
    }
    return z.object(picked);
  }

  const directKeys = new Set<string>();
  const subGroups = new Map<string, string[]>();

  for (const field of fields) {
    if (isSystemFieldPath(field, systemKeys)) continue;
    const dot = field.indexOf(".");
    if (dot === -1) {
      directKeys.add(field);
    } else {
      const parent = field.slice(0, dot);
      const child = field.slice(dot + 1);
      if (!parent || !child || systemKeys.includes(parent)) continue;
      if (!subGroups.has(parent)) subGroups.set(parent, []);
      subGroups.get(parent)!.push(child);
    }
  }

  for (const key of directKeys) {
    if (!Object.prototype.hasOwnProperty.call(shape, key)) continue;
    const subSys = subSystemKeysFor(key, systemKeys);
    picked[key] =
      subSys.length > 0
        ? restrictFieldSchema(shape[key]!, undefined, subSys)
        : shape[key]!;
  }

  for (const [parent, subFields] of subGroups) {
    if (directKeys.has(parent)) continue;
    if (!Object.prototype.hasOwnProperty.call(shape, parent)) continue;
    const subSys = subSystemKeysFor(parent, systemKeys);
    picked[parent] = restrictFieldSchema(shape[parent]!, subFields, subSys);
  }

  return z.object(picked);
}

/** Helper to unwrap Zod modifiers (optional, nullable, default, catch, effects, etc.) */
function unwrapZodType(zodType: any): any {
  let cur = zodType;
  while (cur) {
    const def = cur._zod?.def ?? cur._def;
    if (!def) break;
    if (def.innerType) {
      cur = def.innerType;
    } else if (def.schema) {
      cur = def.schema;
    } else if (
      def.type === "optional" ||
      def.type === "nullable" ||
      def.type === "default" ||
      def.type === "catch" ||
      def.type === "effects"
    ) {
      cur = def.innerType ?? def.schema;
    } else {
      break;
    }
  }
  return cur;
}

/** Resolve a dot-notation path (e.g. "address.city") from a Zod schema */
function resolveFieldPathSchema(entrySchema: any, path: string): any {
  const parts = path.split(".");
  if (parts.some((p) => !p || UNSAFE_FIELD_SEGMENTS.has(p))) {
    return undefined;
  }
  let cur = unwrapZodType(entrySchema);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const shape: Record<string, any> | undefined = (cur as any)?.shape;
    if (!shape || !Object.prototype.hasOwnProperty.call(shape, part)) {
      return undefined;
    }
    const rawSub = shape[part];
    if (i === parts.length - 1) {
      return rawSub;
    }
    cur = unwrapZodType(rawSub);
  }
  return cur;
}

/** Recursively make Zod objects deep-partial for PATCH updates */
function makeDeepPartial(s: z.ZodType): z.ZodType {
  const def = (s as any)?._zod?.def ?? (s as any)?._def;
  const typeName = def?.typeName ?? def?.type;

  if (typeName === "ZodObject" || typeName === "object") {
    const shape = (s as z.ZodObject<any>).shape;
    const newShape: Record<string, z.ZodType> = {};
    for (const [k, v] of Object.entries(shape)) {
      newShape[k] = makeDeepPartial(v as z.ZodType);
    }
    return z.object(newShape).partial();
  }

  if (typeName === "ZodOptional" || typeName === "optional") {
    const inner = def.innerType as z.ZodType | undefined;
    if (!inner) return s;
    const nextInner = makeDeepPartial(inner);
    return nextInner === inner ? s : nextInner.optional();
  }

  if (typeName === "ZodNullable" || typeName === "nullable") {
    const inner = def.innerType as z.ZodType | undefined;
    if (!inner) return s;
    const nextInner = makeDeepPartial(inner);
    return nextInner === inner ? s : nextInner.nullable();
  }

  if (typeName === "ZodDefault" || typeName === "default") {
    const inner = def.innerType as z.ZodType | undefined;
    if (!inner) return s;
    return makeDeepPartial(inner).optional();
  }

  if (typeName === "ZodUnion" || typeName === "union") {
    const options = def.options as z.ZodType[] | undefined;
    if (!options || options.length < 2) return s;
    const nextOptions = options.map((opt) => makeDeepPartial(opt));
    const changed = nextOptions.some((opt, i) => opt !== options[i]);
    return changed ? z.union(nextOptions as any) : s;
  }

  return s;
}

function collectRestrictedSubFields(
  currentPath: string,
  value: unknown,
  fields: string[],
  systemKeys: string[],
  partial: boolean,
  rawDataObj: Record<string, unknown>,
  dotEntries: Record<string, unknown>,
): string | null {
  if (!isPlainInputObject(value) || Object.keys(value).length === 0) {
    return `Field '${currentPath}' is not allowed for this operation`;
  }

  for (const [subKey, subVal] of Object.entries(value)) {
    if (UNSAFE_FIELD_SEGMENTS.has(subKey) || subKey.includes(".")) {
      return "Invalid field name";
    }
    const subPath = `${currentPath}.${subKey}`;
    if (isSystemFieldPath(subPath, systemKeys)) continue;

    if (isFieldPathAllowed(subPath, fields)) {
      if (partial) {
        if (
          Object.prototype.hasOwnProperty.call(rawDataObj, subPath) ||
          Object.prototype.hasOwnProperty.call(dotEntries, subPath)
        ) {
          return `Conflicting field paths '${currentPath}' and '${subPath}' in update payload`;
        }
        dotEntries[subPath] = subVal;
      }
    } else if (hasDescendantInFields(subPath, fields)) {
      const err = collectRestrictedSubFields(
        subPath,
        subVal,
        fields,
        systemKeys,
        partial,
        rawDataObj,
        dotEntries,
      );
      if (err) return err;
    } else {
      return `Field '${subPath}' is not allowed for this operation`;
    }
  }
  return null;
}

/**
 * Validate data against schema and return parsed result or error.
 * Supports dot-notation keys (e.g. "address.city") on partial updates and deep partial nested objects.
 */
function validateData(
  schema: z.ZodObject<any>,
  data: unknown,
  fields: string[] | undefined,
  partial = false,
  systemKeys: string[] = [],
):
  | { success: true; data: Record<string, unknown> }
  | { success: false; error: string } {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { success: false, error: "Data payload must be an object" };
  }

  try {
    const dataObj = data as Record<string, unknown>;
    const resultData: Record<string, unknown> = {};
    const normalEntries: Record<string, unknown> = {};
    const dotEntries: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(dataObj)) {
      if (UNSAFE_FIELD_SEGMENTS.has(key)) {
        return { success: false, error: "Invalid field name" };
      }

      if (key.includes(".")) {
        const parts = key.split(".");
        if (parts.some((p) => !p || UNSAFE_FIELD_SEGMENTS.has(p))) {
          return {
            success: false,
            error: `Field '${key}' does not exist in schema`,
          };
        }
        if (isSystemFieldPath(key, systemKeys)) {
          continue;
        }
        if (!partial) {
          return {
            success: false,
            error: `Dot-notation field '${key}' is only allowed for partial updates`,
          };
        }
        dotEntries[key] = value;
      } else {
        if (isSystemFieldPath(key, systemKeys)) {
          continue;
        }
        if (
          fields &&
          fields.length > 0 &&
          !fields.includes(key) &&
          hasDescendantInFields(key, fields)
        ) {
          const err = collectRestrictedSubFields(
            key,
            value,
            fields,
            systemKeys,
            partial,
            dataObj,
            dotEntries,
          );
          if (err) {
            return { success: false, error: err };
          }
          if (!partial) {
            normalEntries[key] = value;
          }
          continue;
        }
        normalEntries[key] = value;
      }
    }

    for (const [key, value] of Object.entries(dotEntries)) {
      if (fields && fields.length > 0) {
        if (!isFieldPathAllowed(key, fields)) {
          return {
            success: false,
            error: `Field '${key}' is not allowed for this operation`,
          };
        }
      }
      const fieldSchema = resolveFieldPathSchema(schema, key);
      if (!fieldSchema) {
        return {
          success: false,
          error: `Field '${key}' does not exist in schema`,
        };
      }
      const effectiveFieldSchema = partial
        ? makeDeepPartial(fieldSchema)
        : fieldSchema;
      const wrappedSchema =
        getDateHandling() === "normalize"
          ? wrapDateSchemas(effectiveFieldSchema)
          : effectiveFieldSchema;
      const parsedValue = wrappedSchema.parse(value);
      resultData[key] = parsedValue;
    }

    if (
      !partial ||
      Object.keys(normalEntries).length > 0 ||
      Object.keys(resultData).length === 0
    ) {
      const targetSchema = pickSchemaFields(schema, fields, systemKeys);
      const partialSchema = partial
        ? (makeDeepPartial(targetSchema) as z.ZodObject<any>)
        : targetSchema;
      const finalSchema =
        getDateHandling() === "normalize"
          ? (wrapDateSchemas(partialSchema) as z.ZodObject<any>)
          : partialSchema;
      const parsedNormal = finalSchema.parse(normalEntries);
      Object.assign(resultData, parsedNormal);
    }

    // Reject conflicting ancestor / descendant paths (e.g. "baseUser" + "baseUser.role")
    const finalKeys = Object.keys(resultData);
    for (let i = 0; i < finalKeys.length; i++) {
      const k1 = finalKeys[i]!;
      const prefix = `${k1}.`;
      for (let j = 0; j < finalKeys.length; j++) {
        if (i === j) continue;
        const k2 = finalKeys[j]!;
        if (k2.startsWith(prefix)) {
          return {
            success: false,
            error: `Conflicting field paths '${k1}' and '${k2}' in update payload`,
          };
        }
      }
    }

    return { success: true, data: resultData };
  } catch (err) {
    if (err instanceof z.ZodError) {
      const messages = err.issues.map(
        (e) => `${e.path.join(".")}: ${e.message}`,
      );
      return {
        success: false,
        error: `Validation failed: ${messages.join(", ")}`,
      };
    }
    return { success: false, error: "Validation failed" };
  }
}

// ---------------------------------------------------------------------------
// Filter parsing
// ---------------------------------------------------------------------------

export type WhereOp =
  | "=="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "in"
  | "not-in"
  | "array-contains"
  | "array-contains-any";

const OP_MAP: Record<string, WhereOp> = {
  eq: "==",
  "==": "==",
  ne: "!=",
  "!=": "!=",
  lt: "<",
  "<": "<",
  lte: "<=",
  "<=": "<=",
  gt: ">",
  ">": ">",
  gte: ">=",
  ">=": ">=",
  in: "in",
  nin: "not-in",
  "not-in": "not-in",
  not_in: "not-in",
  contains: "array-contains",
  "array-contains": "array-contains",
  array_contains: "array-contains",
  arrayContains: "array-contains",
  containsAny: "array-contains-any",
  "array-contains-any": "array-contains-any",
  array_contains_any: "array-contains-any",
  arrayContainsAny: "array-contains-any",
};

/**
 * Normalize any operator string (e.g. contains, array-contains, eq, nin) to a canonical WhereOp.
 */
export function normalizeWhereOp(op: string): WhereOp {
  return OP_MAP[op] ?? (op as WhereOp);
}

function isValidOp(op: string): boolean {
  return op in OP_MAP;
}

interface ParsedFilter {
  field: string;
  op: WhereOp;
  value: unknown;
}

/**
 * Safely parse a filter value using the entity's schema field definition (if present).
 * If safeParse succeeds, returns the parsed data.
 * If safeParse fails on a single value but value is an Array, attempts to safeParse each item.
 */
export function parseFieldValue(
  entrySchema: unknown,
  field: string,
  val: unknown,
  op?: WhereOp | string,
): { success: true; data: unknown } | { success: false; error: string } {
  const fieldSchema = resolveFieldPathSchema(entrySchema, field);
  if (!fieldSchema || typeof fieldSchema.safeParse !== "function") {
    return { success: true, data: val };
  }

  const normalizedOp = op ? normalizeWhereOp(op) : undefined;
  const unwrapped = unwrapZodType(fieldSchema);
  const elemSchema = getArrayElementType(unwrapped);

  // If the operator is array-contains, validate against the element schema
  if (normalizedOp === "array-contains") {
    const targetSchema = elemSchema ?? fieldSchema;
    if (typeof targetSchema.safeParse === "function") {
      const parsed = targetSchema.safeParse(val);
      if (parsed.success) {
        return { success: true, data: parsed.data };
      }
      const messages = parsed.error.issues
        .map((e: any) => e.message)
        .join(", ");
      return { success: false, error: messages };
    }
    return { success: true, data: val };
  }

  // If the operator is array-contains-any, validate each element
  if (normalizedOp === "array-contains-any") {
    if (!Array.isArray(val)) {
      return {
        success: false,
        error: "Expected array value for array-contains-any",
      };
    }
    const targetSchema = elemSchema ?? fieldSchema;
    const parsedArray: unknown[] = [];
    for (const item of val) {
      if (typeof targetSchema.safeParse === "function") {
        const itemParsed = targetSchema.safeParse(item);
        if (itemParsed.success) {
          parsedArray.push(itemParsed.data);
        } else {
          const errorMessage = itemParsed.error.issues
            .map((e: any) => e.message)
            .join(", ");
          return { success: false, error: errorMessage };
        }
      } else {
        parsedArray.push(item);
      }
    }
    return { success: true, data: parsedArray };
  }

  // Standard safeParse for the field
  const parsed = fieldSchema.safeParse(val);
  if (parsed.success) {
    return { success: true, data: parsed.data };
  }

  // If safeParse failed and val is an Array (e.g. for in / not-in on scalar field),
  // try parsing each item with targetSchema
  if (Array.isArray(val)) {
    const targetSchema = elemSchema ?? fieldSchema;
    const parsedArray: unknown[] = [];
    for (const item of val) {
      if (typeof targetSchema.safeParse === "function") {
        const itemParsed = targetSchema.safeParse(item);
        if (itemParsed.success) {
          parsedArray.push(itemParsed.data);
        } else {
          const errorMessage = itemParsed.error.issues
            .map((e: any) => e.message)
            .join(", ");
          return { success: false, error: errorMessage };
        }
      } else {
        parsedArray.push(item);
      }
    }
    return { success: true, data: parsedArray };
  }

  const messages = parsed.error.issues
    .map((e: any) => e.message)
    .join(", ");
  return { success: false, error: messages };
}

/**
 * Parse query params into filter conditions.
 * Supports:
 *   - field=value           → field == value
 *   - field__op=value       → field op value (e.g., status__ne=draft → status != draft)
 *   - field__in=a,b,c       → field in [a, b, c]
 */
export function parseFilters(
  query: Record<string, string | string[] | undefined>,
  filterableFields: string[] | undefined,
): ParsedFilter[] {
  const filters: ParsedFilter[] = [];
  const allowedFields = filterableFields ? new Set(filterableFields) : null;

  for (const [key, rawVal] of Object.entries(query)) {
    if (rawVal === undefined) continue;

    // Skip pagination/meta params
    if (
      [
        "cursor",
        "direction",
        "limit",
        "pageSize",
        "orderBy",
        "orderDir",
        "select",
        "includes",
        "withTotal",
      ].includes(key)
    )
      continue;

    const val = Array.isArray(rawVal) ? rawVal[0] : rawVal;
    if (val === undefined || val === "") continue;

    // Parse field__op format
    const lastDoubleUnderscore = key.lastIndexOf("__");
    let field: string;
    let op: WhereOp = "==";

    if (lastDoubleUnderscore !== -1) {
      const fieldCandidate = key.slice(0, lastDoubleUnderscore);
      const opKey = key.slice(lastDoubleUnderscore + 2);
      if (isValidOp(opKey)) {
        field = fieldCandidate;
        op = normalizeWhereOp(opKey);
      } else {
        field = key;
        op = "==";
      }
    } else {
      field = key;
    }

    // Check if field is filterable
    if (allowedFields && !allowedFields.has(field)) continue;

    // Parse value
    let parsedVal: unknown = val;

    // Handle "in", "not-in", and "array-contains-any" operators (comma-separated)
    if (op === "in" || op === "not-in" || op === "array-contains-any") {
      parsedVal = val.split(",").map((v) => parseValue(v.trim()));
    } else {
      parsedVal = parseValue(val);
    }

    filters.push({ field, op, value: parsedVal });
  }

  return filters;
}

/**
 * Parse a string value into appropriate type.
 */
function parseValue(val: string): unknown {
  // Boolean
  if (val === "true") return true;
  if (val === "false") return false;
  if (val === "null" || val === "__null__") return null;

  // Number
  const num = Number(val);
  if (!isNaN(num) && val !== "") return num;

  // String
  return val;
}

// ---------------------------------------------------------------------------
// Cursor serialization helpers
// ---------------------------------------------------------------------------

/**
 * Serialize a Firestore DocumentSnapshot to a JSON-safe cursor object.
 */
function serializeCursor(
  snapshot: import("firebase-admin/firestore").DocumentSnapshot | undefined,
): Record<string, unknown> | null {
  if (!snapshot) return null;
  return {
    docId: snapshot.id,
    docPath: snapshot.ref?.path ?? undefined,
  };
}

/**
 * Deserialize a cursor object back to a DocumentSnapshot.
 * Fetches the document from Firestore to get the actual snapshot.
 * Supports root collections and subcollections/collection groups via full docPath.
 */
async function deserializeCursor(
  entry: CrudRepoEntry,
  cursor: unknown,
): Promise<import("firebase-admin/firestore").DocumentSnapshot | undefined> {
  if (!cursor) return undefined;

  let cursorObj: Record<string, unknown> | undefined;
  if (typeof cursor === "string") {
    try {
      cursorObj = JSON.parse(cursor);
    } catch {
      cursorObj = cursor.includes("/")
        ? { docPath: cursor }
        : { docId: cursor };
    }
  } else if (typeof cursor === "object") {
    cursorObj = cursor as Record<string, unknown>;
  }

  if (!cursorObj) return undefined;

  const docPath =
    typeof cursorObj.docPath === "string" ? cursorObj.docPath : undefined;
  const docId =
    typeof cursorObj.docId === "string" ? cursorObj.docId : undefined;

  try {
    const colRef = entry.repo.ref as any;
    const firestore = colRef?.firestore;

    // 1. If docPath is available and firestore instance exists, get doc directly by full path
    if (docPath && firestore && typeof firestore.doc === "function") {
      const snapshot = await firestore.doc(docPath).get();
      if (snapshot.exists) return snapshot;
    }

    // 2. If docId is a full path (e.g. "users/u1/comments/c1"), get doc by full path
    if (docId && docId.includes("/") && firestore && typeof firestore.doc === "function") {
      const snapshot = await firestore.doc(docId).get();
      if (snapshot.exists) return snapshot;
    }

    // 3. Root collection fallback (colRef.doc exists for CollectionReference)
    if (docId && typeof colRef.doc === "function") {
      const snapshot = await colRef.doc(docId).get();
      if (snapshot.exists) return snapshot;
    }

    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extract a non-empty plain object of defined fields from a hook's optional
 * `changesNeeded` return value (`Partial<T>`). Returns `null` when empty or
 * not a plain object, and strips `undefined` entries so Firestore `.update()`
 * does not fail on undefined values.
 */
function pickDefinedChanges(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const defined: Record<string, unknown> = {};
  let count = 0;
  for (const [k, v] of Object.entries(value)) {
    if (v !== undefined) {
      defined[k] = v;
      count++;
    }
  }
  return count > 0 ? defined : null;
}

// ---------------------------------------------------------------------------
// Handlers factory
// ---------------------------------------------------------------------------

export function createCrudHandlers(
  registry: CrudRepoRegistry,
  basePath: string,
  verbose: boolean,
  onIndexError?: IndexErrorCallback,
  onHookError?: CrudHookErrorCallback,
) {
  /**
   * Report an error thrown by a post-write hook (or its follow-up `changesNeeded`
   * update) without turning a committed write into a misleading HTTP 500.
   */
  async function reportHookError(
    entry: CrudRepoEntry,
    logger: any,
    errCtx: Omit<CrudHookErrorContext, "error">,
    error: unknown,
  ): Promise<void> {
    let handled = false;
    if (entry.hooks?.onAfterError) {
      handled = true;
      try {
        const res = entry.hooks.onAfterError(error, errCtx.hook);
        if (res instanceof Promise) {
          await res;
        }
      } catch (cbErr) {
        // eslint-disable-next-line no-console
        console.error("[crudServer] Error in hooks.onAfterError callback:", cbErr);
      }
    }
    if (onHookError) {
      handled = true;
      try {
        const res = onHookError({ ...errCtx, error });
        if (res instanceof Promise) {
          await res;
        }
      } catch (cbErr) {
        // eslint-disable-next-line no-console
        console.error("[crudServer] Error in onHookError callback:", cbErr);
      }
    }
    if (handled) return;
    if (logger && typeof logger.error === "function") {
      logger.error(error, {
        hook: errCtx.hook,
        repoName: errCtx.repoName,
        path: errCtx.path,
        ...(errCtx.id !== undefined ? { id: errCtx.id } : {}),
        ...(errCtx.pathArgs !== undefined
          ? { pathArgs: errCtx.pathArgs }
          : {}),
      });
      return;
    }
    // eslint-disable-next-line no-console
    console.error(
      `[crudServer] Hook "${errCtx.hook}" failed on repo "${errCtx.repoName}":`,
      {
        hook: errCtx.hook,
        repoName: errCtx.repoName,
        path: errCtx.path,
        ...(errCtx.id !== undefined ? { id: errCtx.id } : {}),
        ...(errCtx.pathArgs !== undefined
          ? { pathArgs: errCtx.pathArgs }
          : {}),
        error,
      },
    );
  }
  // ── Authorization helpers ───────────────────────────────────────────────
  /**
   * Default-deny gate: when the server has `auth` configured, reject any
   * operation without an explicit rule. When `auth` is absent, rules are
   * ignored entirely (open API).
   */
  async function assertRule<TCtx>(
    c: any,
    entry: CrudRepoEntry,
    op: keyof NonNullable<CrudRepoEntry["rules"]>,
    ctx: TCtx,
  ): Promise<{ allowed: boolean; errorResponse?: any }> {
    if (!entry.rules) return { allowed: true };
    const rule = entry.rules?.[op] as
      | ((c: TCtx) => RuleResult | Promise<RuleResult>)
      | undefined;
    if (!rule) {
      return {
        allowed: false,
        errorResponse: sendError(
          c,
          `Operation "${op}" is not allowed for this repository`,
          403,
        ),
      };
    }
    try {
      const res = await rule(ctx);
      if (res === false) {
        return {
          allowed: false,
          errorResponse: sendError(c, "Forbidden", 403),
        };
      }
      if (typeof res === "string") {
        return {
          allowed: false,
          errorResponse: sendError(c, res, 403),
        };
      }
      if (typeof res === "object" && res !== null && !res.allowed) {
        return {
          allowed: false,
          errorResponse: sendError(c, res.reason || "Forbidden", 403),
        };
      }
      return { allowed: true };
    } catch (err) {
      const message =
        verbose && err instanceof Error ? err.message : "Forbidden";
      return {
        allowed: false,
        errorResponse: sendError(c, message, 403),
      };
    }
  }

  /** Apply `rules.filter` to every doc in a list; returns the filtered slice. */
  async function applyRowFilter<T extends Record<string, unknown>>(
    entry: CrudRepoEntry,
    user: any,
    params: Record<string, string>,
    docs: T[],
  ): Promise<T[]> {
    if (!entry.rules) return docs;
    const filter = entry.rules?.filter as
      | ((c: {
          user: any;
          doc: T;
          params: Record<string, string>;
        }) => boolean | Promise<boolean>)
      | undefined;
    if (!filter) return docs;
    const out: T[] = [];
    for (const doc of docs) {
      try {
        if (await filter({ user, doc, params })) out.push(doc);
      } catch {
        // exclude on error (fail closed)
      }
    }
    return out;
  }

  /** Pull the authenticated user from the request (may be undefined when auth is off). */
  function userOf(c: any): any {
    return c.get("user") ?? c.get("docsUser") ?? null;
  }

  // ── Helper to get repo entry ────────────────────────────────────────────
  function getRepoEntry(
    repoName: string | undefined,
    c: any,
  ): CrudRepoEntry | null {
    if (!repoName) {
      const parts = c.req.path.split("/");
      for (const part of parts) {
        if (registry[part]) {
          repoName = part;
          break;
        }
      }
    }
    if (!repoName || !registry[repoName]) {
      return null;
    }
    return registry[repoName] ?? null;
  }

  /**
   * Extract Firestore document path args from a document's stored path.
   * e.g. "posts/abc/comments/xyz" → ["abc", "xyz"] (the doc-ID segments).
   */
  function extractPathArgs(
    doc: Record<string, unknown>,
    entry: CrudRepoEntry,
  ): string[] | undefined {
    return extractPathArgsFromDoc(doc, {
      pathKey: entry.pathKey,
      documentKey: entry.documentKey,
      parentKeys: entry.parentKeys,
      documentPathTemplate: entry.documentPathTemplate,
      isGroup: entry.isGroup,
    });
  }

  /**
   * Fetch a single document by its documentKey, with fallback to query
   * for collection-group repos where direct documentRef may fail.
   */
  async function fetchDocById(
    entry: CrudRepoEntry,
    docId: string,
  ): Promise<Record<string, unknown> | null> {
    const getterName = `by${entry.documentKey.charAt(0).toUpperCase()}${entry.documentKey.slice(1)}`;
    const getter = (entry.repo.get as any)[getterName];

    if (typeof getter === "function") {
      try {
        const doc = (await getter(docId)) as Record<string, unknown> | null;
        if (doc) return doc;
      } catch {
        // Direct ref may fail for subcollections — fall through to query
      }
    }

    const results = await entry.repo.query.by({
      where: [[entry.documentKey, "==", docId]],
      limit: 1,
    });
    return (results[0] as Record<string, unknown>) ?? null;
  }

  // ── LIST: GET /:repoName ────────────────────────────────────────────────
  async function handleList(ctx: any): Promise<any> {
    const c = ctx.c;

    const params = c.req.param();
    const entry = getRepoEntry(params.repoName, c);
    if (!entry) return sendError(c, `Repository not found`, 404);

    const user = userOf(c);
    const ruleCheck = await assertRule(c, entry, "list", {
      user,
      query: c.req.query(),
      params,
    });
    if (!ruleCheck.allowed) return ruleCheck.errorResponse;

    // Captured for error handling (so the catch can build an index URL)
    let ctxFilters: { field: string; op: any; value: string }[] = [];
    let ctxSort: { field: string; dir: "asc" | "desc" } | undefined;

    try {
      const query = c.req.query();
      const pageSizeRes = parseCrudPageSize(query.pageSize, entry.pageSize);
      if (!pageSizeRes.success) {
        return sendError(c, pageSizeRes.error, 400);
      }
      const pageSize = pageSizeRes.value;
      const cursor = query.cursor as string | undefined;
      const direction =
        (query.direction as string)?.toLowerCase() === "prev" ? "prev" : "next";
      const orderBy = query.orderBy as string | undefined;
      const orderDir =
        (query.orderDir as string)?.toLowerCase() === "desc" ? "desc" : "asc";
      const selectStr = query.select as string | undefined;
      const select = selectStr
        ? selectStr.split(",").map((s) => s.trim())
        : undefined;

      const withTotalParam = query.withTotal;
      const withTotal =
        withTotalParam === "true" ||
        withTotalParam === "1" ||
        withTotalParam === true;

      // Parse includes (relation population)
      let includes:
        | (string | { relation: string; select?: string[] })[]
        | undefined;
      if (entry.allowedIncludes && query.includes) {
        const rawIncludes =
          typeof query.includes === "string"
            ? query.includes.split(",").map((s: string) => s.trim())
            : Array.isArray(query.includes)
              ? query.includes
              : [];
        includes = rawIncludes.filter(
          (inc: string) =>
            typeof inc === "string" && entry.allowedIncludes!.includes(inc),
        );
        if (includes?.length === 0) includes = undefined;
      }

      // Parse filters
      const filters = parseFilters(query, entry.filterableFields);
      ctxFilters = filters.map((f) => ({
        field: f.field,
        op: f.op,
        value: String(f.value ?? ""),
      }));
      if (orderBy) ctxSort = { field: orderBy, dir: orderDir };

      // Build query options
      const queryOptions: any = {
        pageSize,
        direction,
        ...(withTotal ? { withTotal: true } : {}),
      };

      if (cursor) {
        try {
          const cursorObj =
            typeof cursor === "string" ? JSON.parse(cursor) : cursor;
          queryOptions.cursor = await deserializeCursor(entry, cursorObj);
        } catch {
          // Invalid cursor, ignore
        }
      }

      if (orderBy) {
        if (entry.orderableFields && !entry.orderableFields.includes(orderBy)) {
          return sendError(c, `Field not orderable: ${orderBy}`, 400);
        }
        queryOptions.orderBy = [{ field: orderBy, direction: orderDir }];
      }

      if (filters.length > 0) {
        queryOptions.where = [];
        for (const f of filters) {
          const parsedRes = parseFieldValue(entry.schema, f.field, f.value, f.op);
          if (!parsedRes.success) {
            return sendError(
              c,
              `Invalid filter value for '${f.field}': ${parsedRes.error}`,
              400,
            );
          }
          queryOptions.where.push([f.field, f.op, parsedRes.data]);
        }
      }

      if (select) {
        queryOptions.select = select as any;
      }

      if (includes) {
        queryOptions.include = includes as any;
      }

      // Capture non-fatal missing-index error if native Filter.or().count() falls back
      let countIndexError: unknown;
      if (withTotal && onIndexError) {
        queryOptions.onCountIndexError = (err: unknown) => {
          countIndexError = err;
        };
      }

      // Execute query
      const result = await entry.repo.query.paginate(queryOptions);

      if (countIndexError !== undefined && onIndexError) {
        await notifyIndexError(
          c,
          countIndexError,
          {
            repoName: params.repoName || entry.name,
            ref: entry.repo.ref,
            path: entry.path,
            isGroup: !!entry.isGroup,
            filters: ctxFilters,
          },
          verbose,
          onIndexError,
          true,
        );
      }

      const filteredItems = await applyRowFilter(
        entry,
        userOf(c),
        params,
        result.data,
      );

      const responseData: ListResponseData = {
        items: filteredItems,
        hasNextPage: result.hasNextPage,
        hasPrevPage: result.hasPrevPage,
        nextCursor: serializeCursor(result.nextCursor),
        prevCursor: serializeCursor(result.prevCursor),
        ...(result.totalCount !== undefined
          ? {
              totalCount: result.totalCount,
              totalCountIsExact: result.totalCountIsExact,
            }
          : {}),
      };

      return sendSuccess(c, responseData, {
        pageSize,
        hasMore: result.hasNextPage,
        ...(result.totalCount !== undefined
          ? {
              totalCount: result.totalCount,
              totalCountIsExact: result.totalCountIsExact,
            }
          : {}),
      });
    } catch (err) {
      return await sendQueryError(
        c,
        err,
        {
          repoName: params.repoName || entry.name,
          ref: entry.repo.ref,
          path: entry.path,
          isGroup: !!entry.isGroup,
          filters: ctxFilters,
          sort: ctxSort,
        },
        "Failed to fetch documents",
        verbose,
        onIndexError,
      );
    }
  }

  // ── QUERY: POST /:repoName/query ────────────────────────────────────────
  // Advanced query endpoint supporting OR conditions, array filters, etc.
  async function handleQuery(ctx: any): Promise<any> {
    const c = ctx.c;

    const params = c.req.param();
    const entry = getRepoEntry(params.repoName, c);
    if (!entry) return sendError(c, `Repository not found`, 404);

    const user = userOf(c);
    const ruleCheck = await assertRule(c, entry, "list", {
      user,
      query: ctx.input || {},
      params,
    });
    if (!ruleCheck.allowed) return ruleCheck.errorResponse;

    // Captured for error handling (so the catch can build an index URL)
    let ctxFilters: { field: string; op: any; value: string }[] = [];
    let ctxSort: { field: string; dir: "asc" | "desc" } | undefined;

    try {
      const body: QueryRequestBody = ctx.input || {};
      const pageSizeRes = parseCrudPageSize(body.pageSize, entry.pageSize);
      if (!pageSizeRes.success) {
        return sendError(c, pageSizeRes.error, 400);
      }
      const pageSize = pageSizeRes.value;
      const direction = body.direction === "prev" ? "prev" : "next";

      // Capture context for index URL fallback
      if (body.where) {
        ctxFilters = body.where.map((w) => ({
          field: String(w[0]),
          op: w[1] as any,
          value: String(w[2] ?? ""),
        }));
      }
      if (body.orderBy && body.orderBy[0]) {
        ctxSort = {
          field: body.orderBy[0].field,
          dir: body.orderBy[0].direction === "desc" ? "desc" : "asc",
        };
      }

      const withTotal =
        body.withTotal === true || String(body.withTotal) === "true";

      // Build query options
      const queryOptions: any = {
        pageSize,
        direction,
        ...(withTotal ? { withTotal: true } : {}),
      };

      // Cursor
      if (body.cursor) {
        try {
          const cursorObj =
            typeof body.cursor === "string"
              ? JSON.parse(body.cursor)
              : body.cursor;
          queryOptions.cursor = await deserializeCursor(entry, cursorObj);
        } catch {
          // Invalid cursor, ignore
        }
      }

      // Includes (relation population)
      if (entry.allowedIncludes && body.includes && body.includes.length > 0) {
        const validIncludes = body.includes.filter((inc) => {
          if (typeof inc === "string") {
            return entry.allowedIncludes!.includes(inc);
          }
          if (
            typeof inc === "object" &&
            inc !== null &&
            "relation" in inc &&
            typeof inc.relation === "string"
          ) {
            return entry.allowedIncludes!.includes(inc.relation);
          }
          return false;
        });
        if (validIncludes.length > 0) {
          queryOptions.include = validIncludes as any;
        }
      }

      // Where conditions (AND)
      if (body.where && body.where.length > 0) {
        // Validate filterable fields if configured
        if (entry.filterableFields) {
          const allowed = new Set(entry.filterableFields);
          const invalid = body.where.filter((w) => !allowed.has(w[0]));
          if (invalid.length > 0) {
            sendError(
              c,
              `Fields not filterable: ${invalid.map((w) => w[0]).join(", ")}`,
              400,
            );
            return;
          }
        }
        const parsedWhere: [string, any, any][] = [];
        for (const w of body.where) {
          const normalizedOp = normalizeWhereOp(w[1]);
          const parsedRes = parseFieldValue(entry.schema, w[0], w[2], normalizedOp);
          if (!parsedRes.success) {
            sendError(
              c,
              `Invalid filter value for '${w[0]}': ${parsedRes.error}`,
              400,
            );
            return;
          }
          parsedWhere.push([w[0], normalizedOp, parsedRes.data]);
        }
        queryOptions.where = parsedWhere;
      }

      // OR where conditions (simple)
      if (body.orWhere && body.orWhere.length > 0) {
        if (entry.filterableFields) {
          const allowed = new Set(entry.filterableFields);
          const invalid = body.orWhere.filter((w) => !allowed.has(w[0]));
          if (invalid.length > 0) {
            sendError(
              c,
              `Fields not filterable: ${invalid.map((w) => w[0]).join(", ")}`,
              400,
            );
            return;
          }
        }
        const parsedOrWhere: [string, any, any][] = [];
        for (const w of body.orWhere) {
          const normalizedOp = normalizeWhereOp(w[1]);
          const parsedRes = parseFieldValue(entry.schema, w[0], w[2], normalizedOp);
          if (!parsedRes.success) {
            sendError(
              c,
              `Invalid filter value for '${w[0]}': ${parsedRes.error}`,
              400,
            );
            return;
          }
          parsedOrWhere.push([w[0], normalizedOp, parsedRes.data]);
        }
        queryOptions.orWhere = parsedOrWhere;
      }

      // OR where groups (advanced)
      if (body.orWhereGroups && body.orWhereGroups.length > 0) {
        if (entry.filterableFields) {
          const allowed = new Set(entry.filterableFields);
          for (const group of body.orWhereGroups) {
            const invalid = group.filter((w) => !allowed.has(w[0]));
            if (invalid.length > 0) {
              sendError(
                c,
                `Fields not filterable: ${invalid.map((w) => w[0]).join(", ")}`,
                400,
              );
              return;
            }
          }
        }
        const parsedOrWhereGroups: [string, any, any][][] = [];
        for (const group of body.orWhereGroups) {
          const parsedGroup: [string, any, any][] = [];
          for (const w of group) {
            const normalizedOp = normalizeWhereOp(w[1]);
            const parsedRes = parseFieldValue(entry.schema, w[0], w[2], normalizedOp);
            if (!parsedRes.success) {
              sendError(
                c,
                `Invalid filter value for '${w[0]}': ${parsedRes.error}`,
                400,
              );
              return;
            }
            parsedGroup.push([w[0], normalizedOp, parsedRes.data]);
          }
          parsedOrWhereGroups.push(parsedGroup);
        }
        queryOptions.orWhereGroups = parsedOrWhereGroups;
      }

      // Order by
      if (body.orderBy && body.orderBy.length > 0) {
        if (entry.orderableFields) {
          const allowed = new Set(entry.orderableFields);
          const invalid = body.orderBy.filter((o) => !allowed.has(o.field));
          if (invalid.length > 0) {
            sendError(
              c,
              `Fields not orderable: ${invalid.map((o) => o.field).join(", ")}`,
              400,
            );
            return;
          }
        }
        queryOptions.orderBy = body.orderBy;
      }

      // Select
      if (body.select && body.select.length > 0) {
        queryOptions.select = body.select;
      }

      // Capture non-fatal missing-index error if native Filter.or().count() falls back
      let countIndexError: unknown;
      if (withTotal && onIndexError) {
        queryOptions.onCountIndexError = (err: unknown) => {
          countIndexError = err;
        };
      }

      // Execute query
      const result = await entry.repo.query.paginate(queryOptions);

      if (countIndexError !== undefined && onIndexError) {
        await notifyIndexError(
          c,
          countIndexError,
          {
            repoName: params.repoName || entry.name,
            ref: entry.repo.ref,
            path: entry.path,
            isGroup: !!entry.isGroup,
            filters: ctxFilters,
          },
          verbose,
          onIndexError,
          true,
        );
      }

      const filteredItems = await applyRowFilter(
        entry,
        userOf(c),
        params,
        result.data,
      );

      const responseData: ListResponseData = {
        items: filteredItems,
        hasNextPage: result.hasNextPage,
        hasPrevPage: result.hasPrevPage,
        nextCursor: serializeCursor(result.nextCursor),
        prevCursor: serializeCursor(result.prevCursor),
        ...(result.totalCount !== undefined
          ? {
              totalCount: result.totalCount,
              totalCountIsExact: result.totalCountIsExact,
            }
          : {}),
      };

      return sendSuccess(c, responseData, {
        pageSize,
        hasMore: result.hasNextPage,
        ...(result.totalCount !== undefined
          ? {
              totalCount: result.totalCount,
              totalCountIsExact: result.totalCountIsExact,
            }
          : {}),
      });
    } catch (err) {
      return await sendQueryError(
        c,
        err,
        {
          repoName: params.repoName || entry.name,
          ref: entry.repo.ref,
          path: entry.path,
          isGroup: !!entry.isGroup,
          filters: ctxFilters,
          sort: ctxSort,
        },
        "Failed to query documents",
        verbose,
        onIndexError,
      );
    }
  }

  // ── GET: GET /:repoName/:id ─────────────────────────────────────────────
  async function handleGet(ctx: any): Promise<any> {
    const c = ctx.c;

    const params = c.req.param();
    const entry = getRepoEntry(params.repoName, c);
    if (!entry) return sendError(c, `Repository not found`, 404);

    const id = params.id;
    if (!id) {
      return sendError(c, "Document ID required", 400);
    }

    try {
      const doc = await fetchDocById(entry, id);

      if (!doc) {
        return sendError(c, "Document not found", 404);
      }

      const user = userOf(c);
      const getRuleCheck = await assertRule(c, entry, "get", {
        user,
        doc: doc as any,
        params,
      });
      if (!getRuleCheck.allowed) return getRuleCheck.errorResponse;

      // Apply row-level filter (404 if rejected, to avoid existence leakage)
      if (entry.rules?.filter) {
        try {
          const ok = await entry.rules.filter({
            user,
            doc: doc as any,
            params,
          });
          if (!ok) {
            return sendError(c, "Document not found", 404);
          }
        } catch {
          return sendError(c, "Document not found", 404);
        }
      }

      return sendSuccess(c, doc);
    } catch (err) {
      return await sendQueryError(
        c,
        err,
        {
          repoName: params.repoName || entry.name,
          ref: entry.repo.ref,
          path: entry.path,
          isGroup: !!entry.isGroup,
          filters: [{ field: entry.documentKey, op: "==", value: id }],
        },
        "Failed to fetch document",
        verbose,
        onIndexError,
      );
    }
  }

  // ── CREATE: POST /:repoName ─────────────────────────────────────────────
  async function handleCreate(ctx: any): Promise<any> {
    const c = ctx.c;

    const params = c.req.param();
    const entry = getRepoEntry(params.repoName, c);
    if (!entry) return sendError(c, `Repository not found`, 404);

    try {
      const body = ctx.input || {};

      const user = userOf(c);
      const createRuleCheck = await assertRule(c, entry, "create", {
        user,
        body,
        params,
      });
      if (!createRuleCheck.allowed) return createRuleCheck.errorResponse;

      // Validate against schema
      const validation = validateData(
        entry.schema,
        body,
        entry.createFields,
        false,
        entry.systemKeys,
      );
      if (!validation.success) {
        return sendError(c, (validation as any).error, 400);
      }

      // Custom validation
      if (entry.validate) {
        const customError = await entry.validate(validation.data, "create");
        if (customError) {
          return sendError(c, customError, 400);
        }
      }

      // Pre-write mutations hook (mutates validation.data by reference)
      if (entry.hooks?.beforeCreate) {
        await entry.hooks.beforeCreate({
          user,
          body: validation.data as any,
          params,
          c,
        });
      }

      // Create document
      let created: any;
      let explicitPathArgs: string[] | undefined;
      if (entry.isGroup && entry.parentKeys && entry.parentKeys.length > 0) {
        const data: Record<string, any> = { ...validation.data };
        const missingKeys = entry.parentKeys.filter(
          (k) =>
            data[k] === undefined ||
            data[k] === null ||
            (typeof data[k] === "string" && data[k].trim() === ""),
        );
        if (missingKeys.length > 0) {
          return sendError(
            c,
            `Missing parent key(s) for subcollection create: ${missingKeys.join(", ")}`,
            400,
          );
        }
        if (typeof entry.repo.create === "function") {
          created = await entry.repo.create(data as any);
        } else {
          const parentIds = entry.parentKeys.map((k) => String(data[k]));
          const docId = data[entry.documentKey] || generateFirestoreId();
          explicitPathArgs = [...parentIds, docId];
          created = await entry.repo.set(...parentIds, docId, data);
        }
      } else {
        created = await entry.repo.create(validation.data as any);
      }

      let finalDoc = created;
      if (entry.hooks?.afterCreate) {
        const rawCreatedId =
          created?.[entry.documentKey] ??
          explicitPathArgs?.[explicitPathArgs.length - 1] ??
          "";
        const createdId = String(rawCreatedId);
        const pathArgs =
          explicitPathArgs ??
          extractPathArgs(created, entry) ??
          extractPathArgs(
            {
              ...validation.data,
              ...(createdId ? { [entry.documentKey]: createdId } : {}),
            },
            entry,
          ) ??
          (createdId ? [createdId] : []);

        try {
          const extraChanges = await entry.hooks.afterCreate({
            user,
            doc: created,
            id: createdId,
            pathArgs,
            params,
            c,
          });
          const definedChanges = pickDefinedChanges(extraChanges);
          if (definedChanges && pathArgs.length > 0) {
            finalDoc = await entry.repo.update(
              ...pathArgs,
              definedChanges as any,
            );
          }
        } catch (hookErr) {
          await reportHookError(
            entry,
            ctx.logger,
            {
              hook: "afterCreate",
              repoName: entry.name,
              path: entry.path,
              id: createdId,
              pathArgs,
              user,
              c,
            },
            hookErr,
          );
        }
      }

      return sendSuccess(c, finalDoc, undefined, 201);
    } catch (err) {
      const message =
        verbose && err instanceof Error
          ? err.message
          : "Failed to create document";
      return sendError(c, message, 500);
    }
  }

  // ── UPDATE: PUT/PATCH /:repoName/:id ────────────────────────────────────
  async function handleUpdate(ctx: any, partial: boolean): Promise<any> {
    const c = ctx.c;
    const params = c.req.param();
    const entry = getRepoEntry(params.repoName, c);
    if (!entry) return sendError(c, `Repository not found`, 404);

    const id = params.id;
    if (!id) {
      return sendError(c, "Document ID required", 400);
    }

    try {
      const body = ctx.input || {};

      // Fetch existing doc so the rule can authorize against current state
      const existingDoc = await fetchDocById(entry, id);
      if (!existingDoc) {
        return sendError(c, "Document not found", 404);
      }

      // Validate against schema
      const validation = validateData(
        entry.schema,
        body,
        entry.mutableFields,
        partial,
        entry.systemKeys,
      );
      if (!validation.success) {
        return sendError(c, (validation as any).error, 400);
      }

      // Custom validation (unfold dot-notation so nested Partial<T> checks run)
      if (entry.validate) {
        const customError = await entry.validate(
          unfoldDotNotation(validation.data),
          "update",
        );
        if (customError) {
          return sendError(c, customError, 400);
        }
      }

      // Compute diff between existing doc and sanitized changes
      const diff = computeDeepDiff(existingDoc as any, validation.data);

      const user = userOf(c);
      const updateRuleCheck = await assertRule(c, entry, "update", {
        user,
        doc: existingDoc as any,
        body: validation.data,
        diff,
        params,
      });
      if (!updateRuleCheck.allowed) return updateRuleCheck.errorResponse;

      // Pre-write mutations hook (mutates validation.data by reference)
      if (entry.hooks?.beforeUpdate) {
        const preHookDiff = entry.rules?.update
          ? computeDeepDiff(existingDoc as any, validation.data)
          : diff;
        await entry.hooks.beforeUpdate({
          user,
          doc: existingDoc as any,
          body: validation.data as any,
          diff: preHookDiff,
          params,
          c,
        });
      }

      // Recompute diff AFTER rules.update & hooks.beforeUpdate so preWrite mutations are included
      const finalBody = { ...validation.data };
      const finalDiff = entry.hooks?.afterUpdate
        ? computeDeepDiff(existingDoc as any, finalBody)
        : diff;

      // Update document — derive path args for subcollections
      const pathArgs = extractPathArgs(existingDoc, entry) ?? [id];
      const updated = await entry.repo.update(
        ...pathArgs,
        validation.data as any,
      );

      let finalDoc = updated;
      if (entry.hooks?.afterUpdate) {
        try {
          const extraChanges = await entry.hooks.afterUpdate({
            user,
            before: existingDoc as any,
            after: updated as any,
            body: finalBody as any,
            diff: finalDiff,
            id,
            pathArgs,
            params,
            c,
          });
          const definedChanges = pickDefinedChanges(extraChanges);
          if (definedChanges) {
            finalDoc = await entry.repo.update(
              ...pathArgs,
              definedChanges as any,
            );
          }
        } catch (hookErr) {
          await reportHookError(
            entry,
            ctx.logger,
            {
              hook: "afterUpdate",
              repoName: entry.name,
              path: entry.path,
              id,
              pathArgs,
              user,
              c,
            },
            hookErr,
          );
        }
      }

      return sendSuccess(c, finalDoc);
    } catch (err) {
      const message =
        verbose && err instanceof Error
          ? err.message
          : "Failed to update document";
      return sendError(c, message, 500);
    }
  }

  // ── DELETE: DELETE /:repoName/:id ───────────────────────────────────────
  async function handleDelete(ctx: any): Promise<any> {
    const c = ctx.c;

    const params = c.req.param();
    const entry = getRepoEntry(params.repoName, c);
    if (!entry) return sendError(c, `Repository not found`, 404);

    if (!entry.allowDelete) {
      return sendError(c, "Delete not allowed for this repository", 403);
    }

    const id = params.id;
    if (!id) {
      return sendError(c, "Document ID required", 400);
    }

    try {
      // Fetch first to authorize against current state and get path args
      const doc = await fetchDocById(entry, id);
      if (!doc) {
        return sendError(c, "Document not found", 404);
      }

      const user = userOf(c);
      const deleteRuleCheck = await assertRule(c, entry, "delete", {
        user,
        doc: doc as any,
        params,
      });
      if (!deleteRuleCheck.allowed) return deleteRuleCheck.errorResponse;

      const pathArgs = extractPathArgs(doc, entry) ?? [id];
      await entry.repo.delete(...pathArgs);

      if (entry.hooks?.afterDelete) {
        try {
          await entry.hooks.afterDelete({
            user,
            doc: doc as any,
            id,
            pathArgs,
            params,
            c,
          });
        } catch (hookErr) {
          await reportHookError(
            entry,
            ctx.logger,
            {
              hook: "afterDelete",
              repoName: entry.name,
              path: entry.path,
              id,
              pathArgs,
              user,
              c,
            },
            hookErr,
          );
        }
      }

      return sendSuccess(c, { deleted: true });
    } catch (err) {
      const message =
        verbose && err instanceof Error
          ? err.message
          : "Failed to delete document";
      return sendError(c, message, 500);
    }
  }

  // ── OPTIONS: for CORS preflight ─────────────────────────────────────────
  function handleOptions(ctx: any): any {
    const c = ctx.c;
    return c.text("", 204, {
      "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, Authorization, X-History-Reason, X-History-Comment",
      "Access-Control-Max-Age": "86400",
    });
  }

  // ── BATCH: POST /:repoName/batch ─────────────────────────────────────────
  async function handleBatch(ctx: any) {
    const c = ctx.c;
    const params = c.req.param();
    const entry = getRepoEntry(params.repoName, c);
    if (!entry) return sendError(c, `Repository not found`, 404);

    try {
      const body = ctx.input || {};
      if (!Array.isArray(body.operations)) {
        return sendError(c, "operations array is required", 400);
      }

      const user = userOf(c);

      const batch = entry.repo.batch.create();
      const results = [];
      const hasHooks = !!entry.hooks;
      const createdItems: Array<{ id: string; pathArgs: string[]; doc: any }> =
        [];
      const updatedItems: Array<{
        id: string;
        pathArgs: string[];
        before: any;
        after: any;
        body: any;
        diff: DeepDiffReturn<any>;
      }> = [];
      const deletedItems: Array<{ id: string; pathArgs: string[]; doc: any }> =
        [];

      for (const op of body.operations) {
        if (!op.type || !["create", "update", "delete"].includes(op.type)) {
          return sendError(c, "Invalid operation type", 400);
        }

        if (op.type === "create") {
          const createRuleCheck = await assertRule(c, entry, "create", {
            user,
            body: op.data,
            params,
          });
          if (!createRuleCheck.allowed) return createRuleCheck.errorResponse;

          const validation = validateData(
            entry.schema,
            op.data,
            entry.createFields,
            false,
            entry.systemKeys,
          );
          if (!validation.success)
            return sendError(c, (validation as any).error, 400);

          if (entry.hooks?.beforeCreate) {
            await entry.hooks.beforeCreate({
              user,
              body: validation.data as any,
              params,
              c,
            });
          }

          let docId =
            op.data[entry.documentKey] ||
            (validation.data[entry.documentKey] as string | undefined) ||
            generateFirestoreId();
          const data = { ...validation.data };
          if (entry.createdKey && data[entry.createdKey] === undefined) {
            data[entry.createdKey] = new Date();
          }

          let pathArgs: string[];
          if (entry.isGroup && entry.parentKeys) {
            const parentIds = entry.parentKeys.map(
              (k: string) => String(data[k]),
            );
            pathArgs = [...parentIds, docId];
            batch.set(...parentIds, docId, data);
          } else {
            pathArgs = [docId];
            batch.set(docId, data);
          }
          results.push({ op: "create", id: docId });

          if (hasHooks) {
            const createdDoc: Record<string, unknown> = {
              ...data,
              [entry.documentKey]: docId,
            };
            if (
              entry.pathKey &&
              typeof (entry.repo as any).documentRef === "function"
            ) {
              try {
                const ref = (entry.repo as any).documentRef(...pathArgs);
                if (ref?.path) createdDoc[entry.pathKey] = ref.path;
              } catch {
                // Ignore in minimal mocks
              }
            }
            createdItems.push({ id: docId, pathArgs, doc: createdDoc });
          }
        } else if (op.type === "update") {
          if (!op.id) return sendError(c, "id required for update", 400);

          const existingDoc = await fetchDocById(entry, op.id);
          if (!existingDoc)
            return sendError(c, `Document ${op.id} not found`, 404);

          const validation = validateData(
            entry.schema,
            op.data,
            entry.mutableFields,
            true,
            entry.systemKeys,
          );
          if (!validation.success)
            return sendError(c, (validation as any).error, 400);

          if (entry.validate) {
            const customError = await entry.validate(
              unfoldDotNotation(validation.data),
              "update",
            );
            if (customError) {
              return sendError(c, customError, 400);
            }
          }

          const diff = computeDeepDiff(existingDoc as any, validation.data);

          const updateRuleCheck = await assertRule(c, entry, "update", {
            user,
            doc: existingDoc as any,
            body: validation.data,
            diff,
            params,
          });
          if (!updateRuleCheck.allowed) return updateRuleCheck.errorResponse;

          if (entry.hooks?.beforeUpdate) {
            const preHookDiff = entry.rules?.update
              ? computeDeepDiff(existingDoc as any, validation.data)
              : diff;
            await entry.hooks.beforeUpdate({
              user,
              doc: existingDoc as any,
              body: validation.data as any,
              diff: preHookDiff,
              params,
              c,
            });
          }

          // Recompute diff AFTER rules.update & hooks.beforeUpdate so preWrite mutations are included
          const finalBody = { ...validation.data };
          const finalDiff = hasHooks
            ? computeDeepDiff(existingDoc as any, finalBody)
            : diff;

          const pathArgs = extractPathArgs(existingDoc, entry) ?? [
            op.id,
          ];
          batch.update(...pathArgs, validation.data);
          results.push({ op: "update", id: op.id });

          if (hasHooks) {
            updatedItems.push({
              id: op.id,
              pathArgs,
              before: existingDoc,
              after: finalDiff.after,
              body: finalBody,
              diff: finalDiff,
            });
          }
        } else if (op.type === "delete") {
          if (!entry.allowDelete)
            return sendError(c, "Delete not allowed", 403);
          if (!op.id) return sendError(c, "id required for delete", 400);

          const doc = await fetchDocById(entry, op.id);
          if (!doc) return sendError(c, `Document ${op.id} not found`, 404);
          const deleteRuleCheck = await assertRule(c, entry, "delete", {
            user,
            doc: doc as any,
            params,
          });
          if (!deleteRuleCheck.allowed) return deleteRuleCheck.errorResponse;

          const pathArgs = extractPathArgs(doc, entry) ?? [op.id];
          batch.delete(...pathArgs);
          results.push({ op: "delete", id: op.id });

          if (hasHooks) {
            deletedItems.push({ id: op.id, pathArgs, doc });
          }
        }
      }

      await batch.commit();

      const hasAnyOp =
        createdItems.length > 0 ||
        updatedItems.length > 0 ||
        deletedItems.length > 0;

      if (entry.hooks && hasAnyOp) {
        if (entry.hooks.afterBatch) {
          try {
            await entry.hooks.afterBatch({
              user,
              created: createdItems,
              updated: updatedItems,
              deleted: deletedItems,
              params,
              c,
            });
          } catch (hookErr) {
            await reportHookError(
              entry,
              ctx.logger,
              {
                hook: "afterBatch",
                repoName: entry.name,
                path: entry.path,
                user,
                c,
              },
              hookErr,
            );
          }
        } else {
          if (entry.hooks.afterCreate) {
            for (const item of createdItems) {
              try {
                const extraChanges = await entry.hooks.afterCreate({
                  user,
                  doc: item.doc,
                  id: item.id,
                  pathArgs: item.pathArgs,
                  params,
                  c,
                });
                const definedChanges = pickDefinedChanges(extraChanges);
                if (definedChanges && item.pathArgs.length > 0) {
                  await entry.repo.update(
                    ...item.pathArgs,
                    definedChanges as any,
                  );
                }
              } catch (hookErr) {
                await reportHookError(
                  entry,
                  ctx.logger,
                  {
                    hook: "afterCreate",
                    repoName: entry.name,
                    path: entry.path,
                    id: item.id,
                    pathArgs: item.pathArgs,
                    user,
                    c,
                  },
                  hookErr,
                );
              }
            }
          }
          if (entry.hooks.afterUpdate) {
            for (const item of updatedItems) {
              try {
                const extraChanges = await entry.hooks.afterUpdate({
                  user,
                  before: item.before,
                  after: item.after,
                  body: item.body,
                  diff: item.diff,
                  id: item.id,
                  pathArgs: item.pathArgs,
                  params,
                  c,
                });
                const definedChanges = pickDefinedChanges(extraChanges);
                if (definedChanges && item.pathArgs.length > 0) {
                  await entry.repo.update(
                    ...item.pathArgs,
                    definedChanges as any,
                  );
                }
              } catch (hookErr) {
                await reportHookError(
                  entry,
                  ctx.logger,
                  {
                    hook: "afterUpdate",
                    repoName: entry.name,
                    path: entry.path,
                    id: item.id,
                    pathArgs: item.pathArgs,
                    user,
                    c,
                  },
                  hookErr,
                );
              }
            }
          }
          if (entry.hooks.afterDelete) {
            for (const item of deletedItems) {
              try {
                await entry.hooks.afterDelete({
                  user,
                  doc: item.doc,
                  id: item.id,
                  pathArgs: item.pathArgs,
                  params,
                  c,
                });
              } catch (hookErr) {
                await reportHookError(
                  entry,
                  ctx.logger,
                  {
                    hook: "afterDelete",
                    repoName: entry.name,
                    path: entry.path,
                    id: item.id,
                    pathArgs: item.pathArgs,
                    user,
                    c,
                  },
                  hookErr,
                );
              }
            }
          }
        }
      }

      return sendSuccess(c, { results });
    } catch (err) {
      const message =
        verbose && err instanceof Error
          ? err.message
          : "Batch operation failed";
      return sendError(c, message, 500);
    }
  }

  return {
    handleList,
    handleQuery,
    handleGet,
    handleCreate,
    handleUpdate,
    handleDelete,
    handleBatch,
    handleOptions,
  };
}
