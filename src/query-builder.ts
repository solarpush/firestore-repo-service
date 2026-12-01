import {
  Filter,
  Query,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
} from "firebase-admin/firestore";
import type { QueryOptions, WhereClause } from "./shared/types";

const MAX_FIRESTORE_DNF_DISJUNCTIONS = 30;
const MAX_FIRESTORE_DNF_FILTER_COMPONENTS = 99; // 100 max minus 1 for subcollection parent path

const DOCUMENT_ID_FIELD = "__name__";
const INEQUALITY_OPERATORS = new Set<string>([
  "<",
  "<=",
  ">",
  ">=",
  "!=",
  "not-in",
]);

interface SortOrder {
  field: string;
  direction: "asc" | "desc";
}

const enum FirestoreTypeOrder {
  UNDEFINED = -1,
  NULL = 0,
  BOOLEAN = 1,
  NUMBER = 2,
  TIMESTAMP = 3,
  STRING = 4,
  BYTES = 5,
  REFERENCE = 6,
  GEO_POINT = 7,
  ARRAY = 8,
  OBJECT = 9,
}

const MIN_SURROGATE = 0xd800;
const MAX_SURROGATE = 0xdfff;

function isSurrogate(code: number): boolean {
  return code >= MIN_SURROGATE && code <= MAX_SURROGATE;
}

/**
 * Compare strings in Firestore's UTF-8 byte order (surrogate-aware).
 */
function compareUtf8Strings(left: string, right: string): number {
  const len = Math.min(left.length, right.length);
  for (let i = 0; i < len; i++) {
    const lCode = left.charCodeAt(i);
    const rCode = right.charCodeAt(i);
    if (lCode !== rCode) {
      const lSurrogate = isSurrogate(lCode);
      const rSurrogate = isSurrogate(rCode);
      if (lSurrogate === rSurrogate) {
        return lCode < rCode ? -1 : 1;
      }
      return lSurrogate ? 1 : -1;
    }
  }
  return left.length < right.length ? -1 : left.length > right.length ? 1 : 0;
}

function isNumericIdSegment(segment: string): boolean {
  return (
    segment.length > 6 &&
    segment.startsWith("__id") &&
    segment.endsWith("__") &&
    /^-?\d+$/.test(segment.slice(4, -2))
  );
}

function comparePathSegments(lhs: string, rhs: string): number {
  const isLhsNum = isNumericIdSegment(lhs);
  const isRhsNum = isNumericIdSegment(rhs);
  if (isLhsNum && !isRhsNum) return -1;
  if (!isLhsNum && isRhsNum) return 1;
  if (isLhsNum && isRhsNum) {
    const lNum = BigInt(lhs.slice(4, -2));
    const rNum = BigInt(rhs.slice(4, -2));
    return lNum < rNum ? -1 : lNum > rNum ? 1 : 0;
  }
  return compareUtf8Strings(lhs, rhs);
}

/**
 * Compare Firestore document paths segment by segment (matching Path.compareTo).
 */
function compareDocumentPaths(leftPath: string, rightPath: string): number {
  const leftSegments = leftPath.split("/");
  const rightSegments = rightPath.split("/");
  const len = Math.min(leftSegments.length, rightSegments.length);
  for (let i = 0; i < len; i++) {
    const cmp = comparePathSegments(leftSegments[i]!, rightSegments[i]!);
    if (cmp !== 0) return cmp;
  }
  return leftSegments.length < rightSegments.length
    ? -1
    : leftSegments.length > rightSegments.length
      ? 1
      : 0;
}

function compareFieldPaths(leftField: string, rightField: string): number {
  const leftParts = leftField.split(".");
  const rightParts = rightField.split(".");
  const len = Math.min(leftParts.length, rightParts.length);
  for (let i = 0; i < len; i++) {
    const cmp = compareUtf8Strings(leftParts[i]!, rightParts[i]!);
    if (cmp !== 0) return cmp;
  }
  return leftParts.length < rightParts.length
    ? -1
    : leftParts.length > rightParts.length
      ? 1
      : 0;
}

