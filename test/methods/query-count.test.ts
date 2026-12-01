import { describe, expect, test } from "bun:test";
import { Filter, Firestore, Query } from "firebase-admin/firestore";
import { executePaginatedQuery } from "../../src/pagination";
import { buildAndCountQuery } from "../../src/query-builder";

/** Fake Query stub supporting count().get() and get() */
function makeFakeQuery(docs: any[] = []) {
  const query: any = {
    _docs: docs,
    _whereClauses: [] as any[],
    where: (field: string, op: string, val: any) => {
      const nextDocs = docs.filter((d) => {
        if (op === "==") return d[field] === val;
        if (op === "in") return Array.isArray(val) && val.includes(d[field]);
        return true;
      });
      const q = makeFakeQuery(nextDocs);
      q._whereClauses = [[field, op, val]];
      return q;
    },
    orderBy: () => query,
    limit: (n: number) => makeFakeQuery(docs.slice(0, n)),
    select: () => query,
    count: () => ({
      get: async () => ({
        data: () => ({ count: docs.length }),
      }),
    }),
    get: async () => ({
      docs: docs.map((data: any) => ({
        id: data.docId || data.id || "doc-1",
        data: () => data,
      })),
      size: docs.length,
      empty: docs.length === 0,
    }),
  };
  return query;
}

describe("buildAndCountQuery and executePaginatedQuery withTotal", () => {
  const sampleDocs = [
    { docId: "1", status: "active", role: "admin" },
    { docId: "2", status: "active", role: "user" },
    { docId: "3", status: "pending", role: "user" },
    { docId: "4", status: "inactive", role: "user" },
  ];

  test("pure AND query returns exact totalCount", async () => {
    const q = makeFakeQuery(sampleDocs);
    const result = await buildAndCountQuery(q, {
      where: [["status", "==", "active"]],
    });

    expect(result.count).toBe(2);
    expect(result.isExact).toBe(true);
  });

  test("orWhere query returns estimated totalCount with isExact=false", async () => {
    const q = makeFakeQuery(sampleDocs);
    const result = await buildAndCountQuery(q, {
      orWhere: [
        ["status", "==", "active"],
        ["role", "==", "admin"],
      ],
    });

    expect(result.count).toBe(3); // 2 active + 1 admin (docId 1 counted in both branches)
    expect(result.isExact).toBe(false);
  });

  test("executePaginatedQuery with withTotal=true returns totalCount and totalCountIsExact", async () => {
    const q = makeFakeQuery(sampleDocs);
    const paginated = await executePaginatedQuery(q, {
      pageSize: 2,
      where: [["status", "==", "active"]],
      withTotal: true,
    });

    expect(paginated.data.length).toBe(2);
    expect(paginated.totalCount).toBe(2);
    expect(paginated.totalCountIsExact).toBe(true);
  });
});

describe("createQueryMethods with include and sourceKey", () => {
  const { createQueryMethods } = require("../../src/methods/query");

  test("populateDocuments uses sourceKey when populating one-to-many relation", async () => {
    const residencesQuery = makeFakeQuery([
      { docId: "residence-123", name: "Grand Residence" },
    ]);

    const eventsDocs = [
      { docId: "event-1", residenceId: "residence-123", name: "Party" },
      { docId: "event-2", residenceId: "residence-123", name: "Meeting" },
    ];

    const eventsRepo = {
      query: {
        byResidenceId: async (val: string, opts?: any) => {
          return eventsDocs
            .filter((e) => e.residenceId === val)
            .map((e) => {
              if (opts?.select) {
                const sel: any = {};
                for (const k of opts.select) sel[k] = (e as any)[k];
                return sel;
              }
              return e;
            });
        },
      },
    };

    const relationalKeys = {
      events: {
        repo: "events",
        key: "residenceId",
        type: "many",
        sourceKey: "docId",
      },
    };

    const allRepositories = {
      events: eventsRepo,
    };

    const queryMethods = createQueryMethods(
      residencesQuery,
      ["docId"],
      relationalKeys as any,
      allRepositories,
    );

    const result: any = await queryMethods.paginate({
      pageSize: 10,
      include: [{ relation: "events", select: ["docId", "name"] }],
    });

    expect(result.data.length).toBe(1);
    expect(result.data[0].populated).toBeDefined();
    expect(result.data[0].populated.events).toHaveLength(2);
    expect(result.data[0].populated.events[0]).toEqual({
      docId: "event-1",
      name: "Party",
    });
  });
});

