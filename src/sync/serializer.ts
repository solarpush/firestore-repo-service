import type { z } from "zod";
import { getShape } from "../shared/zod-compat";
import {
  shouldFlattenZodObject,
  unwrapSchema,
  zodTypeToLogical,
} from "./schema-mapper";
import type { RepoSyncConfig } from "./types";

/**
 * Detect plain-object Firestore Timestamps (`{ _seconds, _nanoseconds }` or
 * `{ seconds, nanoseconds }`) that lost their class prototype (e.g. after JSON
 * round-trip or REST writes) and return epoch milliseconds.
 */
export function extractRawTimestampMillis(value: unknown): number | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length < 2 || keys.length > 3) return null;

  if (
    typeof obj["_seconds"] === "number" &&
    typeof obj["_nanoseconds"] === "number" &&
    Number.isFinite(obj["_seconds"]) &&
    Number.isFinite(obj["_nanoseconds"]) &&
    keys.every((k) => k === "_seconds" || k === "_nanoseconds" || k === "type")
  ) {
    return obj["_seconds"] * 1000 + Math.floor(obj["_nanoseconds"] / 1e6);
  }

  if (
    typeof obj["seconds"] === "number" &&
    typeof obj["nanoseconds"] === "number" &&
    Number.isFinite(obj["seconds"]) &&
    Number.isFinite(obj["nanoseconds"]) &&
    keys.every((k) => k === "seconds" || k === "nanoseconds" || k === "type")
  ) {
    return obj["seconds"] * 1000 + Math.floor(obj["nanoseconds"] / 1e6);
  }

  return null;
}

/**
 * Detect Firestore GeoPoint instances or plain `{ latitude, longitude }` /
 * `{ _latitude, _longitude }` 2-key objects.
 */
function extractGeoPoint(
  value: unknown,
): { lat: number; lng: number } | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const obj = value as Record<string, unknown>;
  const isGeoInstance =
    obj.constructor?.name === "GeoPoint" ||
    typeof obj["isEqual"] === "function";

  if (
    typeof obj["latitude"] === "number" &&
    typeof obj["longitude"] === "number" &&
    (isGeoInstance || Object.keys(obj).length === 2)
  ) {
    return { lat: obj["latitude"], lng: obj["longitude"] };
  }

  if (
    typeof obj["_latitude"] === "number" &&
    typeof obj["_longitude"] === "number" &&
    (isGeoInstance || Object.keys(obj).length === 2)
  ) {
    return { lat: obj["_latitude"], lng: obj["_longitude"] };
  }

  return null;
}

function isNonPlainLeafObject(value: object): boolean {
  return (
    Array.isArray(value) ||
    value instanceof Date ||
    Buffer.isBuffer(value) ||
    value instanceof Uint8Array ||
    typeof (value as Record<string, unknown>).toDate === "function" ||
    extractRawTimestampMillis(value) !== null ||
    extractGeoPoint(value) !== null
  );
}

/**
 * Convert a single Firestore value into a SQL-safe primitive or JSON-serializable value.
 *
 * Complex types (arrays, GeoPoints, JSON leaf objects, binary) become JSON strings in flat mode.
 * In non-flat mode (`stringifyArrays: false`), arrays and nested objects stay structured.
 * Primitives pass through unchanged.
 */
export function serializeValue(
  value: unknown,
  options?: { stringifyArrays?: boolean },
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
): unknown {
  if (value === null || value === undefined) return null;

  // Firestore Timestamp (duck-typed: has .toDate())
  if (
    typeof value === "object" &&
    typeof (value as Record<string, unknown>).toDate === "function"
  ) {
    return (value as { toDate(): Date }).toDate().toISOString();
  }

  if (value instanceof Date) return value.toISOString();

  // Plain-object serialized Firestore Timestamp ({ _seconds, _nanoseconds } / { seconds, nanoseconds })
  const rawTsMs = extractRawTimestampMillis(value);
  if (rawTsMs !== null) {
    const d = new Date(rawTsMs);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }

  if (Buffer.isBuffer(value)) return value.toString("base64");

  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString("base64");
  }

  // Firestore GeoPoint (instance or { latitude, longitude } / { _latitude, _longitude })
  const geo = extractGeoPoint(value);
  if (geo !== null) {
    if (options?.stringifyArrays === false) {
      return geo;
    }
    return JSON.stringify(geo);
  }

  // Arrays — normalize nested items structurally first, then stringify once at the boundary
  if (Array.isArray(value)) {
    const mapped = value.map((item) =>
      serializeValue(item, { stringifyArrays: false }, seen, depth + 1),
    );
    return options?.stringifyArrays === false ? mapped : JSON.stringify(mapped);
  }

  // Plain objects reaching serializeValue (either in nested mode or a JSON-typed leaf in flat mode)
  if (typeof value === "object" && value !== null) {
    const normalized = serializeNestedObject(
      value as Record<string, unknown>,
      new Set(),
      {},
      seen,
      depth + 1,
    );
    return options?.stringifyArrays === false
      ? normalized
      : JSON.stringify(normalized);
  }

  // string | number | boolean — pass through
  return value;
}

