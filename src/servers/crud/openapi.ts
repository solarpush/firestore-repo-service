/**
 * OpenAPI 3.1 specification generator for the CRUD server.
 *
 * Introspects each `CrudRepoEntry` and uses Zod 4's native `z.toJSONSchema()`
 * to produce a fully typed OpenAPI document ready for Scalar UI or codegen.
 *
 * @module servers/crud/openapi
 */

import { z } from "zod";
import { getOpenApiMetadata } from "@asteasolutions/zod-to-openapi";
import { resolveShadowConfig } from "../../history/inject";
import {
  DEFAULT_HISTORY_COMMENT_HEADER,
  DEFAULT_HISTORY_REASON_HEADER,
} from "../../shared/actor-context";
import {
  isFieldPathAllowed,
  isSystemFieldPath,
  pickSchemaFields,
} from "./handlers";
import type {
  CrudRepoEntry,
  CrudRepoRegistry,
  OpenAPIHistoryHeadersConfig,
  OpenAPISpecOptions,
} from "./types";

export type { OpenAPISpecOptions };

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Minimal subset of an OpenAPI 3.1 document we produce. */
export interface OpenAPIDocument {
  openapi: "3.1.0";
  info: OpenAPIInfo;
  servers?: { url: string; description?: string }[];
  paths: Record<string, Record<string, OpenAPIOperation>>;
  components: {
    schemas: Record<string, Record<string, unknown>>;
    securitySchemes?: Record<string, Record<string, unknown>>;
  };
  security?: Record<string, string[]>[];
  tags?: { name: string; description?: string }[];
}

export interface OpenAPIInfo {
  title: string;
  version: string;
  description?: string;
}