// ---------------------------------------------------------------------------
// Native Filter.or() exact counting & safe fallback tests
// ---------------------------------------------------------------------------

function evalClause(doc: Record<string, any>, field: string, op: string, val: any): boolean {
  const actual = doc[field];
  switch (op) {
    case "==":
      return actual === val;
    case "!=":
      return actual !== undefined && actual !== val;
    case ">=":
      return actual !== undefined && actual >= val;
    case ">":
      return actual !== undefined && actual > val;
    case "<=":
      return actual !== undefined && actual <= val;
    case "<":
      return actual !== undefined && actual < val;
    case "in":
      return Array.isArray(val) && val.includes(actual);
    case "not-in":
      return actual !== undefined && Array.isArray(val) && !val.includes(actual);
    case "array-contains":
      return Array.isArray(actual) && actual.includes(val);
    case "array-contains-any":
      return (
        Array.isArray(actual) &&
        Array.isArray(val) &&
        val.some((v) => actual.includes(v))
      );
    default:
      return true;
  }
}

function evalFilter(doc: Record<string, any>, filter: any): boolean {
  if (typeof filter._getFilters === "function") {
    const children: any[] = filter._getFilters();
    const op: string = filter._getOperator();
    return op === "OR"
      ? children.some((child) => evalFilter(doc, child))
      : children.every((child) => evalFilter(doc, child));
  }
  return evalClause(
    doc,
    String(filter._getField()),
    filter._getOperator(),
    filter._getValue(),
  );
}

interface FilterAwareMockOptions {
  nativeError?: Error & { code?: number | string };
  branchError?: Error & { code?: number | string };
}

interface FilterAwareTracker {
  nativeCountCalls: number;
  branchCountCalls: number;
}

/**
 * Query mock inheriting Query.prototype so `instanceof Query` is true and
 * native Filter.or() / Filter.and() / Filter.where() are evaluated faithfully.
 */
function makeFilterAwareQuery(
  allDocs: Record<string, any>[],
  opts: FilterAwareMockOptions = {},
  tracker: FilterAwareTracker = { nativeCountCalls: 0, branchCountCalls: 0 },
): { query: Query; tracker: FilterAwareTracker } {
  const build = (
    predicates: ((doc: Record<string, any>) => boolean)[],
    hasCompositeFilter: boolean,
    limitVal?: number,
  ): Query => {
    const q: any = Object.create(Query.prototype);
    q.where = (fieldOrFilter: any, op?: string, val?: any) => {
      if (fieldOrFilter instanceof Filter) {
        const isComposite = typeof (fieldOrFilter as any)._getFilters === "function";
        return build(
          [...predicates, (doc) => evalFilter(doc, fieldOrFilter)],
          hasCompositeFilter || isComposite,
          limitVal,
        );
      }
      return build(
        [...predicates, (doc) => evalClause(doc, String(fieldOrFilter), op!, val)],
        hasCompositeFilter,
        limitVal,
      );
    };
    q.orderBy = () => build(predicates, hasCompositeFilter, limitVal);
    q.limit = (n: number) => build(predicates, hasCompositeFilter, n);
    q.select = () => build(predicates, hasCompositeFilter, limitVal);
    q.count = () => ({
      get: async () => {
        if (hasCompositeFilter) {
          tracker.nativeCountCalls++;
          if (opts.nativeError) throw opts.nativeError;
        } else {
          tracker.branchCountCalls++;
          if (opts.branchError) throw opts.branchError;
        }
        const matched = allDocs.filter((doc) => predicates.every((p) => p(doc)));
        return { data: () => ({ count: matched.length }) };
      },
    });
    q.get = async () => {
      let matched = allDocs.filter((doc) => predicates.every((p) => p(doc)));
      if (limitVal !== undefined) matched = matched.slice(0, limitVal);
      return {
        docs: matched.map((data) => ({
          id: data.docId || data.id,
          ref: { path: `events/${data.docId || data.id}` },
          data: () => data,
        })),
        size: matched.length,
        empty: matched.length === 0,
      };
    };
    return q as Query;
  };

  return { query: build([], false), tracker };
}