/**
 * Recursively flatten a nested object into a flat key-value map
 * using double-underscore-separated keys: `{ address: { street: "x" } }` → `{ address__street: "x" }`.
 *
 * When a Zod `shape` is supplied, only fields whose schema unwraps to a true
 * nested `ZodObject` are flattened; `JSON`-mapped object fields (`z.record`,
 * heterogeneous/discriminated `z.union`, `z.any`, `z.unknown`) stay serialized
 * as JSON strings on their own column name so they match `zodSchemaToColumns`.
 *
 * Guards against pathological inputs that would otherwise crash the worker
 * (and trigger an infinite PubSub redelivery loop, see issue #11):
 * - **Cycles** (`obj.self = obj`) → emitted once as a `{ __cycle: true }` marker.
 * - **Excessive depth** → truncated past {@link MAX_FLATTEN_DEPTH}.
 * - **Excessive width** → stops emitting past {@link MAX_FLATTEN_KEYS}
 *   (BigQuery caps tables at 10k columns).
 */
const MAX_FLATTEN_DEPTH = 32;
const MAX_FLATTEN_KEYS = 5000;

function flattenObject(
  obj: Record<string, unknown>,
  prefix: string,
  result: Record<string, unknown>,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
  shape?: Record<string, z.ZodType>,
): void {
  if (depth > MAX_FLATTEN_DEPTH) {
    result[prefix || "_truncated"] = JSON.stringify({ __truncated: true });
    return;
  }
  if (seen.has(obj)) {
    result[prefix || "_cycle"] = JSON.stringify({ __cycle: true });
    return;
  }
  seen.add(obj);

  for (const [key, value] of Object.entries(obj)) {
    if (Object.keys(result).length >= MAX_FLATTEN_KEYS) break;
    const flatKey = prefix ? `${prefix}__${key}` : key;

    const isCandidateObject =
      value !== null &&
      value !== undefined &&
      typeof value === "object" &&
      !isNonPlainLeafObject(value);

    const fieldSchema = shape?.[key];
    const isScalarNonJsonField =
      fieldSchema !== undefined && zodTypeToLogical(fieldSchema) !== "json";

    if (isCandidateObject) {
      if (shape) {
        const inner = fieldSchema ? unwrapSchema(fieldSchema).inner : undefined;
        if (inner && shouldFlattenZodObject(inner)) {
          flattenObject(
            value as Record<string, unknown>,
            flatKey,
            result,
            seen,
            depth + 1,
            getShape(inner),
          );
        } else if (isScalarNonJsonField) {
          // Legacy doc holds a plain object where the schema expects a scalar
          // (e.g. STRING / FLOAT64 / BOOL / TIMESTAMP): keep as object so typed
          // SQL adapters (BigQuery) recognize the mismatch and fall back to NULL
          // instead of storing a stringified JSON blob in a STRING column.
          result[flatKey] = serializeValue(
            value,
            { stringifyArrays: false },
            seen,
            depth + 1,
          );
        } else {
          // Schema declares this field as a JSON leaf (e.g. z.record, z.union, z.any)
          // or it is an undeclared extra object field — keep as a single JSON leaf.
          result[flatKey] = serializeValue(value, undefined, seen, depth + 1);
        }
      } else {
        // No schema provided → legacy structural flattening
        flattenObject(
          value as Record<string, unknown>,
          flatKey,
          result,
          seen,
          depth + 1,
        );
      }
    } else if (isScalarNonJsonField && Array.isArray(value)) {
      // Legacy doc holds an array where the schema expects a scalar column
      result[flatKey] = serializeValue(
        value,
        { stringifyArrays: false },
        seen,
        depth + 1,
      );
    } else {
      result[flatKey] = serializeValue(value, undefined, seen, depth + 1);
    }
  }

  // Allow the same object to appear in sibling branches (only direct
  // ancestors form a cycle), so drop it from the path on the way out.
  seen.delete(obj);
}

/**
 * Recursively serialize a nested object preserving object and array structures,
 * while serializing leaf values (Timestamps, Dates, Buffers, GeoPoints).
 */
