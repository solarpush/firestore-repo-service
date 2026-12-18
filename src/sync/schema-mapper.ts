import { z } from "zod";
import {
  getInnerType,
  getLiteralValues,
  getNativeEnumValues,
  getPipeEndpoints,
  getShape,
  getTypeName,
  getUnionOptions,
  isDateInstanceCustom,
} from "../shared/zod-compat";
import { SYNC_VERSION_COLUMN } from "./constants";
import type { LogicalType, SqlColumn, SqlDialect } from "./types";

const WRAPPER_TYPES = new Set([
  "ZodOptional",
  "ZodNullable",
  "ZodDefault",
  "ZodReadonly",
  "ZodCatch",
  "ZodBranded",
]);

const PIPE_TYPES = new Set(["ZodPipe", "ZodEffects", "ZodPipeline"]);
const UNION_TYPES = new Set(["ZodUnion", "ZodDiscriminatedUnion"]);
const NULLISH_TYPES = new Set(["ZodNull", "ZodUndefined"]);

/**
 * Unwrap optional/nullable/default/readonly/catch wrappers, transparent
 * pipes/transforms, and single-branch nullable unions (e.g.
 * `z.union([z.object({...}), z.null()])`).
 */
export function unwrapSchema(
  schema: z.ZodType,
  maxDepth = 16,
): { inner: z.ZodType; nullable: boolean } {
  let current = schema;
  let nullable = false;
  let depth = 0;

  while (current && depth <= maxDepth) {
    depth++;
    const name = getTypeName(current);

    if (WRAPPER_TYPES.has(name)) {
      if (name === "ZodOptional" || name === "ZodNullable") nullable = true;
      const inner = getInnerType(current);
      if (!inner) break;
      current = inner;
      continue;
    }

    if (PIPE_TYPES.has(name)) {
      const { in: pipeIn, out: pipeOut } = getPipeEndpoints(current);
      const next =
        pipeOut && getTypeName(pipeOut) !== "ZodTransform" ? pipeOut : pipeIn;
      if (!next) break;
      current = next;
      continue;
    }

    if (UNION_TYPES.has(name) && depth < maxDepth) {
      const rawOptions = getUnionOptions(current);
      if (rawOptions.length > 0) {
        const unwrappedOpts = rawOptions.map((opt) =>
          unwrapSchema(opt, maxDepth - depth),
        );
        const nonNullish = unwrappedOpts.filter(
          (u) => !NULLISH_TYPES.has(getTypeName(u.inner)),
        );
        const hasNullish =
          nonNullish.length < unwrappedOpts.length ||
          nonNullish.some((u) => u.nullable);

        if (hasNullish) nullable = true;

        // Single non-nullish branch (e.g. `z.union([z.object({...}), z.null()])`):
        // unwrap to that branch so nested objects continue to flatten cleanly.
        if (nonNullish.length === 1) {
          current = nonNullish[0]!.inner;
          continue;
        }
      }
      break;
    }

    break;
  }

  return { inner: current, nullable };
}

/**
 * Structural check for a Firestore Timestamp plain-object Zod schema
 * (`{ seconds, nanoseconds }` or `{ _seconds, _nanoseconds }`), without any
 * dependency on `@asteasolutions/zod-to-openapi` or `firebase-admin`.
 */
export function isFirestoreTimestampObject(schema: z.ZodType): boolean {
  if (getTypeName(schema) !== "ZodObject") return false;
  const keys = Object.keys(getShape(schema));
  return (
    (keys.includes("seconds") && keys.includes("nanoseconds")) ||
    (keys.includes("_seconds") && keys.includes("_nanoseconds"))
  );
}

/**
 * Structural check for a 2-field Firestore GeoPoint plain-object Zod schema
 * (`{ latitude, longitude }` or `{ _latitude, _longitude }`), matching the
 * leaf GeoPoint serialization in `serializer.ts`.
 */
export function isGeoPointObject(schema: z.ZodType): boolean {
  if (getTypeName(schema) !== "ZodObject") return false;
  const keys = Object.keys(getShape(schema));
  if (keys.length !== 2) return false;
  return (
    (keys.includes("latitude") && keys.includes("longitude")) ||
    (keys.includes("_latitude") && keys.includes("_longitude"))
  );
}

/**
 * Whether a ZodObject represents a structured sub-record with at least one
 * declared property that should be flattened into `parent__child` columns
 * (as opposed to a Timestamp, GeoPoint, or free-form empty `z.object({})` /
 * `.passthrough()` map which maps to a `JSON` column).
 */