describe("buildAndCountQuery — native Filter.or() exact counting & fallbacks", () => {
  const targetRes = "wKzPdeSnBJyI2SIKK9fo";
  const otherRes = "otherResidenceId";

  const eventDocs = [
    // Matches ONLY branch 1 (residenceId == targetRes)
    {
      docId: "e1",
      residenceId: targetRes,
      executionResidenceId: otherRes,
      status: "signed",
      dateTime: "2026-12-01T10:00:00.000Z",
    },
    // Matches ONLY branch 2 (executionResidenceId == targetRes)
    {
      docId: "e2",
      residenceId: otherRes,
      executionResidenceId: targetRes,
      status: "accepted",
      dateTime: "2026-12-02T10:00:00.000Z",
    },
    // Matches BOTH branch 1 AND branch 2 (must NOT be double-counted!)
    {
      docId: "e3",
      residenceId: targetRes,
      executionResidenceId: targetRes,
      status: "invoiced",
      dateTime: "2026-12-03T10:00:00.000Z",
    },
    // Matches BOTH branch 1 AND branch 2 again
    {
      docId: "e4",
      residenceId: targetRes,
      executionResidenceId: targetRes,
      status: "signed",
      dateTime: "2026-12-04T10:00:00.000Z",
    },
    // Excluded by status
    {
      docId: "e5",
      residenceId: targetRes,
      executionResidenceId: targetRes,
      status: "draft",
      dateTime: "2026-12-05T10:00:00.000Z",
    },
    // Excluded by dateTime
    {
      docId: "e6",
      residenceId: targetRes,
      executionResidenceId: targetRes,
      status: "signed",
      dateTime: "2026-11-01T10:00:00.000Z",
    },
  ];

  test("returns exact deduplicated count (isExact=true) for real-world OR + IN + inequality query", async () => {
    const { query, tracker } = makeFilterAwareQuery(eventDocs);

    const result = await buildAndCountQuery(query, {
      where: [
        ["status", "in", ["signed", "accepted", "invoiced"]],
        ["dateTime", ">=", "2026-11-30T23:00:00.000Z"],
      ],
      orWhere: [
        ["residenceId", "==", targetRes],
        ["executionResidenceId", "==", targetRes],
      ],
    });

    // Branch sum would have been 3 + 3 = 6; native Filter.or deduplicates e3 & e4 -> 4
    expect(result).toEqual({ count: 4, isExact: true });
    expect(tracker.nativeCountCalls).toBe(1);
    expect(tracker.branchCountCalls).toBe(0);
  });

  test("executePaginatedQuery with withTotal=true exposes exact totalCount and totalCountIsExact=true", async () => {
    const { query, tracker } = makeFilterAwareQuery(eventDocs);

    const page = await executePaginatedQuery<any>(query, {
      pageSize: 2,
      where: [
        ["status", "in", ["signed", "accepted", "invoiced"]],
        ["dateTime", ">=", "2026-11-30T23:00:00.000Z"],
      ],
      orWhere: [
        ["residenceId", "==", targetRes],
        ["executionResidenceId", "==", targetRes],
      ],
      orderBy: [{ field: "dateTime", direction: "asc" }],
      withTotal: true,
    });

    expect(page.data).toHaveLength(2);
    expect(page.totalCount).toBe(4);
    expect(page.totalCountIsExact).toBe(true);
    expect(tracker.nativeCountCalls).toBe(1);
    expect(tracker.branchCountCalls).toBe(0);
  });

  test("serializes valid Firestore StructuredQuery proto on real CollectionReference and CollectionGroup", async () => {
    const db = new Firestore({ projectId: "demo-query-count-proto" });
    const capturedProtos: any[] = [];
    const originalCount = Query.prototype.count;

    Query.prototype.count = function (this: Query) {
      const agg = originalCount.call(this);
      return {
        ...agg,
        get: async () => {
          capturedProtos.push((agg as any).toProto());
          return { data: () => ({ count: 42 }) };
        },
      } as any;
    };

    try {
      const opts = {
        where: [
          ["status", "in", ["signed", "accepted", "invoiced"]] as [string, any, any],
          ["dateTime", ">=", "2026-11-30T23:00:00.000Z"] as [string, any, any],
        ],
        orWhere: [
          ["residenceId", "==", targetRes] as [string, any, any],
          ["executionResidenceId", "==", targetRes] as [string, any, any],
        ],
      };

      const colRes = await buildAndCountQuery(db.collection("events"), opts);
      const grpRes = await buildAndCountQuery(db.collectionGroup("res_events"), opts);

      expect(colRes).toEqual({ count: 42, isExact: true });
      expect(grpRes).toEqual({ count: 42, isExact: true });
      expect(capturedProtos).toHaveLength(2);

      for (const proto of capturedProtos) {
        const whereProto =
          proto.structuredAggregationQuery.structuredQuery.where;
        expect(whereProto.compositeFilter.op).toBe("AND");
        const filters = whereProto.compositeFilter.filters;
        expect(filters).toHaveLength(3);
        expect(filters[0].fieldFilter.field.fieldPath).toBe("status");
        expect(filters[0].fieldFilter.op).toBe("IN");
        expect(filters[1].fieldFilter.field.fieldPath).toBe("dateTime");
        expect(filters[1].fieldFilter.op).toBe("GREATER_THAN_OR_EQUAL");
        expect(filters[2].compositeFilter.op).toBe("OR");
        expect(filters[2].compositeFilter.filters).toHaveLength(2);
        expect(filters[2].compositeFilter.filters[0].fieldFilter.field.fieldPath).toBe(
          "residenceId",
        );
        expect(filters[2].compositeFilter.filters[1].fieldFilter.field.fieldPath).toBe(
          "executionResidenceId",
        );
      }
    } finally {
      Query.prototype.count = originalCount;
    }
  });

  test("supports multi-clause orWhereGroups with nested Filter.and inside Filter.or", async () => {
    const { query, tracker } = makeFilterAwareQuery(eventDocs);

    const result = await buildAndCountQuery(query, {
      orWhereGroups: [
        [
          ["residenceId", "==", targetRes],
          ["status", "==", "signed"],
        ],
        [
          ["executionResidenceId", "==", targetRes],
          ["dateTime", ">=", "2026-12-03T00:00:00.000Z"],
        ],
      ],
    });

    // Branch 1: e1, e4, e6 (3); Branch 2: e3, e4, e5 (3); Union: e1, e3, e4, e5, e6 (5)
    expect(result).toEqual({ count: 5, isExact: true });
    expect(tracker.nativeCountCalls).toBe(1);
    expect(tracker.branchCountCalls).toBe(0);
  });

  test("single-branch orWhere runs as a single AND query with isExact=true", async () => {
    const legacy = makeFakeQuery(eventDocs);
    const legacyRes = await buildAndCountQuery(legacy, {
      where: [["status", "==", "signed"]],
      orWhere: [["residenceId", "==", targetRes]],
    });
    expect(legacyRes).toEqual({ count: 3, isExact: true });

    const { query, tracker } = makeFilterAwareQuery(eventDocs);
    const nativeRes = await buildAndCountQuery(query, {
      where: [["status", "==", "signed"]],
      orWhere: [["residenceId", "==", targetRes]],
    });
    expect(nativeRes).toEqual({ count: 3, isExact: true });
    expect(tracker.nativeCountCalls).toBe(0);
    expect(tracker.branchCountCalls).toBe(1);
  });

  test("skips Filter.or when DNF disjunctions exceed 30, uses it at exactly 30", async () => {
    const values16 = Array.from({ length: 16 }, (_, i) => `s${i}`);
    const { query: q32, tracker: t32 } = makeFilterAwareQuery(eventDocs);

    const overLimit = await buildAndCountQuery(q32, {
      where: [["status", "in", values16]],
      orWhere: [
        ["residenceId", "==", targetRes],
        ["executionResidenceId", "==", targetRes],
      ],
    });
    expect(overLimit.isExact).toBe(false);
    expect(t32.nativeCountCalls).toBe(0);
    expect(t32.branchCountCalls).toBe(2);

    // Boundary: 15 * 2 = 30 disjunctions (components = 30 * 2 = 60 <= 99) -> eligible
    const values15 = ["signed", ...Array.from({ length: 14 }, (_, i) => `s${i}`)];
    const { query: q30, tracker: t30 } = makeFilterAwareQuery(eventDocs);
    const atLimit = await buildAndCountQuery(q30, {
      where: [["status", "in", values15]],
      orWhere: [
        ["residenceId", "==", targetRes],
        ["executionResidenceId", "==", targetRes],
      ],
    });
    expect(atLimit).toEqual({ count: 3, isExact: true });
    expect(t30.nativeCountCalls).toBe(1);
    expect(t30.branchCountCalls).toBe(0);
  });

  test("skips Filter.or proactively for incompatible operators (not-in, multiple !=, multiple array-contains, split in > 30)", async () => {
    // not-in with OR
    const { query: qNotIn, tracker: tNotIn } = makeFilterAwareQuery(eventDocs);
    const rNotIn = await buildAndCountQuery(qNotIn, {
      where: [["status", "not-in", ["draft"]]],
      orWhere: [
        ["residenceId", "==", targetRes],
        ["executionResidenceId", "==", targetRes],
      ],
    });
    expect(rNotIn.isExact).toBe(false);
    expect(tNotIn.nativeCountCalls).toBe(0);
    expect(tNotIn.branchCountCalls).toBe(2);

    // Two != clauses across OR branches
    const { query: qNeq, tracker: tNeq } = makeFilterAwareQuery(eventDocs);
    const rNeq = await buildAndCountQuery(qNeq, {
      orWhere: [
        ["status", "!=", "draft"],
        ["residenceId", "!=", otherRes],
      ],
    });
    expect(rNeq.isExact).toBe(false);
    expect(tNeq.nativeCountCalls).toBe(0);
    expect(tNeq.branchCountCalls).toBe(2);

    // Two array-contains ops in same DNF branch
    const { query: qArr, tracker: tArr } = makeFilterAwareQuery([]);
    const rArr = await buildAndCountQuery(qArr, {
      where: [["tags", "array-contains", "a"]],
      orWhere: [
        ["tags", "array-contains", "b"],
        ["status", "==", "signed"],
      ],
    });
    expect(rArr.isExact).toBe(false);
    expect(tArr.nativeCountCalls).toBe(0);
    expect(tArr.branchCountCalls).toBe(2);

    // Split in (> 30 values) with OR
    const values35 = Array.from({ length: 35 }, (_, i) => `v${i}`);
    const { query: qSplit, tracker: tSplit } = makeFilterAwareQuery(eventDocs);
    const rSplit = await buildAndCountQuery(qSplit, {
      where: [["status", "in", values35]],
      orWhere: [
        ["residenceId", "==", targetRes],
        ["executionResidenceId", "==", targetRes],
      ],
    });
    expect(rSplit.isExact).toBe(false);
    expect(tSplit.nativeCountCalls).toBe(0);
    expect(tSplit.branchCountCalls).toBe(4);
  });

  test("falls back safely to branch counts on FAILED_PRECONDITION (9) and INVALID_ARGUMENT (3), invoking onNativeIndexError only on missing-index errors", async () => {
    const indexErr = Object.assign(new Error("The query requires an index"), {
      code: 9,
    });
    const { query: q9, tracker: t9 } = makeFilterAwareQuery(eventDocs, {
      nativeError: indexErr,
    });

    const capturedNativeErrors: unknown[] = [];
    const res9 = await buildAndCountQuery(
      q9,
      {
        where: [
          ["status", "in", ["signed", "accepted", "invoiced"]],
          ["dateTime", ">=", "2026-11-30T23:00:00.000Z"],
        ],
        orWhere: [
          ["residenceId", "==", targetRes],
          ["executionResidenceId", "==", targetRes],
        ],
      },
      (err) => capturedNativeErrors.push(err),
    );
    // Fallback sums branch counts: 3 + 3 = 6, isExact = false
    expect(res9).toEqual({ count: 6, isExact: false });
    expect(t9.nativeCountCalls).toBe(1);
    expect(t9.branchCountCalls).toBe(2);
    expect(capturedNativeErrors).toEqual([indexErr]);

    const invalidArgErr = Object.assign(new Error("Invalid disjunction"), {
      code: 3,
    });
    const { query: q3, tracker: t3 } = makeFilterAwareQuery(eventDocs, {
      nativeError: invalidArgErr,
    });
    const capturedInvalidArg: unknown[] = [];
    const res3 = await buildAndCountQuery(
      q3,
      {
        orWhere: [
          ["residenceId", "==", targetRes],
          ["executionResidenceId", "==", targetRes],
        ],
      },
      (err) => capturedInvalidArg.push(err),
    );
    expect(res3.isExact).toBe(false);
    expect(t3.nativeCountCalls).toBe(1);
    expect(t3.branchCountCalls).toBe(2);
    // INVALID_ARGUMENT is NOT a missing-index error -> callback must not fire
    expect(capturedInvalidArg).toEqual([]);
  });

  test("rethrows FAILED_PRECONDITION if branch fallback also misses an index (without firing onNativeIndexError)", async () => {
    const err = Object.assign(new Error("The query requires an index"), {
      code: 9,
    });
    const { query, tracker } = makeFilterAwareQuery(eventDocs, {
      nativeError: err,
      branchError: err,
    });

    const captured: unknown[] = [];
    await expect(
      buildAndCountQuery(
        query,
        {
          orWhere: [
            ["residenceId", "==", targetRes],
            ["executionResidenceId", "==", targetRes],
          ],
        },
        (e) => captured.push(e),
      ),
    ).rejects.toThrow("The query requires an index");
    expect(tracker.nativeCountCalls).toBe(1);
    expect(tracker.branchCountCalls).toBeGreaterThan(0);
    expect(captured).toEqual([]);
  });

  test("does NOT fallback on PERMISSION_DENIED (7) or UNAVAILABLE (14)", async () => {
    for (const code of [7, 14]) {
      const err = Object.assign(new Error(`Firestore error ${code}`), { code });
      const { query, tracker } = makeFilterAwareQuery(eventDocs, {
        nativeError: err,
      });

      await expect(
        buildAndCountQuery(query, {
          orWhere: [
            ["residenceId", "==", targetRes],
            ["executionResidenceId", "==", targetRes],
          ],
        }),
      ).rejects.toThrow(`Firestore error ${code}`);
      expect(tracker.nativeCountCalls).toBe(1);
      expect(tracker.branchCountCalls).toBe(0);
    }
  });

  test("pure AND split: IN > 30 stays isExact=true, array-contains-any > 30 returns isExact=false", async () => {
    const taggedDocs = [
      { docId: "t1", status: "v0", tags: ["v0", "v31"] }, // matches chunk 1 AND chunk 2 for array-contains-any
      { docId: "t2", status: "v31", tags: ["v31"] },
    ];
    const values35 = Array.from({ length: 35 }, (_, i) => `v${i}`);

    const { query: qIn } = makeFilterAwareQuery(taggedDocs);
    const resIn = await buildAndCountQuery(qIn, {
      where: [["status", "in", values35]],
    });
    expect(resIn).toEqual({ count: 2, isExact: true });

    const { query: qArrAny } = makeFilterAwareQuery(taggedDocs);
    const resArrAny = await buildAndCountQuery(qArrAny, {
      where: [["tags", "array-contains-any", values35]],
    });
    // t1 matched in both chunk 1 (v0) and chunk 2 (v31) -> counted as 3, marked isExact=false
    expect(resArrAny).toEqual({ count: 3, isExact: false });
  });
});

