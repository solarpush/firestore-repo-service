/**
 * Tests for `system.backfillKeys` — fills auto-managed system fields
 * (documentKey, pathKey, createdKey, updatedKey) on legacy documents,
 * idempotently, safely using BulkWriter.update(), with backpressure,
 * projection, read retries, native timestamps, and zero unhandled rejections.
 */

import { describe, expect, test } from "bun:test";
import { createSystemMethods } from "../../src/methods/system";

interface FakeTimestamp {
  toDate: () => Date;
}

interface FakeDoc {
  id: string;
  ref: { path: string };
  data: () => Record<string, unknown>;
  createTime?: FakeTimestamp;
  updateTime?: FakeTimestamp;
}

function makeTimestamp(date: Date): FakeTimestamp {
  return { toDate: () => new Date(date.getTime()) };
}

function makeDoc(
  id: string,
  path: string,
  data: Record<string, unknown>,
  times?: { createTime?: Date; updateTime?: Date },
): FakeDoc {
  return {
    id,
    ref: { path },
    data: () => ({ ...data }),
    ...(times?.createTime
      ? { createTime: makeTimestamp(times.createTime) }
      : {}),
    ...(times?.updateTime
      ? { updateTime: makeTimestamp(times.updateTime) }
      : {}),
  };
}

interface CollectionStubOptions {
  /** Whether to expose `.select(...)` on the query stub. Default `true`. */
  withSelect?: boolean;
  /** Record arguments passed to each `.select(...)` call. */
  selectedFields?: string[][];
  /** Optional hook called before returning each page; can throw to simulate read failures. */
  onGet?: (info: { pageCall: number; offset: number; limit: number }) => void;
}

/** Query stub supporting orderBy().select().startAfter().limit().get(). */
function makeCollection(docs: FakeDoc[], opts: CollectionStubOptions = {}): any {
  const { withSelect = true, selectedFields, onGet } = opts;
  let pageCall = 0;

  const queryAt = (offset: number): any => {
    const q: any = {
      orderBy: () => queryAt(offset),
      startAfter: (cursor: FakeDoc) => {
        const idx = docs.findIndex((d) => d.id === cursor.id);
        return queryAt(idx + 1);
      },
      limit: (n: number) => ({
        get: async () => {
          pageCall++;
          onGet?.({ pageCall, offset, limit: n });
          const page = docs.slice(offset, offset + n);
          return { empty: page.length === 0, size: page.length, docs: page };
        },
      }),
    };
    if (withSelect) {
      q.select = (...fields: string[]) => {
        selectedFields?.push(fields);
        return queryAt(offset);
      };
    }
    return q;
  };
  return queryAt(0);
}

interface CapturedWrite {
  op: "update" | "set";
  path: string;
  data: Record<string, unknown>;
}

interface FakeBulkWriterPlan {
  /** Per-path error schedule: array of gRPC codes to fail with before succeeding (or always fail if `permanent: true`). */
  failByPath?: Record<string, { code: number; failCount?: number }>;
  /** Whether to expose `.flush()`. Default `true`. */
  withFlush?: boolean;
  /** Whether write methods return real Promises that reject on permanent error. Default `true`. */
  returnPromises?: boolean;
}

interface FakeDbTracker {
  writes: CapturedWrite[];
  flushCount: number;
  closeCount: number;
  setCallCount: number;
  db: any;
}

