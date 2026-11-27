import { describe, expect, test } from "bun:test";
import type {
  DocumentSnapshot,
  Query,
  QueryDocumentSnapshot,
} from "firebase-admin/firestore";
import {
  createPaginationIterator,
  executePaginatedQuery,
} from "../../src/pagination";
import { buildAndExecuteQuery } from "../../src/query-builder";

/**
 * Realistic in-memory Firestore Query mock that faithfully implements:
 * - where (==, !=, <, <=, >, >=, in, not-in, array-contains, array-contains-any)
 * - orderBy + Firestore's implicit ordering (inequality fields + __name__ segment-by-segment)
 * - startAfter(DocumentSnapshot) using the exact same implicit ordering
 * - limit, offset, select
 * - real-ish DocumentSnapshot instances (checked by identity)
 */

interface MockDocInput {
  id: string;
  path?: string;
  data: Record<string, any>;
}

const INEQ_OPS = new Set(["<", "<=", ">", ">=", "!=", "not-in"]);

function compareUtf8(a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const lc = a.charCodeAt(i);
    const rc = b.charCodeAt(i);
    if (lc !== rc) {
      const ls = lc >= 0xd800 && lc <= 0xdfff;
      const rs = rc >= 0xd800 && rc <= 0xdfff;
      if (ls === rs) return lc < rc ? -1 : 1;
      return ls ? 1 : -1;
    }
  }
  return a.length - b.length;
}

function comparePaths(a: string, b: string): number {
  const sa = a.split("/");
  const sb = b.split("/");
  const len = Math.min(sa.length, sb.length);
  for (let i = 0; i < len; i++) {
    const cmp = compareUtf8(sa[i]!, sb[i]!);
    if (cmp !== 0) return cmp;
  }
  return sa.length - sb.length;
}

function getNested(obj: Record<string, any>, field: string): any {
  let cur: any = obj;
  for (const part of field.split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return undefined;
    }
    cur = cur[part];
  }
  return cur;
}

function toTs(v: any): [number, number] | null {
  if (v instanceof Date) {
    const ms = v.getTime();
    const s = Math.floor(ms / 1000);
    const rem = (((ms % 1000) + 1000) % 1000) * 1_000_000;
    return [s, rem];
  }
  if (v && typeof v === "object") {
    if (
      typeof v.seconds === "number" &&
      typeof v.nanoseconds === "number" &&
      typeof v.toDate === "function"
    ) {
      return [v.seconds, v.nanoseconds];
    }
    if (
      typeof v._seconds === "number" &&
      typeof v._nanoseconds === "number" &&
      Object.keys(v).length === 2
    ) {
      return [v._seconds, v._nanoseconds];
    }
  }
  return null;
}

function typeRank(v: any): number {
  if (v === undefined) return -1;
  if (v === null) return 0;
  if (typeof v === "boolean") return 1;
  if (typeof v === "number") return 2;
  if (toTs(v) !== null) return 3;
  if (typeof v === "string") return 4;
  return 5;
}