/**
 * Compare numbers using Firestore semantics (NaN < all numbers, -0 === +0).
 */
function compareNumbers(left: number, right: number): number {
  if (left < right) return -1;
  if (left > right) return 1;
  if (left === right) return 0;
  if (Number.isNaN(left)) return Number.isNaN(right) ? 0 : -1;
  return 1;
}

function extractTimestamp(
  val: unknown,
): { seconds: number; nanos: number } | null {
  if (val instanceof Date) {
    const ms = val.getTime();
    if (Number.isNaN(ms)) return { seconds: Number.NaN, nanos: 0 };
    const seconds = Math.floor(ms / 1000);
    const millisRem = ((ms % 1000) + 1000) % 1000;
    return { seconds, nanos: millisRem * 1_000_000 };
  }
  if (typeof val === "object" && val !== null) {
    const v = val as Record<string, unknown>;
    if (
      typeof v.seconds === "number" &&
      typeof v.nanoseconds === "number" &&
      typeof v.toDate === "function"
    ) {
      return { seconds: v.seconds, nanos: v.nanoseconds };
    }
    if (
      typeof v._seconds === "number" &&
      typeof v._nanoseconds === "number" &&
      Object.keys(v).length === 2
    ) {
      return { seconds: v._seconds, nanos: v._nanoseconds };
    }
  }
  return null;
}

function isDocumentReference(val: unknown): val is { path: string } {
  if (typeof val !== "object" || val === null) return false;
  const v = val as Record<string, unknown>;
  return (
    typeof v.path === "string" &&
    typeof v.id === "string" &&
    typeof v.firestore === "object" &&
    v.firestore !== null
  );
}

function isGeoPoint(
  val: unknown,
): val is { latitude: number; longitude: number } {
  if (typeof val !== "object" || val === null) return false;
  const v = val as Record<string, unknown>;
  return (
    typeof v.latitude === "number" &&
    typeof v.longitude === "number" &&
    typeof v.isEqual === "function"
  );
}

function getValueTypeOrder(val: unknown): FirestoreTypeOrder {
  if (val === undefined) return FirestoreTypeOrder.UNDEFINED;
  if (val === null) return FirestoreTypeOrder.NULL;
  const t = typeof val;
  if (t === "boolean") return FirestoreTypeOrder.BOOLEAN;
  if (t === "number" || t === "bigint") return FirestoreTypeOrder.NUMBER;
  if (t === "string") return FirestoreTypeOrder.STRING;
  if (val instanceof Uint8Array) return FirestoreTypeOrder.BYTES;
  if (extractTimestamp(val) !== null) return FirestoreTypeOrder.TIMESTAMP;
  if (isDocumentReference(val)) return FirestoreTypeOrder.REFERENCE;
  if (isGeoPoint(val)) return FirestoreTypeOrder.GEO_POINT;
  if (Array.isArray(val)) return FirestoreTypeOrder.ARRAY;
  return FirestoreTypeOrder.OBJECT;
}

function compareBytes(left: Uint8Array, right: Uint8Array): number {
  const len = Math.min(left.length, right.length);
  for (let i = 0; i < len; i++) {
    const l = left[i]!;
    const r = right[i]!;
    if (l !== r) return l < r ? -1 : 1;
  }
  return left.length < right.length ? -1 : left.length > right.length ? 1 : 0;
}

/**
 * Compare two JavaScript / Firestore values following Firestore's backend sort order.
 */