export function shouldFlattenZodObject(schema: z.ZodType): boolean {
  return (
    getTypeName(schema) === "ZodObject" &&
    Object.keys(getShape(schema)).length > 0 &&
    !isFirestoreTimestampObject(schema) &&
    !isGeoPointObject(schema)
  );
}

const TIMESTAMP_UNION_COMPAT_TYPES = new Set([
  "ZodDate",
  "ZodCustom",
  "ZodAny",
  "ZodString",
  "ZodNumber",
]);

function isFirestoreTimestampUnion(options: z.ZodType[]): boolean {
  if (
    options.some((opt) => {
      const { inner } = unwrapSchema(opt);
      return isFirestoreTimestampObject(inner);
    })
  ) {
    return true;
  }

  // Also match unions like `z.union([z.instanceof(Timestamp), z.date()])`
  // or `z.union([z.custom<Timestamp>(), z.instanceof(Date)])` that carry a Date
  // branch alongside custom/primitive timestamp representations.
  const hasDateBranch = options.some((opt) => {
    const { inner } = unwrapSchema(opt);
    return getTypeName(inner) === "ZodDate" || isDateInstanceCustom(inner);
  });
  if (
    hasDateBranch &&
    options.every((opt) => {
      const { inner } = unwrapSchema(opt);
      return (
        TIMESTAMP_UNION_COMPAT_TYPES.has(getTypeName(inner)) ||
        isFirestoreTimestampObject(inner)
      );
    })
  ) {
    return true;
  }

  return false;
}

const LOGICAL_MAP: Record<string, LogicalType> = {
  ZodString: "string",
  ZodNumber: "number",
  ZodBigInt: "bigint",
  ZodBoolean: "boolean",
  ZodDate: "timestamp",
};

function resolveEnumLogical(schema: z.ZodType): LogicalType {
  const entries = getNativeEnumValues(schema);
  const keys = Object.keys(entries);
  if (keys.length === 0) return "string";

  // Filter out TypeScript numeric enum reverse-mapping keys (`"0": "Draft"`)
  const runtimeValues = keys
    .filter((k) => {
      const v = entries[k];
      return !(typeof v === "string" && typeof entries[v] === "number");
    })
    .map((k) => entries[k]);

  if (runtimeValues.length === 0) return "string";
  if (runtimeValues.every((v) => typeof v === "string")) return "string";
  if (runtimeValues.every((v) => typeof v === "number")) return "number";
  return "json";
}

function resolveLogical(schema: z.ZodType, depth = 0): LogicalType {
  if (!schema || depth > 8) return "json";
  const { inner } = unwrapSchema(schema);
  const typeName = getTypeName(inner);

  if (LOGICAL_MAP[typeName]) return LOGICAL_MAP[typeName];

  if (typeName === "ZodEnum" || typeName === "ZodNativeEnum") {
    return resolveEnumLogical(inner);
  }

  if (typeName === "ZodLiteral") {
    const defined = getLiteralValues(inner).filter(
      (v) => v !== null && v !== undefined,
    );
    if (defined.length > 0) {
      if (defined.every((v) => typeof v === "number")) return "number";
      if (defined.every((v) => typeof v === "bigint")) return "bigint";
      if (defined.every((v) => typeof v === "boolean")) return "boolean";
    }
    return "string";
  }

  if (typeName === "ZodCustom" && isDateInstanceCustom(inner)) {
    return "timestamp";
  }

  if (typeName === "ZodObject") {
    if (isFirestoreTimestampObject(inner)) return "timestamp";
    return "json";
  }

  if (PIPE_TYPES.has(typeName)) {
    const { in: pipeIn, out: pipeOut } = getPipeEndpoints(inner);
    if (pipeOut && getTypeName(pipeOut) !== "ZodTransform") {
      return resolveLogical(pipeOut, depth + 1);
    }
    if (pipeIn) return resolveLogical(pipeIn, depth + 1);
  }

  if (UNION_TYPES.has(typeName)) {
    const opts = getUnionOptions(inner)
      .map((o) => unwrapSchema(o).inner)
      .filter((o) => !NULLISH_TYPES.has(getTypeName(o)));
    if (opts.length > 0) {
      if (isFirestoreTimestampUnion(opts)) return "timestamp";
      const memberTypes = new Set(
        opts.map((o) => resolveLogical(o, depth + 1)),
      );
      if (memberTypes.size === 1) return [...memberTypes][0]!;
    }
  }

  return "json";
}