function makeDb(plan: FakeBulkWriterPlan = {}): FakeDbTracker {
  const {
    failByPath = {},
    withFlush = true,
    returnPromises = true,
  } = plan;

  const tracker: FakeDbTracker = {
    writes: [],
    flushCount: 0,
    closeCount: 0,
    setCallCount: 0,
    db: null,
  };

  tracker.db = {
    bulkWriter: () => {
      let onErr: ((err: any) => boolean) | null = null;
      let onOk: ((ref: any, res?: any) => void) | null = null;
      const pending: Array<{
        ref: { path: string };
        data: Record<string, unknown>;
        resolve?: (v: unknown) => void;
        reject?: (err: Error) => void;
      }> = [];

      const drain = async () => {
        const batch = pending.splice(0, pending.length);
        for (const item of batch) {
          const rule = failByPath[item.ref.path];
          if (!rule) {
            onOk?.(item.ref, { writeTime: new Date() });
            item.resolve?.({ writeTime: new Date() });
            continue;
          }

          const maxFails = rule.failCount ?? Number.POSITIVE_INFINITY;
          let failedAttempts = 0;
          let succeeded = false;
          let lastErr: any;

          while (true) {
            if (failedAttempts >= maxFails) {
              succeeded = true;
              break;
            }
            failedAttempts++;
            lastErr = Object.assign(
              new Error(`write error code=${rule.code} at ${item.ref.path}`),
              {
                documentRef: item.ref,
                code: rule.code,
                failedAttempts,
              },
            );
            const shouldRetry = onErr ? onErr(lastErr) : false;
            if (!shouldRetry || failedAttempts > 50) {
              break;
            }
          }

          if (succeeded) {
            onOk?.(item.ref, { writeTime: new Date() });
            item.resolve?.({ writeTime: new Date() });
          } else {
            // Mirrors real @google-cloud/firestore BulkWriter: rejects even when onWriteError returns false.
            item.reject?.(lastErr);
          }
        }
      };

      const writer: any = {
        onWriteError: (cb: (err: any) => boolean) => {
          onErr = cb;
        },
        onWriteResult: (cb: (ref: any, res?: any) => void) => {
          onOk = cb;
        },
        set: (ref: { path: string }, data: Record<string, unknown>) => {
          tracker.setCallCount++;
          tracker.writes.push({ op: "set", path: ref.path, data });
        },
        update: (ref: { path: string }, data: Record<string, unknown>) => {
          tracker.writes.push({ op: "update", path: ref.path, data });
          if (!returnPromises) {
            pending.push({ ref, data });
            return undefined;
          }
          return new Promise((resolve, reject) => {
            pending.push({ ref, data, resolve, reject });
          });
        },
        close: async () => {
          tracker.closeCount++;
          await drain();
        },
      };

      if (withFlush) {
        writer.flush = async () => {
          tracker.flushCount++;
          await drain();
        };
      }

      return writer;
    },
  };

  return tracker;
}

async function captureUnhandledRejections(fn: () => Promise<void>) {
  const unhandled: unknown[] = [];
  const handler = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", handler);
  try {
    await fn();
    await new Promise((resolve) => setTimeout(resolve, 25));
  } finally {
    process.off("unhandledRejection", handler);
  }
  return unhandled;
}

const KEYS = ["docId", "documentPath", "createdAt", "updatedAt"] as const;