function compareFirestoreValues(left: unknown, right: unknown): number {
  const leftType = getValueTypeOrder(left);
  const rightType = getValueTypeOrder(right);
  if (leftType !== rightType) {
    return leftType < rightType ? -1 : 1;
  }

  switch (leftType) {
    case FirestoreTypeOrder.UNDEFINED:
    case FirestoreTypeOrder.NULL:
      return 0;
    case FirestoreTypeOrder.BOOLEAN:
      return left === right ? 0 : left ? 1 : -1;
    case FirestoreTypeOrder.NUMBER:
      return compareNumbers(Number(left), Number(right));
    case FirestoreTypeOrder.TIMESTAMP: {
      const lTs = extractTimestamp(left)!;
      const rTs = extractTimestamp(right)!;
      const secCmp = compareNumbers(lTs.seconds, rTs.seconds);
      return secCmp !== 0 ? secCmp : compareNumbers(lTs.nanos, rTs.nanos);
    }
    case FirestoreTypeOrder.STRING:
      return compareUtf8Strings(left as string, right as string);
    case FirestoreTypeOrder.BYTES:
      return compareBytes(left as Uint8Array, right as Uint8Array);
    case FirestoreTypeOrder.REFERENCE:
      return compareDocumentPaths(
        (left as { path: string }).path,
        (right as { path: string }).path,
      );
    case FirestoreTypeOrder.GEO_POINT: {
      const lGeo = left as { latitude: number; longitude: number };
      const rGeo = right as { latitude: number; longitude: number };
      const latCmp = compareNumbers(lGeo.latitude, rGeo.latitude);
      return latCmp !== 0
        ? latCmp
        : compareNumbers(lGeo.longitude, rGeo.longitude);
    }
    case FirestoreTypeOrder.ARRAY: {
      const lArr = left as unknown[];
      const rArr = right as unknown[];
      const len = Math.min(lArr.length, rArr.length);
      for (let i = 0; i < len; i++) {
        const cmp = compareFirestoreValues(lArr[i], rArr[i]);
        if (cmp !== 0) return cmp;
      }
      return lArr.length < rArr.length ? -1 : lArr.length > rArr.length ? 1 : 0;
    }
    case FirestoreTypeOrder.OBJECT: {
      const lObj = left as Record<string, unknown>;
      const rObj = right as Record<string, unknown>;
      const lKeys = Object.keys(lObj).sort(compareUtf8Strings);
      const rKeys = Object.keys(rObj).sort(compareUtf8Strings);
      const len = Math.min(lKeys.length, rKeys.length);
      for (let i = 0; i < len; i++) {
        const lKey = lKeys[i]!;
        const rKey = rKeys[i]!;
        const keyCmp = compareUtf8Strings(lKey, rKey);
        if (keyCmp !== 0) return keyCmp;
        const valCmp = compareFirestoreValues(lObj[lKey], rObj[rKey]);
        if (valCmp !== 0) return valCmp;
      }
      return lKeys.length < rKeys.length
        ? -1
        : lKeys.length > rKeys.length
          ? 1
          : 0;
    }
  }
}

function getDocPath(doc: QueryDocumentSnapshot): string {
  return doc.ref?.path ?? doc.id;
}