interface OpenAPIOperation {
  operationId: string;
  summary: string;
  tags: string[];
  parameters?: Record<string, unknown>[];
  requestBody?: Record<string, unknown>;
  responses: Record<string, Record<string, unknown>>;
  security?: Record<string, string[]>[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Convert a Zod schema to a JSON Schema object suitable for OpenAPI 3.1.
 *
 * Uses `unrepresentable: "any"` so that types Zod can't natively serialize
 * (e.g. `z.date()`, `z.bigint()`, custom classes — common with Firestore
 * Timestamps stored as `Date`) don't throw and collapse the whole schema to
 * a bare `{ type: "object" }`. We additionally override a few well-known
 * cases to a sensible OpenAPI representation.
 */
function zodToJsonSchema(schema: z.ZodType): Record<string, unknown> {
  try {
    return z.toJSONSchema(schema, {
      target: "openapi-3.1",
      unrepresentable: "any",
      override: (ctx) => {
        const metadata = getOpenApiMetadata(ctx.zodSchema as unknown as z.ZodTypeAny);
        if (metadata) {
          Object.assign(ctx.jsonSchema, metadata);
          if (ctx.jsonSchema.anyOf || ctx.jsonSchema.oneOf) {
            delete (ctx.jsonSchema as any).type;
          }
        }

        const def: any = (ctx.zodSchema as any)?._zod?.def;
        if (!def) return;
        if (def.type === "date" && !(ctx.jsonSchema as any).type && !ctx.jsonSchema.anyOf) {
          (ctx.jsonSchema as any).type = "string";
          (ctx.jsonSchema as any).format = "date-time";
        } else if (def.type === "bigint" && !(ctx.jsonSchema as any).type && !ctx.jsonSchema.anyOf) {
          (ctx.jsonSchema as any).type = "string";
          (ctx.jsonSchema as any).format = "int64";
        }
      },
    }) as Record<string, unknown>;
  } catch (err) {
    if (typeof console !== "undefined" && console.warn) {
      console.warn(
        "[generateOpenAPISpec] Failed to convert Zod schema to JSON Schema; falling back to {type:object}.",
        err,
      );
    }
    return { type: "object" };
  }
}

/** Wraps a JSON Schema in a `#/components/schemas/<name>` $ref. */
function schemaRef(name: string): Record<string, unknown> {
  return { $ref: `#/components/schemas/${name}` };
}

/** Standard error response schema. */
function errorResponse(description: string): Record<string, unknown> {
  return {
    description,
    content: {
      "application/json": {
        schema: schemaRef("ErrorResponse"),
      },
    },
  };
}

/** Standard success response wrapping data. */
function successResponse(
  description: string,
  dataSchema: Record<string, unknown>,
): Record<string, unknown> {
  return {
    description,
    content: {
      "application/json": {
        schema: {
          type: "object",
          properties: {
            success: { type: "boolean", enum: [true] },
            data: dataSchema,
          },
          required: ["success", "data"],
        },
      },
    },
  };
}

/** Build list response with pagination metadata. */
function listResponse(
  itemSchema: Record<string, unknown>,
): Record<string, unknown> {
  return {
    description: "Paginated list of documents",
    content: {
      "application/json": {
        schema: {
          type: "object",
          properties: {
            success: { type: "boolean", enum: [true] },
            data: {
              type: "object",
              properties: {
                items: { type: "array", items: itemSchema },
                nextCursor: {
                  oneOf: [{ type: "object" }, { type: "null" }],
                },
                prevCursor: {
                  oneOf: [{ type: "object" }, { type: "null" }],
                },
                hasNextPage: { type: "boolean" },
                hasPrevPage: { type: "boolean" },
                totalCount: {
                  type: "integer",
                  description:
                    "Total count of matching documents (when requested with withTotal=true)",
                },
                totalCountIsExact: {
                  type: "boolean",
                  description:
                    "Whether totalCount is exact (true) or estimated via parallel branch-sum fallback (false)",
                },
              },
              required: ["items", "hasNextPage", "hasPrevPage"],
            },
            meta: {
              type: "object",
              properties: {
                pageSize: { type: "integer" },
                hasMore: { type: "boolean" },
                totalCount: { type: "integer" },
                totalCountIsExact: { type: "boolean" },
                cursor: {
                  oneOf: [{ type: "string" }, { type: "null" }],
                },
              },
            },
          },
          required: ["success", "data"],
        },
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Introspection & Zod-to-OpenAPI Type Resolution
// ---------------------------------------------------------------------------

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
  let cur = unwrapZodType(entrySchema);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    const shape: Record<string, any> | undefined = (cur as any)?.shape;
    if (!shape || !shape[part]) {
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

/** Recursively make Zod objects deep-partial for PATCH updates while preserving nullable/metadata */
function makeDeepPartial(s: z.ZodType): z.ZodType {
  const def = (s as any)?._zod?.def ?? (s as any)?._def;
  const typeName = def?.typeName ?? def?.type;

  const copyMetadata = (target: z.ZodType): z.ZodType => {
    const metadata = getOpenApiMetadata(s as unknown as z.ZodTypeAny);
    if (metadata && typeof (target as any).openapi === "function") {
      return (target as any).openapi(metadata);
    }
    return target;
  };

  if (typeName === "ZodObject" || typeName === "object") {
    const shape = (s as z.ZodObject<any>).shape;
    const newShape: Record<string, z.ZodType> = {};
    for (const [k, v] of Object.entries(shape)) {
      newShape[k] = makeDeepPartial(v as z.ZodType);
    }
    return copyMetadata(z.object(newShape).partial());
  }

  if (typeName === "ZodOptional" || typeName === "optional") {
    const inner = def.innerType as z.ZodType | undefined;
    if (!inner) return s;
    const nextInner = makeDeepPartial(inner);
    return nextInner === inner ? s : copyMetadata(nextInner.optional());
  }

  if (typeName === "ZodNullable" || typeName === "nullable") {
    const inner = def.innerType as z.ZodType | undefined;
    if (!inner) return s;
    const nextInner = makeDeepPartial(inner);
    return nextInner === inner ? s : copyMetadata(nextInner.nullable());
  }

  if (typeName === "ZodDefault" || typeName === "default") {
    const inner = def.innerType as z.ZodType | undefined;
    if (!inner) return s;
    return copyMetadata(makeDeepPartial(inner).optional());
  }

  if (typeName === "ZodUnion" || typeName === "union") {
    const options = def.options as z.ZodType[] | undefined;
    if (!options || options.length < 2) return s;
    const nextOptions = options.map((opt) => makeDeepPartial(opt));
    const changed = nextOptions.some((opt, i) => opt !== options[i]);
    return changed ? copyMetadata(z.union(nextOptions as any)) : s;
  }

  return s;
}

/** Recursively extract leaf fields and parent object fields from a Zod object schema */
function extractLeafFields(
  zodSchema: any,
  prefix = "",
  depth = 0,
): { path: string; zodSchema: any }[] {
  if (depth > 5) return [];
  const unwrapped = unwrapZodType(zodSchema);
  const shape = unwrapped?.shape;
  if (!shape) return [];

  const results: { path: string; zodSchema: any }[] = [];
  for (const [key, rawSub] of Object.entries(shape)) {
    const fieldPath = prefix ? `${prefix}.${key}` : key;
    const subUnwrapped = unwrapZodType(rawSub);
    if (subUnwrapped?.shape && typeof subUnwrapped.shape === "object") {
      results.push({ path: fieldPath, zodSchema: rawSub });
      results.push(...extractLeafFields(subUnwrapped, fieldPath, depth + 1));
    } else {
      results.push({ path: fieldPath, zodSchema: rawSub });
    }
  }
  return results;
}

/** Get all filterable leaf fields for a CrudRepoEntry */
function getFilterableLeafFields(
  entry: CrudRepoEntry,
): { path: string; zodSchema: any }[] {
  if (entry.filterableFields && entry.filterableFields.length > 0) {
    return entry.filterableFields.map((path) => ({
      path,
      zodSchema: resolveFieldPathSchema(entry.schema, path),
    }));
  }
  return extractLeafFields(entry.schema);
}

/** Convert a Zod field schema to an inline OpenAPI JSON Schema for its value */
function zodTypeToJsonValueSchema(zodType: any): Record<string, unknown> {
  if (!zodType) return { type: "string" };
  const jsonSchema = zodToJsonSchema(zodType);
  delete jsonSchema["$schema"];
  delete jsonSchema["title"];
  return jsonSchema;
}

// ---------------------------------------------------------------------------
// Pagination / filter query parameters (shared across list endpoints)
// ---------------------------------------------------------------------------

function paginationParams(entry: CrudRepoEntry): Record<string, unknown>[] {
  const leafFields = getFilterableLeafFields(entry);
  const orderableFields =
    entry.orderableFields ?? leafFields.map((f) => f.path);

  return [
    {
      name: "pageSize",
      in: "query",
      schema: {
        type: "integer",
        default: entry.pageSize,
        minimum: 1,
        maximum: 1000,
      },
      description: "Number of items per page",
    },
    {
      name: "cursor",
      in: "query",
      schema: { type: "string" },
      description: "Base64 pagination cursor",
    },
    {
      name: "orderBy",
      in: "query",
      schema: {
        type: "string",
        ...(orderableFields.length > 0 ? { enum: orderableFields } : {}),
      },
      description: "Field name to order by",
    },
    {
      name: "orderDir",
      in: "query",
      schema: { type: "string", enum: ["asc", "desc"] },
      description: "Order direction",
    },
    {
      name: "select",
      in: "query",
      schema: { type: "string" },
      description: `Comma-separated list of fields to return${
        leafFields.length > 0
          ? ` (${leafFields.map((f) => f.path).join(", ")})`
          : ""
      }`,
    },
    {
      name: "withTotal",
      in: "query",
      schema: { type: "boolean" },
      description:
        "Include total document count (totalCount and totalCountIsExact) in response",
    },
  ];
}

function filterParams(entry: CrudRepoEntry): Record<string, unknown>[] {
  const leafFields = getFilterableLeafFields(entry);
  const ops = [
    "eq",
    "ne",
    "lt",
    "lte",
    "gt",
    "gte",
    "in",
    "nin",
    "contains",
    "containsAny",
  ];

  const opDescriptions: Record<string, string> = {
    eq: "equals. Use 'null' or '__null__' to match null values",
    ne: "not equals. Use 'null' or '__null__' to match non-null values",
    lt: "less than",
    lte: "less than or equal",
    gt: "greater than",
    gte: "greater than or equal",
    in: "in list (comma-separated values). Supports 'null' and '__null__' (e.g. val1,val2,__null__)",
    nin: "not in list (comma-separated values). Supports 'null' and '__null__'",
    contains: "array-contains",
    containsAny: "array-contains-any (comma-separated values). Supports 'null' and '__null__'",
  };

  const params: Record<string, unknown>[] = [];
  for (const { path: field, zodSchema } of leafFields) {
    const valSchema = zodTypeToJsonValueSchema(zodSchema);
    const unwrapped = unwrapZodType(zodSchema);

    const isArrayType =
      (unwrapped as any)?._zod?.def?.type === "array" ||
      (unwrapped as any)?._def?.typeName === "ZodArray" ||
      (unwrapped as any)?._def?.type === "array";

    const elemSchema = isArrayType
      ? zodTypeToJsonValueSchema(
          (unwrapped as any)?._zod?.def?.element ??
            (unwrapped as any)?._def?.type ??
            (unwrapped as any)?._def?.element,
        )
      : valSchema;

    // Direct equality filter: ?field=value
    params.push({
      name: field,
      in: "query",
      schema: valSchema,
      description: `Filter by ${field} (equality). Use 'null' or '__null__' for null values`,
    });
    // Operator filters: ?field__op=value
    for (const op of ops) {
      const descDetail = opDescriptions[op] ? ` (${opDescriptions[op]})` : "";
      const isListOp = op === "in" || op === "nin" || op === "containsAny";
      const isElemOp = op === "contains";
      params.push({
        name: `${field}__${op}`,
        in: "query",
        schema: isListOp
          ? { type: "string", description: "Comma-separated list of values" }
          : isElemOp
            ? elemSchema
            : valSchema,
        description: `Filter ${field} with operator ${op}${descDetail}`,
      });
    }
  }
  return params;
}

// ---------------------------------------------------------------------------
// Query body schema (POST /query)
// ---------------------------------------------------------------------------

function queryBodySchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      where: {
        type: "array",
        items: {
          type: "array",
          items: {},
          minItems: 3,
          maxItems: 3,
        },
        description: "AND conditions: [field, operator, value][]",
      },
      orWhere: {
        type: "array",
        items: {
          type: "array",
          items: {},
          minItems: 3,
          maxItems: 3,
        },
        description: "Simple OR conditions (each independently OR'd)",
      },
      orWhereGroups: {
        type: "array",
        items: {
          type: "array",
          items: {
            type: "array",
            items: {},
            minItems: 3,
            maxItems: 3,
          },
        },
        description: "Advanced OR groups (AND within, OR across groups)",
      },
      orderBy: {
        type: "array",
        items: {
          type: "object",
          properties: {
            field: { type: "string" },
            direction: { type: "string", enum: ["asc", "desc"] },
          },
          required: ["field"],
        },
      },
      select: {
        type: "array",
        items: { type: "string" },
        description: "Fields to select (projection)",
      },
      pageSize: {
        type: "integer",
        minimum: 1,
        maximum: 1000,
        description: "Number of items per page",
      },
      cursor: {
        oneOf: [{ type: "string" }, { type: "object" }],
        description: "Pagination cursor",
      },
      direction: {
        type: "string",
        enum: ["next", "prev"],
        description: "Pagination direction",
      },
      includes: {
        type: "array",
        items: {
          oneOf: [
            { type: "string" },
            {
              type: "object",
              properties: {
                relation: { type: "string" },
                select: { type: "array", items: { type: "string" } },
              },
              required: ["relation"],
            },
          ],
        },
        description: "Relations to include (populate)",
      },
      withTotal: {
        type: "boolean",
        description:
          "Include total document count (totalCount and totalCountIsExact) in response",
      },
    },
  };
}

/** Build a strongly-typed OpenAPI QueryRequestBody schema tailored to a CrudRepoEntry */
function buildTypedQueryBodySchema(entry: CrudRepoEntry): Record<string, unknown> {
  const leafFields = getFilterableLeafFields(entry);
  const orderableFieldNames =
    entry.orderableFields ?? leafFields.map((f) => f.path);
  const leafFieldNames = leafFields.map((f) => f.path);

  if (leafFields.length === 0) {
    return queryBodySchema();
  }

  const whereTuples: Record<string, unknown>[] = [];

  for (const { path, zodSchema } of leafFields) {
    const valSchema = zodTypeToJsonValueSchema(zodSchema);
    const unwrapped = unwrapZodType(zodSchema);

    const isArrayType =
      (unwrapped as any)?._zod?.def?.type === "array" ||
      (unwrapped as any)?._def?.typeName === "ZodArray" ||
      (unwrapped as any)?._def?.type === "array";

    const elemSchema = isArrayType
      ? zodTypeToJsonValueSchema(
          (unwrapped as any)?._zod?.def?.element ??
            (unwrapped as any)?._def?.type ??
            (unwrapped as any)?._def?.element,
        )
      : valSchema;

    // Standard comparison operators (==, !=, <, <=, >, >=)
    whereTuples.push({
      type: "array",
      description: `Condition on '${path}'`,
      prefixItems: [
        { type: "string", enum: [path] },
        {
          type: "string",
          enum: ["==", "!=", "<", "<=", ">", ">=", "eq", "ne", "lt", "lte", "gt", "gte"],
        },
        valSchema,
      ],
      minItems: 3,
      maxItems: 3,
    });

    // List operators (in, not-in)
    whereTuples.push({
      type: "array",
      description: `List condition on '${path}' (in, not-in)`,
      prefixItems: [
        { type: "string", enum: [path] },
        { type: "string", enum: ["in", "not-in", "nin"] },
        { type: "array", items: valSchema },
      ],
      minItems: 3,
      maxItems: 3,
    });

    // Array contains operators
    whereTuples.push({
      type: "array",
      description: `Array contains condition on '${path}'`,
      prefixItems: [
        { type: "string", enum: [path] },
        { type: "string", enum: ["array-contains", "contains"] },
        elemSchema,
      ],
      minItems: 3,
      maxItems: 3,
    });

    whereTuples.push({
      type: "array",
      description: `Array contains-any condition on '${path}'`,
      prefixItems: [
        { type: "string", enum: [path] },
        { type: "string", enum: ["array-contains-any", "containsAny"] },
        { type: "array", items: elemSchema },
      ],
      minItems: 3,
      maxItems: 3,
    });
  }

  const whereItemSchema = {
    oneOf: whereTuples,
  };

  return {
    type: "object",
    properties: {
      where: {
        type: "array",
        items: whereItemSchema,
        description: "AND conditions: [field, operator, value][]",
      },
      orWhere: {
        type: "array",
        items: whereItemSchema,
        description: "Simple OR conditions (each independently OR'd)",
      },
      orWhereGroups: {
        type: "array",
        items: {
          type: "array",
          items: whereItemSchema,
        },
        description: "Advanced OR groups (AND within, OR across groups)",
      },
      orderBy: {
        type: "array",
        items: {
          type: "object",
          properties: {
            field: { type: "string", enum: orderableFieldNames },
            direction: { type: "string", enum: ["asc", "desc"] },
          },
          required: ["field"],
        },
      },
      select: {
        type: "array",
        items: { type: "string", enum: leafFieldNames },
        description: "Fields to select (projection)",
      },
      pageSize: {
        type: "integer",
        minimum: 1,
        maximum: 1000,
        description: "Number of items per page",
      },
      cursor: {
        oneOf: [{ type: "string" }, { type: "object" }],
        description: "Pagination cursor",
      },
      direction: {
        type: "string",
        enum: ["next", "prev"],
        description: "Pagination direction",
      },
      includes: {
        type: "array",
        items:
          entry.allowedIncludes && entry.allowedIncludes.length > 0
            ? {
                oneOf: [
                  { type: "string", enum: entry.allowedIncludes },
                  {
                    type: "object",
                    properties: {
                      relation: { type: "string", enum: entry.allowedIncludes },
                      select: { type: "array", items: { type: "string" } },
                    },
                    required: ["relation"],
                  },
                ],
              }
            : {
                oneOf: [
                  { type: "string" },
                  {
                    type: "object",
                    properties: {
                      relation: { type: "string" },
                      select: { type: "array", items: { type: "string" } },
                    },
                    required: ["relation"],
                  },
                ],
              },
        description: "Relations to include (populate)",
      },
      withTotal: {
        type: "boolean",
        description:
          "Include total document count (totalCount and totalCountIsExact) in response",
      },
    },
  };
}

// ---------------------------------------------------------------------------
// History audit header parameters (auto-detected per repo)
// ---------------------------------------------------------------------------

function resolveEntryHistoryFlags(
  entry: CrudRepoEntry,
): { reason: boolean; comment: boolean } | null {
  if (entry.historyHeaders) {
    return entry.historyHeaders;
  }
  const historyConfig = (entry.repo as any)?._historyConfig;
  if (!historyConfig?.enabled || historyConfig.autoInjectMeta === false) {
    return null;
  }
  const shadow = resolveShadowConfig(historyConfig);
  if (!shadow) return null;
  return {
    reason: shadow.fields.reason !== false,
    comment: shadow.fields.comment !== false,
  };
}

function buildHistoryHeaderParams(
  entry: CrudRepoEntry,
  historyHeadersOpt: false | OpenAPIHistoryHeadersConfig | undefined,
): Record<string, unknown>[] {
  if (historyHeadersOpt === false) return [];
  const flags = resolveEntryHistoryFlags(entry);
  if (!flags) return [];

  const reasonHeader =
    historyHeadersOpt?.reasonHeader === undefined
      ? DEFAULT_HISTORY_REASON_HEADER
      : historyHeadersOpt.reasonHeader;
  const commentHeader =
    historyHeadersOpt?.commentHeader === undefined
      ? DEFAULT_HISTORY_COMMENT_HEADER
      : historyHeadersOpt.commentHeader;

  const params: Record<string, unknown>[] = [];
  const seenLower = new Set<string>();

  if (flags.reason && typeof reasonHeader === "string" && reasonHeader.trim()) {
    const name = reasonHeader.trim();
    seenLower.add(name.toLowerCase());
    params.push({
      name,
      in: "header",
      required: false,
      schema: { type: "string" },
      description: "Optional reason recorded in the document's change history",
    });
  }

  if (flags.comment && typeof commentHeader === "string" && commentHeader.trim()) {
    const name = commentHeader.trim();
    if (!seenLower.has(name.toLowerCase())) {
      seenLower.add(name.toLowerCase());
      params.push({
        name,
        in: "header",
        required: false,
        schema: { type: "string" },
        description: "Optional comment recorded in the document's change history",
      });
    }
  }

  if (historyHeadersOpt?.extraHeaders?.length) {
    for (const extra of historyHeadersOpt.extraHeaders) {
      const spec = typeof extra === "string" ? { name: extra } : extra;
      const name = spec?.name?.trim();
      if (!name || seenLower.has(name.toLowerCase())) continue;
      seenLower.add(name.toLowerCase());
      params.push({
        name,
        in: "header",
        required: spec.required ?? false,
        schema: spec.schema ?? { type: "string" },
        ...(spec.description ? { description: spec.description } : {}),
      });
    }
  }

  return params;
}

// ---------------------------------------------------------------------------
// Path generation per repo entry
// ---------------------------------------------------------------------------

function buildPathsForEntry(
  entry: CrudRepoEntry,
  base: string,
  modelSchemaName: string,
  createSchemaName: string | null,
  updateSchemaName: string | null,
  patchSchemaName: string | null = null,
  querySchemaName: string = "QueryRequestBody",
  historyHeaderParams: Record<string, unknown>[] = [],
): Record<string, Record<string, OpenAPIOperation>> {
  const paths: Record<string, Record<string, OpenAPIOperation>> = {};
  const tag = entry.name;
  const collectionPath = `${base}/${entry.name}`;
  const documentPath = `${collectionPath}/{${entry.documentKey}}`;

  const idParam = {
    name: entry.documentKey,
    in: "path",
    required: true,
    schema: { type: "string" },
    description: `Unique document identifier`,
  };

  // ── POST /:repo → create ────────────────────────────────────────
  paths[collectionPath] = {
    post: {
      operationId: `create${capitalize(entry.name)}`,
      summary: `Create a ${singularize(entry.name)}`,
      tags: [tag],
      ...(historyHeaderParams.length > 0
        ? { parameters: [...historyHeaderParams] }
        : {}),
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef(createSchemaName ?? modelSchemaName),
          },
        },
      },
      responses: {
        "201": successResponse("Document created", schemaRef(modelSchemaName)),
        "400": errorResponse("Validation error"),
        "403": errorResponse("Forbidden"),
        "500": errorResponse("Internal server error"),
      },
    },
  };

  // ── POST /:repo/query → advanced query ────────────────────────────
  paths[`${collectionPath}/query`] = {
    post: {
      operationId: `query${capitalize(entry.name)}`,
      summary: `Query ${entry.name} with advanced filters`,
      tags: [tag],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef(querySchemaName),
          },
        },
      },
      responses: {
        "200": listResponse(schemaRef(modelSchemaName)),
        "400": errorResponse("Invalid query"),
        "403": errorResponse("Forbidden"),
        "424": errorResponse("Missing composite index (includes indexUrl in response)"),
        "500": errorResponse("Internal server error"),
      },
    },
  };

  // ── POST /:repo/batch → batch operations ─────────────────────────
  paths[`${collectionPath}/batch`] = {
    post: {
      operationId: `batch${capitalize(entry.name)}`,
      summary: `Execute batch operations on ${entry.name}`,
      tags: [tag],
      ...(historyHeaderParams.length > 0
        ? { parameters: [...historyHeaderParams] }
        : {}),
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef(`${modelSchemaName}BatchRequest`),
          },
        },
      },
      responses: {
        "200": successResponse("Batch operations completed", {
          type: "object",
          properties: {
            results: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  op: { type: "string" },
                  id: { type: "string" },
                },
              },
            },
          },
        }),
        "400": errorResponse("Validation error"),
        "403": errorResponse("Forbidden"),
        "404": errorResponse("Document not found"),
        "500": errorResponse("Internal server error"),
      },
    },
  };

  // ── Single-document paths ────────────────────────────────────────
  const docOps: Record<string, OpenAPIOperation> = {};

  // GET /:repo/:id
  docOps.get = {
    operationId: `get${capitalize(singularize(entry.name))}`,
    summary: `Get a single ${singularize(entry.name)}`,
    tags: [tag],
    parameters: [idParam],
    responses: {
      "200": successResponse("Document found", schemaRef(modelSchemaName)),
      "400": errorResponse("Document ID required"),
      "403": errorResponse("Forbidden"),
      "404": errorResponse("Document not found"),
      "424": errorResponse("Missing composite index (includes indexUrl in response)"),
      "500": errorResponse("Internal server error"),
    },
  };

  // PUT /:repo/:id (full update)
  docOps.put = {
    operationId: `update${capitalize(singularize(entry.name))}`,
    summary: `Update a ${singularize(entry.name)} (full replace)`,
    tags: [tag],
    parameters: [idParam, ...historyHeaderParams],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: schemaRef(updateSchemaName ?? modelSchemaName),
        },
      },
    },
    responses: {
      "200": successResponse("Document updated", schemaRef(modelSchemaName)),
      "400": errorResponse("Validation error"),
      "403": errorResponse("Forbidden"),
      "404": errorResponse("Document not found"),
      "500": errorResponse("Internal server error"),
    },
  };

  // PATCH /:repo/:id (partial update)
  docOps.patch = {
    operationId: `patch${capitalize(singularize(entry.name))}`,
    summary: `Partially update a ${singularize(entry.name)}`,
    tags: [tag],
    parameters: [idParam, ...historyHeaderParams],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: schemaRef(patchSchemaName ?? updateSchemaName ?? modelSchemaName),
        },
      },
    },
    responses: {
      "200": successResponse("Document patched", schemaRef(modelSchemaName)),
      "400": errorResponse("Validation error"),
      "403": errorResponse("Forbidden"),
      "404": errorResponse("Document not found"),
      "500": errorResponse("Internal server error"),
    },
  };

  // DELETE /:repo/:id (only if allowDelete)
  if (entry.allowDelete) {
    docOps.delete = {
      operationId: `delete${capitalize(singularize(entry.name))}`,
      summary: `Delete a ${singularize(entry.name)}`,
      tags: [tag],
      parameters: [idParam],
      responses: {
        "200": successResponse("Document deleted", {
          type: "object",
          properties: { id: { type: "string" } },
        }),
        "400": errorResponse("Document ID required"),
        "403": errorResponse("Forbidden"),
        "404": errorResponse("Document not found"),
        "500": errorResponse("Internal server error"),
      },
    };
  }

  paths[documentPath] = docOps;

  return paths;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Generate a full OpenAPI 3.1 specification from a `CrudRepoRegistry`.
 *
 * Uses Zod 4's native `z.toJSONSchema()` to convert each repo's schema
 * into a JSON Schema component, then assembles paths for the standard
 * CRUD endpoints.
 *
 * @example
 * ```ts
 * import { generateOpenAPISpec } from "@lpdjs/firestore-repo-service/servers/crud";
 *
 * const spec = generateOpenAPISpec(registry, "/api", {
 *   title: "My API",
 *   version: "1.0.0",
 *   servers: [{ url: "https://my-api.example.com" }],
 *   auth: "bearer",
 * });
 *
 * // Write to file
 * fs.writeFileSync("openapi.json", JSON.stringify(spec, null, 2));
 * ```
 */