export function zodTypeToLogical(schema: z.ZodType): LogicalType {
  return resolveLogical(schema, 0);
}

export interface ZodSchemaToColumnsOptions {
  primaryKey?: string;
  exclude?: string[];
  columnMap?: Record<string, string>;
}

/**
 * Recursively flatten a Zod object schema into flat SQL columns.
 * Nested objects produce `parent__child` column names.
 * Arrays and non-object complex types become JSON columns.
 */
function flattenSchema(
  shape: Record<string, z.ZodType>,
  rootShape: Record<string, z.ZodType>,
  dialect: SqlDialect,
  prefix: string,
  parentNullable: boolean,
  excludeSet: Set<string>,
  columnMap: Record<string, string>,
  primaryKey: string | undefined,
  columns: SqlColumn[],
): void {
  for (const [field, fieldSchema] of Object.entries(shape)) {
    const fullKey = prefix ? `${prefix}__${field}` : field;

    // Exclude check: match full flattened path, or bare field name only at root
    // (or when `field` does not collide with a top-level schema key).
    if (
      excludeSet.has(fullKey) ||
      ((!prefix || !(field in rootShape)) && excludeSet.has(field))
    ) {
      continue;
    }

    const { inner, nullable } = unwrapSchema(fieldSchema);
    const isNullable = parentNullable || nullable;

    // Nested object → recurse to flatten (excluding Timestamp & GeoPoint leaf objects)
    if (shouldFlattenZodObject(inner)) {
      const nestedShape = getShape(inner as z.ZodObject<any>);
      flattenSchema(
        nestedShape,
        rootShape,
        dialect,
        fullKey,
        isNullable,
        excludeSet,
        columnMap,
        primaryKey,
        columns,
      );
      continue;
    }

    const logical = zodTypeToLogical(inner);
    // Bare leaf-name `columnMap[field]` shorthand only applies at root or when
    // `field` is not also a root schema key (prevents `columnMap: { docId: "id" }`
    // from hijacking nested `localPartner__docId` into a duplicate `id` column).
    const bareMapped =
      !prefix || !(field in rootShape) ? columnMap[field] : undefined;
    const candidateColName = columnMap[fullKey] ?? bareMapped ?? fullKey;
    const colName = columns.some((c) => c.name === candidateColName)
      ? fullKey
      : candidateColName;
    if (columns.some((c) => c.name === colName)) continue;

    // Primary key only matches at root (`!prefix`) — or an explicit flattened path
    // (`fullKey === primaryKey` / `columnMap[fullKey] === primaryKey`) — so nested
    // sub-object keys like `localPartner__docId` are never marked `isPrimaryKey: true`.
    const isPK =
      primaryKey !== undefined &&
      (fullKey === primaryKey ||
        columnMap[fullKey] === primaryKey ||
        (!prefix && (field === primaryKey || colName === primaryKey)));

    columns.push({
      name: colName,
      sqlType: dialect.mapType(logical),
      nullable: isPK ? false : isNullable,
      isPrimaryKey: isPK,
    });
  }
}

/**
 * Convert a Zod object schema into an array of {@link SqlColumn} definitions
 * suitable for SQL table creation.
 *
 * Nested ZodObject fields are recursively flattened into separate columns
 * with double-underscore-separated names (e.g. `address.street` → `address__street`).
 * Arrays and heterogeneous unions/records become JSON columns.
 */
export function zodSchemaToColumns(
  schema: z.ZodObject<any>,
  dialect: SqlDialect,
  options: ZodSchemaToColumnsOptions = {},
): SqlColumn[] {
  const { primaryKey, exclude = [], columnMap = {} } = options;
  const excludeSet = new Set(exclude);
  const shape = getShape(schema);
  const columns: SqlColumn[] = [];

  flattenSchema(
    shape,
    shape,
    dialect,
    "",
    false,
    excludeSet,
    columnMap,
    primaryKey,
    columns,
  );

  // Internal version column used by the worker to discard out-of-order
  // PubSub deliveries (added unconditionally — never excluded).
  if (!columns.some((c) => c.name === SYNC_VERSION_COLUMN)) {
    columns.push({
      name: SYNC_VERSION_COLUMN,
      sqlType: dialect.mapType("bigint"),
      nullable: true,
      isPrimaryKey: false,
      description: "Monotonic publish version (Date.now() ms). Internal.",
    });
  }

  return columns;
}