describe("system.backfillKeys", () => {
  test("fills missing keys via update(), preserves existing createdAt, skips complete docs", async () => {
    const created = new Date("2020-01-01T00:00:00Z");
    const docs = [
      makeDoc("a", "col/a", {}),
      makeDoc("b", "col/b", {
        docId: "b",
        documentPath: "col/b",
        createdAt: created,
        updatedAt: created,
      }),
      makeDoc("c", "col/c", { createdAt: created }),
    ];
    const tracker = makeDb();
    const system = createSystemMethods(
      tracker.db,
      makeCollection(docs),
      ...KEYS,
    );

    const result = await system.backfillKeys();

    expect(result.scanned).toBe(3);
    expect(result.written).toBe(2);
    expect(result.skipped).toBe(1);
    expect(result.failures).toEqual([]);
    expect(tracker.setCallCount).toBe(0);
    expect(tracker.closeCount).toBe(1);

    const byPath = Object.fromEntries(
      tracker.writes.map((w) => [w.path, w.data]),
    );
    expect(Object.keys(byPath).sort()).toEqual(["col/a", "col/c"]);

    // Doc A — every managed field filled.
    expect(byPath["col/a"]).toMatchObject({ docId: "a", documentPath: "col/a" });
    expect(byPath["col/a"]!.createdAt).toBeInstanceOf(Date);
    expect(byPath["col/a"]!.updatedAt).toBeInstanceOf(Date);

    // Doc C — createdAt preserved (NOT in patch), the rest filled.
    expect(byPath["col/c"]).toMatchObject({ docId: "c", documentPath: "col/c" });
    expect(byPath["col/c"]!.updatedAt).toBeInstanceOf(Date);
    expect("createdAt" in byPath["col/c"]!).toBe(false);

    // Every write used update(), never set(..., { merge: true }).
    for (const w of tracker.writes) expect(w.op).toBe("update");
  });

  test("dryRun counts what would change without writing", async () => {
    const docs = [makeDoc("a", "col/a", {}), makeDoc("b", "col/b", {})];
    const tracker = makeDb();
    const system = createSystemMethods(
      tracker.db,
      makeCollection(docs),
      ...KEYS,
    );

    const result = await system.backfillKeys({ dryRun: true });

    expect(result.scanned).toBe(2);
    expect(result.written).toBe(2);
    expect(result.skipped).toBe(0);
    expect(tracker.writes).toEqual([]);
    expect(tracker.closeCount).toBe(0);
  });

  test("overwriteCreated uses doc.createTime when available and falls back to now() otherwise", async () => {
    const oldCreated = new Date("2020-01-01T00:00:00Z");
    const nativeCreateTime = new Date("2019-06-15T12:30:00Z");
    const docs = [
      makeDoc(
        "with-meta",
        "col/with-meta",
        {
          docId: "with-meta",
          documentPath: "col/with-meta",
          createdAt: oldCreated,
          updatedAt: oldCreated,
        },
        { createTime: nativeCreateTime },
      ),
      makeDoc("without-meta", "col/without-meta", {
        docId: "without-meta",
        documentPath: "col/without-meta",
        createdAt: oldCreated,
        updatedAt: oldCreated,
      }),
    ];
    const tracker = makeDb();
    const system = createSystemMethods(
      tracker.db,
      makeCollection(docs),
      ...KEYS,
    );

    const before = Date.now();
    const result = await system.backfillKeys({ overwriteCreated: true });
    const after = Date.now();

    expect(result.written).toBe(2);
    const byPath = Object.fromEntries(
      tracker.writes.map((w) => [w.path, w.data]),
    );
    expect(byPath["col/with-meta"]!.createdAt).toEqual(nativeCreateTime);
    const fallbackDate = byPath["col/without-meta"]!.createdAt as Date;
    expect(fallbackDate).toBeInstanceOf(Date);
    expect(fallbackDate.getTime()).toBeGreaterThanOrEqual(before);
    expect(fallbackDate.getTime()).toBeLessThanOrEqual(after);
  });

  test("uses native doc.createTime and doc.updateTime when filling missing timestamps", async () => {
    const tCreate = new Date("2021-03-10T08:00:00Z");
    const tUpdate = new Date("2022-07-20T16:45:00Z");
    const docs = [
      // Both createTime and updateTime present.
      makeDoc("both", "col/both", {}, { createTime: tCreate, updateTime: tUpdate }),
      // Only createTime present -> updatedKey falls back to createTime.
      makeDoc("create-only", "col/create-only", {}, { createTime: tCreate }),
      // Neither present -> both fall back to now().
      makeDoc("neither", "col/neither", {}),
    ];
    const tracker = makeDb();
    const system = createSystemMethods(
      tracker.db,
      makeCollection(docs),
      ...KEYS,
    );

    const before = Date.now();
    const result = await system.backfillKeys();
    const after = Date.now();

    expect(result.written).toBe(3);
    const byPath = Object.fromEntries(
      tracker.writes.map((w) => [w.path, w.data]),
    );

    expect(byPath["col/both"]!.createdAt).toEqual(tCreate);
    expect(byPath["col/both"]!.updatedAt).toEqual(tUpdate);

    expect(byPath["col/create-only"]!.createdAt).toEqual(tCreate);
    expect(byPath["col/create-only"]!.updatedAt).toEqual(tCreate);

    const fallbackCreated = byPath["col/neither"]!.createdAt as Date;
    const fallbackUpdated = byPath["col/neither"]!.updatedAt as Date;
    expect(fallbackCreated.getTime()).toBeGreaterThanOrEqual(before);
    expect(fallbackCreated.getTime()).toBeLessThanOrEqual(after);
    expect(fallbackUpdated.getTime()).toBeGreaterThanOrEqual(before);
    expect(fallbackUpdated.getTime()).toBeLessThanOrEqual(after);
  });

  test("repairs empty string '' on documentKey and pathKey", async () => {
    const ts = new Date("2023-01-01T00:00:00Z");
    const docs = [
      makeDoc("empty-both", "parent/p1/col/empty-both", {
        docId: "",
        documentPath: "",
        createdAt: ts,
        updatedAt: ts,
      }),
      makeDoc("empty-id", "col/empty-id", {
        docId: "",
        documentPath: "col/empty-id",
        createdAt: ts,
        updatedAt: ts,
      }),
      makeDoc("empty-path", "col/empty-path", {
        docId: "empty-path",
        documentPath: "",
        createdAt: ts,
        updatedAt: ts,
      }),
    ];
    const tracker = makeDb();
    const system = createSystemMethods(
      tracker.db,
      makeCollection(docs),
      ...KEYS,
    );

    const result = await system.backfillKeys();

    expect(result.scanned).toBe(3);
    expect(result.written).toBe(3);
    expect(result.skipped).toBe(0);

    const byPath = Object.fromEntries(
      tracker.writes.map((w) => [w.path, w.data]),
    );
    expect(byPath["parent/p1/col/empty-both"]).toEqual({
      docId: "empty-both",
      documentPath: "parent/p1/col/empty-both",
    });
    expect(byPath["col/empty-id"]).toEqual({ docId: "empty-id" });
    expect(byPath["col/empty-path"]).toEqual({
      documentPath: "col/empty-path",
    });
  });

  test("paginates across pages (pageSize smaller than collection)", async () => {
    const docs = [
      makeDoc("a", "col/a", {}),
      makeDoc("b", "col/b", {}),
      makeDoc("c", "col/c", {}),
    ];
    const tracker = makeDb();
    const system = createSystemMethods(
      tracker.db,
      makeCollection(docs),
      ...KEYS,
    );

    const result = await system.backfillKeys({ pageSize: 1 });

    expect(result.scanned).toBe(3);
    expect(result.written).toBe(3);
    expect(tracker.writes.map((w) => w.path).sort()).toEqual([
      "col/a",
      "col/b",
      "col/c",
    ]);
  });

  test("NOT_FOUND (code 5) counts as skipped, permanent failures keep written accurate, and zero unhandledRejection", async () => {
    const ts = new Date("2022-01-01T00:00:00Z");
    const docs = [
      // Complete doc -> skipped in scan loop
      makeDoc("complete", "col/complete", {
        docId: "complete",
        documentPath: "col/complete",
        createdAt: ts,
        updatedAt: ts,
      }),
      // Needs update, succeeds
      makeDoc("ok", "col/ok", {}),
      // Deleted mid-backfill -> BulkWriter returns NOT_FOUND (code 5)
      makeDoc("deleted", "col/deleted", {}),
      // Fails permanently with PERMISSION_DENIED (code 7)
      makeDoc("denied", "col/denied", {}),
      // Transient UNAVAILABLE (code 14) twice, succeeds on 3rd attempt
      makeDoc("flaky-ok", "col/flaky-ok", {}),
      // Transient UNAVAILABLE (code 14) exceeds maxAttempts -> permanent failure
      makeDoc("flaky-fail", "col/flaky-fail", {}),
    ];

    const tracker = makeDb({
      failByPath: {
        "col/deleted": { code: 5 },
        "col/denied": { code: 7 },
        "col/flaky-ok": { code: 14, failCount: 2 },
        "col/flaky-fail": { code: 14 },
      },
      returnPromises: true,
    });
    const system = createSystemMethods(
      tracker.db,
      makeCollection(docs),
      ...KEYS,
    );

    const successes: string[] = [];
    const errors: string[] = [];

    const unhandled = await captureUnhandledRejections(async () => {
      const result = await system.backfillKeys({
        maxAttempts: 3,
        onSuccess: (p) => successes.push(p),
        onError: (f) => errors.push(f.path),
      });

      expect(result.scanned).toBe(6);
      // Only "col/ok" and "col/flaky-ok" actually committed!
      expect(result.written).toBe(2);
      // "col/complete" + "col/deleted" (NOT_FOUND)
      expect(result.skipped).toBe(2);
      expect(result.failures.map((f) => f.path).sort()).toEqual([
        "col/denied",
        "col/flaky-fail",
      ]);
      expect(successes.sort()).toEqual(["col/flaky-ok", "col/ok"]);
      expect(errors.sort()).toEqual(["col/denied", "col/flaky-fail"]);
      expect(tracker.setCallCount).toBe(0);
    });

    expect(unhandled).toEqual([]);
  });

  test("supports lightweight bulkWriter mocks returning undefined without flush()", async () => {
    const docs = [makeDoc("a", "col/a", {})];
    const tracker = makeDb({ withFlush: false, returnPromises: false });
    const system = createSystemMethods(
      tracker.db,
      makeCollection(docs, { withSelect: false }),
      ...KEYS,
    );

    const result = await system.backfillKeys();

    expect(result.scanned).toBe(1);
    expect(result.written).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.failures).toEqual([]);
  });

  test("backpressure calls flush() periodically on large collections (default threshold 500)", async () => {
    const docs = Array.from({ length: 1050 }, (_, i) =>
      makeDoc(`doc-${String(i).padStart(4, "0")}`, `col/doc-${i}`, {}),
    );
    const tracker = makeDb();
    const system = createSystemMethods(
      tracker.db,
      makeCollection(docs),
      ...KEYS,
    );

    const result = await system.backfillKeys({ pageSize: 300 });

    expect(result.scanned).toBe(1050);
    expect(result.written).toBe(1050);
    expect(result.skipped).toBe(0);
    // Flushed at 500 and 1000, remaining 50 drained on close().
    expect(tracker.flushCount).toBe(2);
    expect(tracker.closeCount).toBe(1);
  });

  test("calls bulkWriter.close() in finally even when pageQuery.get() throws mid-scan", async () => {
    const docs = [
      makeDoc("a", "col/a", {}),
      makeDoc("b", "col/b", {}),
    ];
    const tracker = makeDb();
    const col = makeCollection(docs, {
      onGet: ({ pageCall }) => {
        if (pageCall === 2) {
          throw Object.assign(new Error("permission denied"), { code: 7 });
        }
      },
    });
    const system = createSystemMethods(tracker.db, col, ...KEYS);

    await expect(system.backfillKeys({ pageSize: 1 })).rejects.toThrow(
      /permission denied/,
    );
    // Page 1's write was enqueued and bulkWriter was still closed in finally.
    expect(tracker.writes).toHaveLength(1);
    expect(tracker.closeCount).toBe(1);
  });

  test("applies .select() with only the configured system keys", async () => {
    const docs = [makeDoc("a", "col/a", {})];

    // All 4 keys configured.
    const selectedAll: string[][] = [];
    const tracker1 = makeDb();
    const sysAll = createSystemMethods(
      tracker1.db,
      makeCollection(docs, { selectedFields: selectedAll }),
      "docId",
      "documentPath",
      "createdAt",
      "updatedAt",
    );
    await sysAll.backfillKeys();
    expect(selectedAll).toEqual([
      ["docId", "documentPath", "createdAt", "updatedAt"],
    ]);

    // Subset of keys configured (no pathKey, no updatedKey).
    const selectedSubset: string[][] = [];
    const tracker2 = makeDb();
    const sysSubset = createSystemMethods(
      tracker2.db,
      makeCollection(docs, { selectedFields: selectedSubset }),
      "docId",
      undefined,
      "createdAt",
      undefined,
    );
    await sysSubset.backfillKeys();
    expect(selectedSubset).toEqual([["docId", "createdAt"]]);

    // No keys configured -> .select() must not be called.
    const selectedNone: string[][] = [];
    const tracker3 = makeDb();
    const sysNone = createSystemMethods(
      tracker3.db,
      makeCollection(docs, { selectedFields: selectedNone }),
      "",
    );
    await sysNone.backfillKeys();
    expect(selectedNone).toEqual([]);
  });

  test("retries transient pageQuery.get() errors and succeeds when Firestore recovers", async () => {
    const docs = [makeDoc("a", "col/a", {}), makeDoc("b", "col/b", {})];
    const tracker = makeDb();
    let getAttempts = 0;

    const col = makeCollection(docs, {
      onGet: () => {
        getAttempts++;
        if (getAttempts === 1) {
          throw Object.assign(new Error("unavailable"), { code: 14 });
        }
        if (getAttempts === 2) {
          throw Object.assign(new Error("deadline exceeded"), { code: 4 });
        }
      },
    });
    const system = createSystemMethods(tracker.db, col, ...KEYS);

    const result = await system.backfillKeys();

    expect(getAttempts).toBe(3);
    expect(result.scanned).toBe(2);
    expect(result.written).toBe(2);
    expect(tracker.closeCount).toBe(1);
  });

  test("stops retrying pageQuery.get() after 3 transient attempts and still closes bulkWriter", async () => {
    const docs = [makeDoc("a", "col/a", {})];
    const tracker = makeDb();
    let getAttempts = 0;

    const col = makeCollection(docs, {
      onGet: () => {
        getAttempts++;
        throw Object.assign(new Error("service unavailable"), { code: 14 });
      },
    });
    const system = createSystemMethods(tracker.db, col, ...KEYS);

    await expect(system.backfillKeys()).rejects.toThrow(/service unavailable/);
    expect(getAttempts).toBe(3);
    expect(tracker.closeCount).toBe(1);
  });

  test("does not retry non-retryable pageQuery.get() errors", async () => {
    const docs = [makeDoc("a", "col/a", {})];
    const tracker = makeDb();
    let getAttempts = 0;

    const col = makeCollection(docs, {
      onGet: () => {
        getAttempts++;
        throw Object.assign(new Error("invalid argument"), { code: 3 });
      },
    });
    const system = createSystemMethods(tracker.db, col, ...KEYS);

    await expect(system.backfillKeys()).rejects.toThrow(/invalid argument/);
    expect(getAttempts).toBe(1);
    expect(tracker.closeCount).toBe(1);
  });
});