export function generateOpenAPISpec(
  registry: CrudRepoRegistry,
  basePath: string,
  options: OpenAPISpecOptions = {},
): OpenAPIDocument {
  const {
    title = "CRUD API",
    version = "1.0.0",
    description,
    servers,
    auth = false,
  } = options;

  const base = basePath === "/" ? "" : basePath.replace(/\/$/, "");

  // ── Components: schemas ───────────────────────────────────────────
  const schemas: Record<string, Record<string, unknown>> = {};
  const allPaths: Record<string, Record<string, OpenAPIOperation>> = {};
  const tags: { name: string; description?: string }[] = [];

  // Shared schemas
  schemas["ErrorResponse"] = {
    type: "object",
    properties: {
      success: { type: "boolean", enum: [false] },
      error: { type: "string", description: "Human-readable error description" },
      errorType: {
        type: "string",
        enum: ["index"],
        description: "Error category discriminator. Set to 'index' when a Firestore composite index is missing.",
      },
      indexUrl: {
        type: "string",
        format: "uri",
        description: "Direct Firebase Console URL to create the required composite index (when errorType is 'index').",
      },
    },
    required: ["success", "error"],
  };

  schemas["QueryRequestBody"] = queryBodySchema();

  // Per-repo schemas & paths
  for (const [name, entry] of Object.entries(registry)) {
    const modelName = capitalize(singularize(name));
    const createName = `${modelName}Create`;
    const updateName = `${modelName}Update`;
    const patchName = `${modelName}Patch`;
    const queryName = `${modelName}QueryRequestBody`;

    // Full model schema
    schemas[modelName] = zodToJsonSchema(entry.schema);

    // Per-repository typed QueryRequestBody schema
    schemas[queryName] = buildTypedQueryBodySchema(entry);

    // Helper: build a filtered shape (respects systemKeys + field list + dot-notation on partial updates)
    const buildShape = (
      fieldList: string[] | undefined,
      includeDotNotation: boolean,
    ): Record<string, z.ZodType> => {
      const baseObj = pickSchemaFields(entry.schema, fieldList, entry.systemKeys);
      const shape: Record<string, z.ZodType> = { ...baseObj.shape };

      if (includeDotNotation) {
        const leafFields = extractLeafFields(entry.schema);
        for (const { path: fieldPath, zodSchema: fieldSchema } of leafFields) {
          if (!fieldPath.includes(".")) continue;
          if (isSystemFieldPath(fieldPath, entry.systemKeys)) continue;
          if (
            fieldList &&
            fieldList.length > 0 &&
            !isFieldPathAllowed(fieldPath, fieldList)
          ) {
            continue;
          }
          shape[fieldPath] = fieldSchema.optional();
        }
      }
      return shape;
    };

    // Create schema (POST — dot-notation not accepted)
    let createSchemaName: string | null = null;
    const createShape = buildShape(entry.createFields, false);
    if (entry.isGroup && entry.parentKeys && entry.parentKeys.length > 0) {
      const schemaShape = (entry.schema as any)?.shape ?? {};
      for (const pk of entry.parentKeys) {
        if (!createShape[pk] && schemaShape[pk]) {
          createShape[pk] = schemaShape[pk];
        }
      }
    }
    if (Object.keys(createShape).length > 0) {
      const createJsonSchema = zodToJsonSchema(z.object(createShape));
      if (entry.isGroup && entry.parentKeys && entry.parentKeys.length > 0) {
        const reqSet = new Set<string>(
          Array.isArray(createJsonSchema.required)
            ? createJsonSchema.required
            : [],
        );
        for (const pk of entry.parentKeys) {
          if ((createJsonSchema.properties as Record<string, unknown> | undefined)?.[pk]) {
            reqSet.add(pk);
          }
        }
        if (reqSet.size > 0) {
          createJsonSchema.required = Array.from(reqSet);
        }
      }
      schemas[createName] = createJsonSchema;
      createSchemaName = createName;
    }

    // Update (PUT — full replace, no dot-notation) & Patch (PATCH / batch update — deep partial + dot-notation)
    let updateSchemaName: string | null = null;
    let patchSchemaName: string | null = null;
    const updateShape = buildShape(entry.mutableFields, false);
    const patchShape = buildShape(entry.mutableFields, true);
    if (Object.keys(updateShape).length > 0) {
      const updateZodObj = z.object(updateShape);
      schemas[updateName] = zodToJsonSchema(updateZodObj);
      updateSchemaName = updateName;
      const patchZodObj = z.object(patchShape);
      schemas[patchName] = zodToJsonSchema(makeDeepPartial(patchZodObj));
      patchSchemaName = patchName;
    } else {
      schemas[patchName] = zodToJsonSchema(makeDeepPartial(entry.schema));
      patchSchemaName = patchName;
    }

    // Batch schema
    const createOpName = `${modelName}BatchCreateOperation`;
    const updateOpName = `${modelName}BatchUpdateOperation`;
    const deleteOpName = `${modelName}BatchDeleteOperation`;

    schemas[createOpName] = {
      type: "object",
      title: `${modelName} Create Operation`,
      properties: {
        type: { type: "string", enum: ["create"], const: "create" },
        data: schemaRef(createSchemaName ?? modelName),
      },
      required: ["type", "data"],
    };

    schemas[updateOpName] = {
      type: "object",
      title: `${modelName} Update Operation`,
      properties: {
        type: { type: "string", enum: ["update"], const: "update" },
        id: { type: "string" },
        data: schemaRef(patchSchemaName ?? updateSchemaName ?? modelName),
      },
      required: ["type", "id", "data"],
    };

    if (entry.allowDelete) {
      schemas[deleteOpName] = {
        type: "object",
        title: `${modelName} Delete Operation`,
        properties: {
          type: { type: "string", enum: ["delete"], const: "delete" },
          id: { type: "string" },
        },
        required: ["type", "id"],
      };
    }

    schemas[`${modelName}BatchRequest`] = {
      type: "object",
      properties: {
        operations: {
          type: "array",
          items: {
            oneOf: [
              schemaRef(createOpName),
              schemaRef(updateOpName),
              ...(entry.allowDelete ? [schemaRef(deleteOpName)] : []),
            ],
            discriminator: {
              propertyName: "type",
            },
          },
        },
      },
      required: ["operations"],
    };

    // Build paths
    const historyHeaderParams = buildHistoryHeaderParams(
      entry,
      options.historyHeaders,
    );
    const entryPaths = buildPathsForEntry(
      entry,
      base,
      modelName,
      createSchemaName,
      updateSchemaName,
      patchSchemaName,
      queryName,
      historyHeaderParams,
    );
    Object.assign(allPaths, entryPaths);

    // Tag
    tags.push({
      name,
      description: `Operations on ${name} (collection: ${entry.path})`,
    });
  }


  // ── Security ──────────────────────────────────────────────────────
  const securitySchemes: Record<string, Record<string, unknown>> = {};
  let security: Record<string, string[]>[] | undefined;

  if (auth === "basic") {
    securitySchemes["basicAuth"] = {
      type: "http",
      scheme: "basic",
    };
    security = [{ basicAuth: [] }];
  } else if (auth === "bearer") {
    securitySchemes["bearerAuth"] = {
      type: "http",
      scheme: "bearer",
      bearerFormat: "JWT",
    };
    security = [{ bearerAuth: [] }];
  }

  // ── Assemble ──────────────────────────────────────────────────────
  const doc: OpenAPIDocument = {
    openapi: "3.1.0",
    info: {
      title,
      version,
      ...(description ? { description } : {}),
    },
    ...(servers && servers.length > 0 ? { servers } : {}),
    paths: allPaths,
    components: {
      schemas,
      ...(Object.keys(securitySchemes).length > 0 ? { securitySchemes } : {}),
    },
    ...(security ? { security } : {}),
    tags,
  };

  return doc;
}

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Naive singularize: strip trailing 's' for display. */
function singularize(s: string): string {
  if (s.endsWith("ies")) return s.slice(0, -3) + "y";
  if (s.endsWith("ses") || s.endsWith("xes") || s.endsWith("zes"))
    return s.slice(0, -2);
  if (s.endsWith("s") && !s.endsWith("ss")) return s.slice(0, -1);
  return s;
}