function getFieldValue(doc: QueryDocumentSnapshot, field: string): unknown {
  if (typeof doc.get === "function") {
    return doc.get(field);
  }
  const data = doc.data() as Record<string, unknown> | undefined;
  if (!data) return undefined;
  if (!field.includes(".")) {
    return data[field];
  }
  let cur: unknown = data;
  for (const part of field.split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/**
 * Build the effective total ordering matching Firestore's Query.createImplicitOrderBy():
 * explicit orderBy fields -> shared inequality filter fields (lexicographically) -> __name__.
 */
function buildEffectiveOrderBys<T>(
  options: QueryOptions<T>,
  sharedWhereClauses: WhereClause<T>[],
): SortOrder[] {
  const result: SortOrder[] = [];
  const seen = new Set<string>();

  if (options.orderBy) {
    for (const o of options.orderBy) {
      const field = String(o.field);
      const direction: "asc" | "desc" = o.direction === "desc" ? "desc" : "asc";
      if (!seen.has(field)) {
        result.push({ field, direction });
        seen.add(field);
      }
    }
  }

  const lastDirection: "asc" | "desc" =
    result.length > 0 ? result[result.length - 1]!.direction : "asc";

  const inequalityFields: string[] = [];
  for (const [field, operator] of sharedWhereClauses) {
    const fieldName = String(field);
    if (
      INEQUALITY_OPERATORS.has(operator) &&
      fieldName !== DOCUMENT_ID_FIELD &&
      !seen.has(fieldName)
    ) {
      inequalityFields.push(fieldName);
      seen.add(fieldName);
    }
  }
  inequalityFields.sort(compareFieldPaths);
  for (const field of inequalityFields) {
    result.push({ field, direction: lastDirection });
  }

  if (!seen.has(DOCUMENT_ID_FIELD)) {
    result.push({ field: DOCUMENT_ID_FIELD, direction: lastDirection });
  }

  return result;
}

function compareDocs(
  a: QueryDocumentSnapshot,
  b: QueryDocumentSnapshot,
  orderBys: SortOrder[],
): number {
  for (const order of orderBys) {
    const cmp =
      order.field === DOCUMENT_ID_FIELD
        ? compareDocumentPaths(getDocPath(a), getDocPath(b))
        : compareFirestoreValues(
            getFieldValue(a, order.field),
            getFieldValue(b, order.field),
          );
    if (cmp !== 0) {
      return order.direction === "desc" ? -cmp : cmp;
    }
  }
  return 0;
}

/**
 * Chunk array into smaller arrays
 */
function chunkArray<T>(array: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < array.length; i += size) {
    chunks.push(array.slice(i, i + size));
  }
  return chunks;
}

/**
 * Apply basic query options (orderBy, limit, offset, select, cursors)
 */
function applyBasicQueryOptions<T>(q: Query, options: QueryOptions<T>): Query {
  if (options.orderBy) {
    options.orderBy.forEach((o) => {
      q = q.orderBy(String(o.field), o.direction ?? "asc");
    });
  }

  if (options.limit) {
    q = q.limit(options.limit);
  }

  if (options.offset) {
    q = q.offset(options.offset);
  }

  if (options.select && options.select.length > 0) {
    q = q.select(...options.select.map((f) => String(f)));
  }

  // Cursor-based pagination
  if (options.startAt) {
    q = Array.isArray(options.startAt)
      ? q.startAt(...options.startAt)
      : q.startAt(options.startAt);
  }

  if (options.startAfter) {
    q = Array.isArray(options.startAfter)
      ? q.startAfter(...options.startAfter)
      : q.startAfter(options.startAfter);
  }

  if (options.endAt) {
    q = Array.isArray(options.endAt)
      ? q.endAt(...options.endAt)
      : q.endAt(options.endAt);
  }

  if (options.endBefore) {
    q = Array.isArray(options.endBefore)
      ? q.endBefore(...options.endBefore)
      : q.endBefore(options.endBefore);
  }

  return q;
}

/**
 * Prepare query options for individual branch queries when merging multiple branches.
 * Offset cannot be applied per-branch (it would drop offset docs from every branch),
 * so we strip offset per-branch and expand per-branch limit to offset + limit.
 */
function buildBranchQueryOptions<T>(options: QueryOptions<T>): QueryOptions<T> {
  if (!options.offset || options.offset <= 0) {
    return options;
  }
  const { offset, limit, ...rest } = options;
  return {
    ...rest,
    ...(limit && limit > 0 ? { limit: offset + limit } : {}),
  };
}

/**
 * Check if a where clause needs splitting (in or array-contains-any with > 30 values)
 */
function needsSplitting<T>(clause: WhereClause<T>): boolean {
  const [, operator, value] = clause;
  return (
    (operator === "in" || operator === "array-contains-any") &&
    Array.isArray(value) &&
    value.length > 30
  );
}

/**
 * Split a where clause into multiple clauses (for in/array-contains-any)
 */
function splitWhereClause<T>(clause: WhereClause<T>): WhereClause<T>[] {
  const [field, operator, value] = clause;

  if (!needsSplitting(clause)) {
    return [clause];
  }

  // Split array into chunks of 30
  const chunks = chunkArray(value as any[], 30);
  return chunks.map((chunk) => [field, operator, chunk] as WhereClause<T>);
}

/**
 * Apply where clauses to a query, handling splits for in/array-contains-any
 */
function applyWhereClausesToQuery<T>(
  baseQuery: Query,
  whereClauses: WhereClause<T>[],
): Query {
  let q = baseQuery;

  for (const [field, operator, value] of whereClauses) {
    q = q.where(String(field), operator, value);
  }

  return q;
}

/**
 * Execute multiple queries in parallel, deduplicate by document path,
 * re-sort using Firestore's exact ordering (orderBy + implicit inequalities + __name__),
 * and apply post-merge offset/limit.
 */
async function executeAndMergeQueries<T>(
  queries: Query[],
  options: QueryOptions<T>,
  sharedWhereClauses: WhereClause<T>[],
): Promise<QuerySnapshot> {
  const snapshots = await Promise.all(queries.map((q) => q.get()));

  // Merge all documents, removing duplicates by full document path (fallback to doc.id)
  const docsMap = new Map<string, QueryDocumentSnapshot>();
  snapshots.forEach((snapshot) => {
    snapshot.docs.forEach((doc) => {
      const key = getDocPath(doc);
      if (!docsMap.has(key)) {
        docsMap.set(key, doc);
      }
    });
  });

  // Return first snapshot with merged, sorted and sliced docs
  const firstSnapshot = snapshots[0];
  if (!firstSnapshot) {
    throw new Error("No snapshots returned");
  }

  const effectiveOrderBys = buildEffectiveOrderBys(options, sharedWhereClauses);
  const mergedDocs = Array.from(docsMap.values()).sort((a, b) =>
    compareDocs(a, b, effectiveOrderBys),
  );

  const start = options.offset && options.offset > 0 ? options.offset : 0;
  const end =
    options.limit && options.limit > 0 ? start + options.limit : undefined;
  const finalDocs =
    start > 0 || end !== undefined ? mergedDocs.slice(start, end) : mergedDocs;

  // Create a merged snapshot-like object preserving original QueryDocumentSnapshot instances
  return {
    ...firstSnapshot,
    docs: finalDocs,
    size: finalDocs.length,
    empty: finalDocs.length === 0,
    forEach: (
      callback: (result: QueryDocumentSnapshot) => void,
      thisArg?: unknown,
    ) => {
      finalDocs.forEach((doc) => callback.call(thisArg, doc));
    },
  } as QuerySnapshot;
}

/**
 * Build and execute query with automatic splitting for in/array-contains-any
 * Handles both simple AND conditions and complex OR conditions
 */
export async function buildAndExecuteQuery<T>(
  baseQuery: Query,
  options: QueryOptions<T>,
): Promise<QuerySnapshot> {
  const hasOrWhere = options.orWhere && options.orWhere.length > 0;
  const hasOrWhereGroups =
    options.orWhereGroups && options.orWhereGroups.length > 0;

  // Case 1: Pure AND query
  if (!hasOrWhere && !hasOrWhereGroups) {
    if (!options.where || options.where.length === 0) {
      const q = applyBasicQueryOptions(baseQuery, options);
      return q.get();
    }
    const needsSplit = options.where.some(needsSplitting);
    if (!needsSplit) {
      let q = applyWhereClausesToQuery(baseQuery, options.where);
      q = applyBasicQueryOptions(q, options);
      return q.get();
    }
    const splitClauses: WhereClause<T>[][] =
      options.where.map(splitWhereClause);
    const combinations = cartesianProduct(splitClauses);
    if (combinations.length === 1) {
      let q = applyWhereClausesToQuery(baseQuery, combinations[0]!);
      q = applyBasicQueryOptions(q, options);
      return q.get();
    }
    const branchOptions = buildBranchQueryOptions(options);
    const queries = combinations.map((combination) => {
      let q = applyWhereClausesToQuery(baseQuery, combination);
      q = applyBasicQueryOptions(q, branchOptions);
      return q;
    });
    return executeAndMergeQueries(queries, options, options.where);
  }

  // Case 2: OR query — convert orWhere/orWhereGroups into OR groups,
  // then prepend base where conditions to every group.
  const baseClauses: WhereClause<T>[] = options.where ?? [];

  // Normalise: orWhere entries are single-clause groups;
  // orWhereGroups entries are multi-clause groups.
  const rawGroups: WhereClause<T>[][] = [
    ...(options.orWhere?.map((clause) => [clause]) ?? []),
    ...(options.orWhereGroups ?? []),
  ];

  const branchClauseSets: WhereClause<T>[][] = [];

  for (const orGroup of rawGroups) {
    // Merge base AND conditions into each OR group
    const fullGroup: WhereClause<T>[] = [...baseClauses, ...orGroup];
    const needsSplit = fullGroup.some(needsSplitting);

    if (!needsSplit) {
      branchClauseSets.push(fullGroup);
    } else {
      const splitClauses = fullGroup.map(splitWhereClause);
      const combinations = cartesianProduct(splitClauses);
      branchClauseSets.push(...combinations);
    }
  }

  if (branchClauseSets.length === 1) {
    let q = applyWhereClausesToQuery(baseQuery, branchClauseSets[0]!);
    q = applyBasicQueryOptions(q, options);
    return q.get();
  }

  const branchOptions = buildBranchQueryOptions(options);
  const allQueries: Query[] = branchClauseSets.map((clauses) => {
    let q = applyWhereClausesToQuery(baseQuery, clauses);
    q = applyBasicQueryOptions(q, branchOptions);
    return q;
  });

  return executeAndMergeQueries(allQueries, options, baseClauses);
}

/**
 * Generate Cartesian product of arrays
 * Example: [[a,b], [1,2]] => [[a,1], [a,2], [b,1], [b,2]]
 */
function cartesianProduct<T>(arrays: T[][]): T[][] {
  if (arrays.length === 0) return [[]];

  const first = arrays[0];
  if (arrays.length === 1 && first) {
    return first.map((item) => [item]);
  }

  if (!first) return [[]];

  const rest = arrays.slice(1);
  const restProduct = cartesianProduct(rest);

  const result: T[][] = [];
  for (const item of first) {
    for (const combo of restProduct) {
      result.push([item, ...combo]);
    }
  }

  return result;
}

function supportsNativeCompositeFilter(baseQuery: Query): boolean {
  return (
    typeof Filter?.or === "function" &&
    typeof Filter?.and === "function" &&
    typeof Filter?.where === "function" &&
    typeof Query === "function" &&
    baseQuery instanceof Query
  );
}

/**
 * Check whether an OR query fits within Firestore's native Filter.or() limits:
 * - No clause needs >30 array splitting and no empty array on array-based operators
 * - No `not-in` operator (Firestore forbids combining `not-in` with `OR`)
 * - At most 1 `!=` clause across the query
 * - At most 1 `array-contains` / `array-contains-any` clause per DNF branch
 * - Total DNF disjunctions <= 30 and total DNF filter components <= 99
 */
function canUseNativeOrFilter<T>(
  baseClauses: WhereClause<T>[],
  rawGroups: WhereClause<T>[][],
): boolean {
  if (rawGroups.length < 2) return false;

  let totalNotEqualClauses = 0;

  const isClauseCompatible = (clause: WhereClause<T>): boolean => {
    const [, operator, value] = clause;
    if (needsSplitting(clause)) return false;
    if (operator === "not-in") return false;
    if (
      (operator === "in" || operator === "array-contains-any") &&
      (!Array.isArray(value) || value.length === 0)
    ) {
      return false;
    }
    if (operator === "!=") {
      totalNotEqualClauses++;
      if (totalNotEqualClauses > 1) return false;
    }
    return true;
  };

  for (const clause of baseClauses) {
    if (!isClauseCompatible(clause)) return false;
  }

  let totalDisjunctions = 0;
  let totalFilterComponents = 0;

  for (const group of rawGroups) {
    for (const clause of group) {
      if (!isClauseCompatible(clause)) return false;
    }

    const fullGroup: WhereClause<T>[] = [...baseClauses, ...group];
    let arrayContainsOps = 0;
    let branchDisjunctions = 1;

    for (const [, operator, value] of fullGroup) {
      if (operator === "array-contains" || operator === "array-contains-any") {
        arrayContainsOps++;
        if (arrayContainsOps > 1) return false;
      }
      if (operator === "in" || operator === "array-contains-any") {
        branchDisjunctions *= (value as unknown[]).length;
      } else if (operator === "!=") {
        branchDisjunctions *= 2;
      }
      if (
        totalDisjunctions + branchDisjunctions >
        MAX_FIRESTORE_DNF_DISJUNCTIONS
      ) {
        return false;
      }
    }

    totalDisjunctions += branchDisjunctions;
    totalFilterComponents += branchDisjunctions * fullGroup.length;
    if (totalFilterComponents > MAX_FIRESTORE_DNF_FILTER_COMPONENTS) {
      return false;
    }
  }

  return true;
}

function buildNativeOrCountQuery<T>(
  baseQuery: Query,
  baseClauses: WhereClause<T>[],
  rawGroups: WhereClause<T>[][],
): Query {
  const branchFilters: Filter[] = rawGroups.map((group) => {
    const clauseFilters = group.map(([field, operator, value]) =>
      Filter.where(String(field), operator, value),
    );
    return clauseFilters.length === 1
      ? clauseFilters[0]!
      : Filter.and(...clauseFilters);
  });

  const q =
    baseClauses.length > 0
      ? applyWhereClausesToQuery(baseQuery, baseClauses)
      : baseQuery;

  return q.where(Filter.or(...branchFilters));
}

function isMissingIndexFallbackError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const fe = err as { code?: unknown; message?: unknown };
  if (fe.code === 9) return true;
  if (typeof fe.code === "string") {
    const normalized = fe.code.toLowerCase();
    if (
      normalized === "failed-precondition" ||
      normalized === "failed_precondition"
    ) {
      return true;
    }
  }
  return typeof fe.message === "string" && fe.message.includes("requires an index");
}