function compareVal(a: any, b: any): number {
  const ra = typeRank(a);
  const rb = typeRank(b);
  if (ra !== rb) return ra - rb;
  if (ra <= 0) return 0;
  if (ra === 1) return a === b ? 0 : a ? 1 : -1;
  if (ra === 2) {
    if (Number.isNaN(a)) return Number.isNaN(b) ? 0 : -1;
    if (Number.isNaN(b)) return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (ra === 3) {
    const [as, an] = toTs(a)!;
    const [bs, bn] = toTs(b)!;
    return as !== bs ? as - bs : an - bn;
  }
  if (ra === 4) return compareUtf8(a, b);
  return 0;
}

function makeSnapshot(
  input: MockDocInput,
  selectedFields?: string[],
): QueryDocumentSnapshot {
  const fullPath = input.path ?? `collection/${input.id}`;
  const visibleData = selectedFields
    ? Object.fromEntries(
        selectedFields
          .filter((f) => f in input.data)
          .map((f) => [f, input.data[f]]),
      )
    : { ...input.data };

  const snap: any = {
    id: input.id,
    exists: true,
    ref: { path: fullPath, id: input.id },
    _fullData: input.data,
    data: () => ({ ...visibleData }),
    get: (field: string) => getNested(visibleData, field),
  };
  return snap as QueryDocumentSnapshot;
}

interface QueryState {
  wheres: [string, string, any][];
  orderBys: { field: string; direction: "asc" | "desc" }[];
  limitVal?: number;
  offsetVal?: number;
  selectFields?: string[];
  startAfterDoc?: any;
  startAtDoc?: any;
}

function makeFirestoreQueryMock(
  allDocs: MockDocInput[],
  state: QueryState = { wheres: [], orderBys: [] },
  tracker?: { executedQueries: QueryState[] },
): Query {
  // Pre-build stable full snapshots so identity is preserved per doc
  const snapshotsByPath = new Map<string, QueryDocumentSnapshot>();
  for (const d of allDocs) {
    const path = d.path ?? `collection/${d.id}`;
    snapshotsByPath.set(path, makeSnapshot(d));
  }

  const buildNext = (nextState: QueryState): Query => {
    const q: any = {
      where(field: string, op: string, value: any) {
        return buildNext({
          ...nextState,
          wheres: [...nextState.wheres, [field, op, value]],
        });
      },
      orderBy(field: string, direction: "asc" | "desc" = "asc") {
        return buildNext({
          ...nextState,
          orderBys: [...nextState.orderBys, { field, direction }],
        });
      },
      limit(n: number) {
        return buildNext({ ...nextState, limitVal: n });
      },
      offset(n: number) {
        return buildNext({ ...nextState, offsetVal: n });
      },
      select(...fields: string[]) {
        return buildNext({ ...nextState, selectFields: fields });
      },
      startAfter(cursor: any) {
        return buildNext({ ...nextState, startAfterDoc: cursor });
      },
      startAt(cursor: any) {
        return buildNext({ ...nextState, startAtDoc: cursor });
      },
      count() {
        return {
          async get() {
            const matched = filterDocs(allDocs, nextState.wheres);
            return { data: () => ({ count: matched.length }) };
          },
        };
      },
      async get() {
        tracker?.executedQueries.push(nextState);

        let matched = filterDocs(allDocs, nextState.wheres);

        // Firestore excludes docs missing any explicit orderBy field (except __name__)
        for (const o of nextState.orderBys) {
          if (o.field !== "__name__") {
            matched = matched.filter(
              (d) => getNested(d.data, o.field) !== undefined,
            );
          }
        }

        // Compute Firestore implicit ordering: explicit orderBys + inequality fields + __name__
        const effectiveOrders = [...nextState.orderBys];
        const seen = new Set(effectiveOrders.map((o) => o.field));
        const lastDir: "asc" | "desc" =
          effectiveOrders.length > 0
            ? effectiveOrders[effectiveOrders.length - 1]!.direction
            : "asc";

        const ineqFields: string[] = [];
        for (const [f, op] of nextState.wheres) {
          if (INEQ_OPS.has(op) && f !== "__name__" && !seen.has(f)) {
            ineqFields.push(f);
            seen.add(f);
          }
        }
        ineqFields.sort((a, b) => comparePaths(a.replace(/\./g, "/"), b.replace(/\./g, "/")));
        for (const f of ineqFields) {
          effectiveOrders.push({ field: f, direction: lastDir });
        }
        if (!seen.has("__name__")) {
          effectiveOrders.push({ field: "__name__", direction: lastDir });
        }

        const compareEntry = (a: MockDocInput, b: MockDocInput): number => {
          for (const o of effectiveOrders) {
            const cmp =
              o.field === "__name__"
                ? comparePaths(
                    a.path ?? `collection/${a.id}`,
                    b.path ?? `collection/${b.id}`,
                  )
                : compareVal(
                    getNested(a.data, o.field),
                    getNested(b.data, o.field),
                  );
            if (cmp !== 0) return o.direction === "desc" ? -cmp : cmp;
          }
          return 0;
        };

        matched.sort(compareEntry);

        if (nextState.startAfterDoc) {
          const cursorEntry: MockDocInput = {
            id: nextState.startAfterDoc.id,
            path: nextState.startAfterDoc.ref?.path,
            data:
              nextState.startAfterDoc._fullData ??
              nextState.startAfterDoc.data(),
          };
          matched = matched.filter((d) => compareEntry(d, cursorEntry) > 0);
        }

        if (nextState.startAtDoc) {
          const cursorEntry: MockDocInput = {
            id: nextState.startAtDoc.id,
            path: nextState.startAtDoc.ref?.path,
            data:
              nextState.startAtDoc._fullData ?? nextState.startAtDoc.data(),
          };
          matched = matched.filter((d) => compareEntry(d, cursorEntry) >= 0);
        }

        if (nextState.offsetVal && nextState.offsetVal > 0) {
          matched = matched.slice(nextState.offsetVal);
        }

        if (nextState.limitVal && nextState.limitVal > 0) {
          matched = matched.slice(0, nextState.limitVal);
        }

        const docs = matched.map((d) => {
          if (nextState.selectFields) {
            return makeSnapshot(d, nextState.selectFields);
          }
          return snapshotsByPath.get(d.path ?? `collection/${d.id}`)!;
        });

        return {
          docs,
          size: docs.length,
          empty: docs.length === 0,
          forEach: (cb: (d: QueryDocumentSnapshot) => void) => docs.forEach(cb),
        };
      },
    };
    return q as Query;
  };

  return buildNext(state);
}

function filterDocs(
  docs: MockDocInput[],
  wheres: [string, string, any][],
): MockDocInput[] {
  return docs.filter((d) =>
    wheres.every(([field, op, val]) => {
      const actual = getNested(d.data, field);
      switch (op) {
        case "==":
          return actual === val;
        case "!=":
          return actual !== undefined && actual !== val;
        case ">":
          return actual !== undefined && compareVal(actual, val) > 0;
        case ">=":
          return actual !== undefined && compareVal(actual, val) >= 0;
        case "<":
          return actual !== undefined && compareVal(actual, val) < 0;
        case "<=":
          return actual !== undefined && compareVal(actual, val) <= 0;
        case "in":
          return Array.isArray(val) && val.includes(actual);
        case "not-in":
          return (
            actual !== undefined && Array.isArray(val) && !val.includes(actual)
          );
        case "array-contains":
          return Array.isArray(actual) && actual.includes(val);
        case "array-contains-any":
          return (
            Array.isArray(actual) &&
            Array.isArray(val) &&
            actual.some((el) => val.includes(el))
          );
        default:
          return true;
      }
    }),
  );
}

describe("buildAndExecuteQuery & executePaginatedQuery — OR merge-sort & pagination", () => {
  test("reproduces user bug: orWhere (residenceId / executionResidenceId) + status in + orderBy activityName desc across pages never skips 'Marche Nordique'", async () => {
    const targetRes = "wKzPdeSnBJyI2SIKK9fo";
    const otherRes = "0EobURkczHGXGXGoL0wD";

    const branch1Activities = [
      "Yoga Doux",
      "Tai Chi",
      "Sophrologie",
      "Sculpture",
      "Relaxation",
      "Qi Gong",
      "Poteries",
      "Pilates",
      "Peinture",
      "Musique",
      "Lecture",
      "Gym Douce",
      "Danse",
      "Couture",
      "Atelier Mémoire",
    ];

    const docs: MockDocInput[] = [
      // 15 docs matching ONLY branch 1 (residenceId == targetRes)
      ...branch1Activities.map((activityName, idx) => {
        const id = `b1-${String(idx).padStart(2, "0")}`;
        return {
          id,
          path: `residences/${targetRes}/res_events/${id}`,
          data: {
            docId: id,
            residenceId: targetRes,
            executionResidenceId: "other-exec",
            status: "accepted",
            activityName,
          },
        };
      }),
      // The exact user document: matches ONLY branch 2 (executionResidenceId == targetRes)
      {
        id: "019d0136-ed73-700f-a502-479757f8db07",
        path: `residences/${otherRes}/res_events/019d0136-ed73-700f-a502-479757f8db07`,
        data: {
          docId: "019d0136-ed73-700f-a502-479757f8db07",
          residenceId: otherRes,
          executionResidenceId: targetRes,
          status: "accepted",
          activityName: "Marche Nordique",
        },
      },
      // Additional branch 2-only docs interspersed at top, middle, bottom
      {
        id: "b2-top",
        path: `residences/${otherRes}/res_events/b2-top`,
        data: {
          docId: "b2-top",
          residenceId: otherRes,
          executionResidenceId: targetRes,
          status: "signed",
          activityName: "Zumba Senior",
        },
      },
      {
        id: "b2-bottom",
        path: `residences/${otherRes}/res_events/b2-bottom`,
        data: {
          docId: "b2-bottom",
          residenceId: otherRes,
          executionResidenceId: targetRes,
          status: "invoiced",
          activityName: "Aquagym",
        },
      },
      // Overlapping doc: matches BOTH branch 1 AND branch 2
      {
        id: "both-branches",
        path: `residences/${targetRes}/res_events/both-branches`,
        data: {
          docId: "both-branches",
          residenceId: targetRes,
          executionResidenceId: targetRes,
          status: "canceled",
          activityName: "Natation",
        },
      },
      // Non-matching status (must be excluded)
      {
        id: "excluded-draft",
        path: `residences/${otherRes}/res_events/excluded-draft`,
        data: {
          docId: "excluded-draft",
          residenceId: otherRes,
          executionResidenceId: targetRes,
          status: "draft",
          activityName: "Zzz Draft",
        },
      },
    ];

    const baseQuery = makeFirestoreQueryMock(docs);
    const paginationOpts = {
      pageSize: 10,
      where: [
        [
          "status",
          "in",
          ["signed", "accepted", "canceled", "invoiced"],
        ] as any,
      ],
      orWhere: [
        ["residenceId", "==", targetRes] as any,
        ["executionResidenceId", "==", targetRes] as any,
      ],
      orderBy: [{ field: "activityName" as const, direction: "desc" as const }],
      withTotal: true,
    };

    // Paginate through every page using nextCursor
    const collected: any[] = [];
    let cursor: DocumentSnapshot | undefined;
    let pageCount = 0;

    while (true) {
      const page = await executePaginatedQuery<any>(baseQuery, {
        ...paginationOpts,
        cursor,
        direction: "next",
      });
      pageCount++;
      collected.push(...page.data);

      if (!page.hasNextPage) {
        expect(page.nextCursor).toBeUndefined();
        break;
      }
      expect(page.nextCursor).toBeDefined();
      cursor = page.nextCursor;
      if (pageCount > 10) throw new Error("Infinite pagination loop");
    }

    // 15 branch1 + 3 branch2-only + 1 overlap = 19 unique matching docs across 2 pages
    expect(pageCount).toBe(2);
    expect(collected).toHaveLength(19);

    // Every doc appears once (no duplicates, no missing docs)
    const ids = collected.map((d) => d.docId);
    expect(new Set(ids).size).toBe(19);

    // Specifically verify "Marche Nordique" is present and in exact desc position
    const marcheIdx = ids.indexOf("019d0136-ed73-700f-a502-479757f8db07");
    expect(marcheIdx).toBeGreaterThanOrEqual(0);
    expect(collected[marcheIdx].activityName).toBe("Marche Nordique");

    // Verify exact global descending order on activityName
    const names = collected.map((d) => d.activityName);
    const expectedNames = [...names].sort((a, b) => -compareUtf8(a, b));
    expect(names).toEqual(expectedNames);
    expect(names[0]).toBe("Zumba Senior"); // branch 2 item is #1 globally
    expect(names[names.length - 1]).toBe("Aquagym"); // branch 2 item is last globally

    // Also verify createPaginationIterator yields the exact same sequence
    const iterCollected: string[] = [];
    for await (const page of createPaginationIterator<any>(
      baseQuery,
      paginationOpts,
    )) {
      iterCollected.push(...page.data.map((d) => d.docId));
    }
    expect(iterCollected).toEqual(ids);
  });

  test("handles exact ties on orderBy using Firestore segment-by-segment __name__ tie-breaking", async () => {
    // Crucially: "residences/abc/res_events/1" vs "residences/abc-2/res_events/1"
    // Raw string: '/' (47) > '-' (45) -> "abc-2" < "abc" (WRONG)
    // Firestore segment-by-segment: "abc" < "abc-2" (RIGHT)
    const docs: MockDocInput[] = [
      {
        id: "1",
        path: "residences/abc/res_events/1",
        data: {
          docId: "1",
          a: true,
          b: false,
          activityName: "Marche Nordique",
        },
      },
      {
        id: "1",
        path: "residences/abc-2/res_events/1",
        data: {
          docId: "1",
          a: false,
          b: true,
          activityName: "Marche Nordique",
        },
      },
    ];

    const baseQuery = makeFirestoreQueryMock(docs);

    // Paginate with pageSize: 1 in desc order -> "abc-2" must come FIRST, then "abc"
    const p1 = await executePaginatedQuery<any>(baseQuery, {
      pageSize: 1,
      orWhere: [
        ["a", "==", true] as any,
        ["b", "==", true] as any,
      ],
      orderBy: [{ field: "activityName" as const, direction: "desc" as const }],
    });
    expect(p1.data).toHaveLength(1);
    expect(p1.nextCursor?.ref.path).toBe("residences/abc-2/res_events/1");
    expect(p1.hasNextPage).toBe(true);

    const p2 = await executePaginatedQuery<any>(baseQuery, {
      pageSize: 1,
      cursor: p1.nextCursor,
      direction: "next",
      orWhere: [
        ["a", "==", true] as any,
        ["b", "==", true] as any,
      ],
      orderBy: [{ field: "activityName" as const, direction: "desc" as const }],
    });
    expect(p2.data).toHaveLength(1);
    expect(p2.prevCursor?.ref.path).toBe("residences/abc/res_events/1");
    expect(p2.hasNextPage).toBe(false);
  });

  test("deduplicates by full document path so identical docIds in different subcollections are preserved", async () => {
    const docs: MockDocInput[] = [
      {
        id: "same-id",
        path: "residences/r1/res_events/same-id",
        data: { docId: "same-id", branch: "r1", score: 10 },
      },
      {
        id: "same-id",
        path: "residences/r2/res_events/same-id",
        data: { docId: "same-id", branch: "r2", score: 20 },
      },
    ];

    const baseQuery = makeFirestoreQueryMock(docs);
    const snap = await buildAndExecuteQuery<any>(baseQuery, {
      orWhere: [
        ["branch", "==", "r1"] as any,
        ["branch", "==", "r2"] as any,
      ],
      orderBy: [{ field: "score", direction: "desc" }],
    });

    expect(snap.size).toBe(2);
    expect(snap.docs.map((d) => d.ref.path)).toEqual([
      "residences/r2/res_events/same-id",
      "residences/r1/res_events/same-id",
    ]);
  });

  test("respects Firestore type order, UTF-8 surrogate strings, Timestamps/Dates, NaN, and nested dot-notation fields", async () => {
    const makeTimestamp = (seconds: number, nanoseconds: number) => ({
      seconds,
      nanoseconds,
      toDate: () => new Date(seconds * 1000 + Math.floor(nanoseconds / 1e6)),
    });

    // 1. UTF-8 surrogate order: U+FFFD sorts BEFORE U+1F600 ("😀") in UTF-8
    const strDocs: MockDocInput[] = [
      { id: "emoji", data: { branch: "a", label: "😀" } },
      { id: "fffd", data: { branch: "b", label: "\uFFFD" } },
      { id: "ascii", data: { branch: "a", label: "Zebra" } },
    ];
    const strSnap = await buildAndExecuteQuery<any>(
      makeFirestoreQueryMock(strDocs),
      {
        orWhere: [
          ["branch", "==", "a"] as any,
          ["branch", "==", "b"] as any,
        ],
        orderBy: [{ field: "label", direction: "asc" }],
      },
    );
    expect(strSnap.docs.map((d) => d.id)).toEqual(["ascii", "fffd", "emoji"]);

    // 2. Timestamps, Dates, and serialized {_seconds, _nanoseconds} including pre-1970 & nanosecond ties
    const tsDocs: MockDocInput[] = [
      { id: "t-pre1970", data: { branch: "a", ts: new Date(-500) } },
      {
        id: "t-nano-2",
        data: { branch: "b", ts: makeTimestamp(1700000000, 200) },
      },
      {
        id: "t-nano-1",
        data: { branch: "a", ts: { _seconds: 1700000000, _nanoseconds: 100 } },
      },
      {
        id: "t-date",
        data: { branch: "b", ts: new Date(1700000001000) },
      },
    ];
    const tsSnap = await buildAndExecuteQuery<any>(
      makeFirestoreQueryMock(tsDocs),
      {
        orWhere: [
          ["branch", "==", "a"] as any,
          ["branch", "==", "b"] as any,
        ],
        orderBy: [{ field: "ts", direction: "asc" }],
      },
    );
    expect(tsSnap.docs.map((d) => d.id)).toEqual([
      "t-pre1970",
      "t-nano-1",
      "t-nano-2",
      "t-date",
    ]);

    // 3. Mixed types + NaN + dot-notation field
    const mixedDocs: MockDocInput[] = [
      { id: "str", data: { branch: "a", meta: { v: "hello" } } },
      { id: "num", data: { branch: "b", meta: { v: -100 } } },
      { id: "nan", data: { branch: "a", meta: { v: Number.NaN } } },
      { id: "bool", data: { branch: "b", meta: { v: false } } },
      { id: "nil", data: { branch: "a", meta: { v: null } } },
    ];
    const mixedSnap = await buildAndExecuteQuery<any>(
      makeFirestoreQueryMock(mixedDocs),
      {
        orWhere: [
          ["branch", "==", "a"] as any,
          ["branch", "==", "b"] as any,
        ],
        orderBy: [{ field: "meta.v", direction: "asc" }],
      },
    );
    expect(mixedSnap.docs.map((d) => d.id)).toEqual([
      "nil",
      "bool",
      "nan",
      "num",
      "str",
    ]);
  });

  test("aligns implicit inequality tie-breaking on shared base where with Firestore cursors", async () => {
    const docs: MockDocInput[] = [
      { id: "d1", path: "c/d1", data: { group: "A", cat: "sport", price: 30 } },
      { id: "d2", path: "c/d2", data: { group: "B", cat: "sport", price: 50 } },
      { id: "d3", path: "c/d3", data: { group: "A", cat: "sport", price: 40 } },
      { id: "d4", path: "c/d4", data: { group: "B", cat: "sport", price: 20 } },
    ];

    const baseQuery = makeFirestoreQueryMock(docs);
    // Base where has inequality price > 10, explicit orderBy cat desc ->
    // Firestore implicitly breaks cat ties by price desc, then __name__ desc.
    const pages: string[] = [];
    let cursor: DocumentSnapshot | undefined;
    while (true) {
      const p = await executePaginatedQuery<any>(baseQuery, {
        pageSize: 2,
        cursor,
        where: [["price", ">", 10] as any],
        orWhere: [
          ["group", "==", "A"] as any,
          ["group", "==", "B"] as any,
        ],
        orderBy: [{ field: "cat" as const, direction: "desc" as const }],
      });
      pages.push(...p.data.map((d) => d.docId));
      if (!p.hasNextPage) break;
      cursor = p.nextCursor;
    }

    expect(pages).toEqual(["d2", "d3", "d1", "d4"]);
  });

  test("applies limit and offset globally after merge-sort (not per branch)", async () => {
    const docs: MockDocInput[] = [
      { id: "1", data: { branch: "a", score: 100 } },
      { id: "2", data: { branch: "b", score: 90 } },
      { id: "3", data: { branch: "a", score: 80 } },
      { id: "4", data: { branch: "b", score: 70 } },
      { id: "5", data: { branch: "a", score: 60 } },
      { id: "6", data: { branch: "b", score: 50 } },
    ];

    const tracker = { executedQueries: [] as QueryState[] };
    const baseQuery = makeFirestoreQueryMock(docs, undefined, tracker);

    // limit only -> exact top 3 across both branches
    const top3 = await buildAndExecuteQuery<any>(baseQuery, {
      orWhere: [
        ["branch", "==", "a"] as any,
        ["branch", "==", "b"] as any,
      ],
      orderBy: [{ field: "score", direction: "desc" }],
      limit: 3,
    });
    expect(top3.size).toBe(3);
    expect(top3.docs.map((d) => d.id)).toEqual(["1", "2", "3"]);

    // offset + limit -> skips global 0..1, returns global 2..4
    tracker.executedQueries = [];
    const sliced = await buildAndExecuteQuery<any>(baseQuery, {
      orWhere: [
        ["branch", "==", "a"] as any,
        ["branch", "==", "b"] as any,
      ],
      orderBy: [{ field: "score", direction: "desc" }],
      offset: 2,
      limit: 3,
    });
    expect(sliced.size).toBe(3);
    expect(sliced.docs.map((d) => d.id)).toEqual(["3", "4", "5"]);
    // Sub-queries must NOT have received offset, and must have expanded limit to offset + limit
    expect(tracker.executedQueries.every((q) => q.offsetVal === undefined)).toBe(
      true,
    );
    expect(tracker.executedQueries.every((q) => q.limitVal === 5)).toBe(true);
  });

  test("sorts and paginates split 'in' (> 30 values) and orWhereGroups accurately", async () => {
    const codes = Array.from({ length: 40 }, (_, i) => `code-${i}`);
    const docs: MockDocInput[] = codes.map((code, i) => ({
      id: `doc-${String(i).padStart(2, "0")}`,
      data: { code, rank: (i * 17) % 40 },
    }));

    const baseQuery = makeFirestoreQueryMock(docs);
    const collected: number[] = [];
    let cursor: DocumentSnapshot | undefined;

    while (true) {
      const p = await executePaginatedQuery<any>(baseQuery, {
        pageSize: 12,
        cursor,
        where: [["code", "in", codes] as any],
        orderBy: [{ field: "rank" as const, direction: "desc" as const }],
      });
      collected.push(...p.data.map((d) => d.rank));
      if (!p.hasNextPage) break;
      cursor = p.nextCursor;
    }

    expect(collected).toHaveLength(40);
    const expected = Array.from({ length: 40 }, (_, i) => 39 - i);
    expect(collected).toEqual(expected);

    // orWhereGroups with compound AND-within-OR + orderBy + pagination
    const groupDocs: MockDocInput[] = [
      { id: "g1", data: { status: "published", views: 500, label: "Charlie" } },
      { id: "g2", data: { status: "published", views: 50, label: "Zebra" } },
      { id: "g3", data: { status: "draft", author: "me", label: "Delta" } },
      { id: "g4", data: { status: "draft", author: "other", label: "Alpha" } },
      { id: "g5", data: { status: "draft", author: "me", label: "Bravo" } },
    ];
    const groupQuery = makeFirestoreQueryMock(groupDocs);
    const gPage1 = await executePaginatedQuery<any>(groupQuery, {
      pageSize: 2,
      orWhereGroups: [
        [
          ["status", "==", "published"] as any,
          ["views", ">", 100] as any,
        ],
        [
          ["status", "==", "draft"] as any,
          ["author", "==", "me"] as any,
        ],
      ],
      orderBy: [{ field: "label" as const, direction: "desc" as const }],
    });
    expect(gPage1.data.map((d) => d.docId)).toEqual(["g3", "g1"]);
    expect(gPage1.hasNextPage).toBe(true);

    const gPage2 = await executePaginatedQuery<any>(groupQuery, {
      pageSize: 2,
      cursor: gPage1.nextCursor,
      orWhereGroups: [
        [
          ["status", "==", "published"] as any,
          ["views", ">", 100] as any,
        ],
        [
          ["status", "==", "draft"] as any,
          ["author", "==", "me"] as any,
        ],
      ],
      orderBy: [{ field: "label" as const, direction: "desc" as const }],
    });
    expect(gPage2.data.map((d) => d.docId)).toEqual(["g5"]);
    expect(gPage2.hasNextPage).toBe(false);
  });

  test("preserves original DocumentSnapshot object references, supports snapshot.forEach, and handles minimal mocks & missing select fields safely", async () => {
    const docs: MockDocInput[] = [
      { id: "a1", data: { branch: "a", name: "Beta" } },
      { id: "b1", data: { branch: "b", name: "Alpha" } },
    ];
    const baseQuery = makeFirestoreQueryMock(docs);

    const directSnap = await baseQuery.where("branch", "==", "b").get();
    const originalB1 = directSnap.docs[0];

    const snap = await buildAndExecuteQuery<any>(baseQuery, {
      orWhere: [
        ["branch", "==", "a"] as any,
        ["branch", "==", "b"] as any,
      ],
      orderBy: [{ field: "name", direction: "asc" }],
    });

    // Original DocumentSnapshot instance is preserved by reference (never cloned)
    expect(snap.docs[0]).toBe(originalB1);

    // forEach works on merged snapshot
    const visited: string[] = [];
    snap.forEach((d) => visited.push(d.id));
    expect(visited).toEqual(["b1", "a1"]);

    // select omitting the orderBy field must not throw
    const projectedSnap = await buildAndExecuteQuery<any>(baseQuery, {
      orWhere: [
        ["branch", "==", "a"] as any,
        ["branch", "==", "b"] as any,
      ],
      orderBy: [{ field: "name", direction: "asc" }],
      select: ["branch"],
    });
    expect(projectedSnap.size).toBe(2);

    // Single-branch orWhere executes directly as 1 query
    const tracker = { executedQueries: [] as QueryState[] };
    await buildAndExecuteQuery<any>(
      makeFirestoreQueryMock(docs, undefined, tracker),
      {
        orWhere: [["branch", "==", "a"] as any],
        orderBy: [{ field: "name", direction: "asc" }],
      },
    );
    expect(tracker.executedQueries).toHaveLength(1);

    // Minimal mock without doc.get or doc.ref works without throwing
    const minimalQuery: any = {
      where: (_f: string, _op: string, val: any) => ({
        orderBy: () => ({
          get: async () => ({
            docs: docs
              .filter((d) => d.data.branch === val)
              .map((d) => ({ id: d.id, data: () => d.data })),
            size: 1,
            empty: false,
          }),
        }),
      }),
    };
    const minSnap = await buildAndExecuteQuery<any>(minimalQuery, {
      orWhere: [
        ["branch", "==", "a"] as any,
        ["branch", "==", "b"] as any,
      ],
      orderBy: [{ field: "name", direction: "asc" }],
    });
    expect(minSnap.docs.map((d) => d.id)).toEqual(["b1", "a1"]);
  });
});