function serializeNestedObject(
  obj: Record<string, unknown>,
  exclude: Set<string>,
  columnMap: Record<string, string>,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
): Record<string, unknown> {
  if (depth > MAX_FLATTEN_DEPTH) {
    return { __truncated: true };
  }
  if (seen.has(obj)) {
    return { __cycle: true };
  }
  seen.add(obj);

  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (exclude.has(key)) continue;
    const mappedKey = columnMap[key] ?? key;

    if (
      value !== null &&
      value !== undefined &&
      typeof value === "object" &&
      !isNonPlainLeafObject(value)
    ) {
      result[mappedKey] = serializeNestedObject(
        value as Record<string, unknown>,
        new Set(),
        {},
        seen,
        depth + 1,
      );
    } else {
      result[mappedKey] = serializeValue(
        value,
        { stringifyArrays: false },
        seen,
        depth + 1,
      );
    }
  }

  seen.delete(obj);
  return result;
}

/**
 * Reconstructs nested objects from flat double-underscore keys (`address__city` → `address.city`)
 * and parses JSON-stringified arrays/objects back into native structures.
 */
export function unflattenDocument(
  doc: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (const [key, rawValue] of Object.entries(doc)) {
    let value = rawValue;

    // If array or object was stringified into JSON (e.g. from a flat SQL sync worker event)
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (
        (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
        (trimmed.startsWith("{") && trimmed.endsWith("}"))
      ) {
        try {
          value = JSON.parse(trimmed);
        } catch {
          // Keep as string if not valid JSON
        }
      }
    }

    if (key.startsWith("__") || !key.includes("__")) {
      result[key] = value;
      continue;
    }

    const parts = key.split("__").filter(Boolean);
    let current: any = result;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i]!;
      if (
        !current[part] ||
        typeof current[part] !== "object" ||
        Array.isArray(current[part])
      ) {
        current[part] = {};
      }
      current = current[part];
    }
    current[parts[parts.length - 1]!] = value;
  }

  return result;
}

export type SerializeDocumentOptions = Pick<
  RepoSyncConfig,
  "exclude" | "columnMap" | "flat" | "transformDoc"
> & {
  /**
   * Optional repository Zod schema. When provided in `flat` mode, only fields
   * declared as nested `ZodObject`s are flattened into `parent__child` columns,
   * while `JSON`-mapped fields (`z.record`, `z.discriminatedUnion`, mixed unions,
   * `z.any` / `z.unknown`) remain serialized as JSON on their column name.
   */
  schema?: z.ZodObject<any>;
};

/**
 * Serialize a full Firestore document.
 *
 * When `flat` is `true` (default):
 * Nested objects are flattened into double-underscore-separated column names
 * (e.g. `address.street` → `address__street`). Arrays and JSON-mapped objects
 * become JSON strings.
 *
 * When `flat` is `false`:
 * Nested objects and native arrays are preserved with leaf types normalized
 * (ideal for Meilisearch and document search engines).
 *
 * Applies optional field exclusions, column renames, and custom `transformDoc`.
 */
export function serializeDocument(
  doc: Record<string, unknown>,
  options?: SerializeDocumentOptions,
): Record<string, unknown> {
  const isFlat = options?.flat !== false;
  let result: Record<string, unknown>;

  if (isFlat) {
    const exclude = new Set(options?.exclude);
    const columnMap = options?.columnMap ?? {};

    // Drop excluded top-level keys before flattening so keys starting with
    // "__" (e.g. "__audit") are reliably excluded without splitting issues.
    let sourceDoc = doc;
    if (exclude.size > 0) {
      let dropped = false;
      const filtered: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(doc)) {
        if (exclude.has(k)) {
          dropped = true;
          continue;
        }
        filtered[k] = v;
      }
      if (dropped) sourceDoc = filtered;
    }

    const rootShape = options?.schema ? getShape(options.schema) : undefined;

    // First flatten the document
    const flat: Record<string, unknown> = {};
    flattenObject(sourceDoc, "", flat, new WeakSet(), 0, rootShape);

    // Then apply excludes and column renames
    result = {};
    for (const [flatKey, value] of Object.entries(flat)) {
      if (exclude.has(flatKey)) continue;
      // Also check top-level prefix for excludes (e.g. exclude "address" removes all address__* cols)
      const topLevel = flatKey.split("__")[0]!;
      if (topLevel !== flatKey && exclude.has(topLevel)) continue;
      const leafKey = flatKey.includes("__")
        ? flatKey.split("__").pop()!
        : undefined;
      const bareMapped =
        leafKey !== undefined &&
        !(leafKey in sourceDoc) &&
        !(rootShape && leafKey in rootShape)
          ? columnMap[leafKey]
          : undefined;
      const column = columnMap[flatKey] ?? bareMapped ?? flatKey;
      result[column] = value;
    }
  } else {
    const exclude = new Set(options?.exclude);
    const columnMap = (options?.columnMap ?? {}) as Record<string, string>;
    result = serializeNestedObject(doc, exclude, columnMap);
  }

  if (typeof options?.transformDoc === "function") {
    result = options.transformDoc(result);
  }

  return result;
}