function isFallbackableFirestoreCountError(err: unknown): boolean {
  if (isMissingIndexFallbackError(err)) return true;
  if (typeof err !== "object" || err === null) return false;
  const code = (err as { code?: unknown }).code;
  if (code === 3) return true;
  if (typeof code === "string") {
    const normalized = code.toLowerCase();
    return normalized === "invalid-argument" || normalized === "invalid_argument";
  }
  return false;
}

async function countConjunction<T>(
  baseQuery: Query,
  clauses: WhereClause<T>[],
): Promise<{ count: number; isExact: boolean }> {
  if (clauses.length === 0) {
    const snapshot = await baseQuery.count().get();
    return { count: snapshot.data().count, isExact: true };
  }
  const needsSplit = clauses.some(needsSplitting);
  if (!needsSplit) {
    const q = applyWhereClausesToQuery(baseQuery, clauses);
    const snapshot = await q.count().get();
    return { count: snapshot.data().count, isExact: true };
  }
  const splitClauses: WhereClause<T>[][] = clauses.map(splitWhereClause);
  const combinations = cartesianProduct(splitClauses);
  const snapshots = await Promise.all(
    combinations.map((combination) =>
      applyWhereClausesToQuery(baseQuery, combination).count().get(),
    ),
  );
  const total = snapshots.reduce((acc, s) => acc + s.data().count, 0);
  const hasSplitArrayContainsAny = clauses.some(
    (clause) => clause[1] === "array-contains-any" && needsSplitting(clause),
  );
  return { count: total, isExact: !hasSplitArrayContainsAny };
}

/**
 * Build and count query using server-side aggregate count().
 * Returns { count, isExact }.
 * - Exact (`isExact: true`) for AND queries, split `in` queries, single-branch OR
 *   queries, and multi-branch OR queries eligible for Firestore's native `Filter.or()`
 *   (<= 30 DNF disjunctions, server-side deduplicated).
 * - Estimated (`isExact: false`) when falling back to summing parallel branch counts
 *   (e.g. > 30 DNF disjunctions, incompatible operators, missing composite index for
 *   `Filter.or()`, or split `array-contains-any` > 30 values).
 */
export async function buildAndCountQuery<T>(
  baseQuery: Query,
  options: QueryOptions<T>,
  onNativeIndexError?: (error: unknown) => void,
): Promise<{ count: number; isExact: boolean }> {
  const baseClauses: WhereClause<T>[] = options.where ?? [];
  const rawGroups: WhereClause<T>[][] = [
    ...(options.orWhere?.map((clause) => [clause]) ?? []),
    ...(options.orWhereGroups ?? []),
  ].filter((group) => group.length > 0);

  // Case 1: Pure AND query
  if (rawGroups.length === 0) {
    return countConjunction(baseQuery, baseClauses);
  }

  // Case 2a: Single OR branch — equivalent to a pure AND query
  if (rawGroups.length === 1) {
    return countConjunction(baseQuery, [...baseClauses, ...rawGroups[0]!]);
  }

  // Case 2b: Multi-branch OR query — prefer Firestore native Filter.or() for exact
  // server-side deduplicated counts, falling back to per-branch counts on structural
  // or missing-index errors.
  let nativeIndexFallbackError: unknown;
  if (
    supportsNativeCompositeFilter(baseQuery) &&
    canUseNativeOrFilter(baseClauses, rawGroups)
  ) {
    try {
      const nativeQuery = buildNativeOrCountQuery(
        baseQuery,
        baseClauses,
        rawGroups,
      );
      const snapshot = await nativeQuery.count().get();
      return { count: snapshot.data().count, isExact: true };
    } catch (err) {
      if (!isFallbackableFirestoreCountError(err)) {
        throw err;
      }
      if (isMissingIndexFallbackError(err)) {
        nativeIndexFallbackError = err;
      }
    }
  }

  // Fallback: run .count() per branch in parallel and sum
  const allQueries: Query[] = [];
  for (const orGroup of rawGroups) {
    const fullGroup: WhereClause<T>[] = [...baseClauses, ...orGroup];
    const needsSplit = fullGroup.some(needsSplitting);

    if (!needsSplit) {
      allQueries.push(applyWhereClausesToQuery(baseQuery, fullGroup));
    } else {
      const splitClauses = fullGroup.map(splitWhereClause);
      const combinations = cartesianProduct(splitClauses);
      const groupQueries = combinations.map((combination) =>
        applyWhereClausesToQuery(baseQuery, combination),
      );
      allQueries.push(...groupQueries);
    }
  }

  const snapshots = await Promise.all(allQueries.map((q) => q.count().get()));
  const total = snapshots.reduce((acc, s) => acc + s.data().count, 0);
  if (nativeIndexFallbackError !== undefined) {
    onNativeIndexError?.(nativeIndexFallbackError);
  }
  return { count: total, isExact: false };
}

