/**
 * Regression tests for #10 — bulk operations surface partial failures via
 * onWriteError/onWriteResult instead of failing silently, and never trigger
 * UnhandledPromiseRejection when BulkWriter operation promises reject.
 */

import { describe, test, expect } from "bun:test";
import { createBulkMethods } from "../../src/methods/bulk";

/** A lightweight fake BulkWriter whose write methods return undefined. */
function makeFakeDb(failPaths: Set<string>, code = 7 /* PERMISSION_DENIED */) {
  const ops: Array<{ ref: any }> = [];
  let onErr: ((e: any) => boolean) | null = null;
  let onOk: ((ref: any) => void) | null = null;

  const writer = {
    onWriteError(cb: (e: any) => boolean) {
      onErr = cb;
    },
    onWriteResult(cb: (ref: any) => void) {
      onOk = cb;
    },
    set(ref: any) {
      ops.push({ ref });
    },
    update(ref: any) {
      ops.push({ ref });
    },
    delete(ref: any) {
      ops.push({ ref });
    },
    async close() {
      for (const { ref } of ops) {
        if (failPaths.has(ref.path)) {
          // Drive the retry protocol until the lib gives up.
          let failedAttempts = 0;
          let retry = true;
          while (retry) {
            failedAttempts++;
            retry = onErr
              ? onErr({
                  documentRef: ref,
                  code,
                  failedAttempts,
                  message: "denied",
                })
              : false;
            if (failedAttempts > 50) break; // safety
          }
        } else {
          onOk?.(ref);
        }
      }
    },
  };
  const db = { bulkWriter: () => writer } as any;
  return db;
}

/**
 * A realistic fake BulkWriter matching `@google-cloud/firestore`: every
 * set/update/delete returns a Promise that REJECTS on permanent failure even
 * when `onWriteError` returns `false`.
 */
function makeRejectingPromiseDb(
  failPaths: Set<string>,
  code = 7 /* PERMISSION_DENIED */,
) {
  const ops: Array<{
    ref: any;
    resolve: (v: unknown) => void;
    reject: (err: Error) => void;
  }> = [];
  let onErr: ((e: any) => boolean) | null = null;
  let onOk: ((ref: any) => void) | null = null;

  const enqueue = (ref: any) =>
    new Promise((resolve, reject) => {
      ops.push({ ref, resolve, reject });
    });

  const writer = {
    onWriteError(cb: (e: any) => boolean) {
      onErr = cb;
    },
    onWriteResult(cb: (ref: any) => void) {
      onOk = cb;
    },
    set(ref: any) {
      return enqueue(ref);
    },
    update(ref: any) {
      return enqueue(ref);
    },
    delete(ref: any) {
      return enqueue(ref);
    },
    async close() {
      for (const { ref, resolve, reject } of ops) {
        if (failPaths.has(ref.path)) {
          let failedAttempts = 0;
          let retry = true;
          let lastErr: any;
          while (retry) {
            failedAttempts++;
            lastErr = Object.assign(new Error("permanent failure"), {
              documentRef: ref,
              code,
              failedAttempts,
            });
            retry = onErr ? onErr(lastErr) : false;
            if (failedAttempts > 50) break;
          }
          // Real BulkWriter still rejects the per-op promise after onWriteError returns false.
          reject(lastErr);
        } else {
          onOk?.(ref);
          resolve({ writeTime: new Date() });
        }
      }
    },
  };

  return { bulkWriter: () => writer } as any;
}

async function captureUnhandledRejections(fn: () => Promise<void>) {
  const unhandled: unknown[] = [];
  const handler = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", handler);
  try {
    await fn();
    // Flush microtasks + macrotask turn so any unhandled rejection fires.
    await new Promise((resolve) => setTimeout(resolve, 25));
  } finally {
    process.off("unhandledRejection", handler);
  }
  return unhandled;
}

const ref = (path: string) => ({ path }) as any;

describe("#10 bulk partial-failure observability", () => {
  test("collects failures and reports successes via callbacks", async () => {
    const db = makeFakeDb(new Set(["users/u2"]));
    const bulk = createBulkMethods(db);
    const successes: string[] = [];
    const failures: string[] = [];

    const res = await bulk.set(
      [
        { docRef: ref("users/u1"), data: { a: 1 } },
        { docRef: ref("users/u2"), data: { a: 2 } },
        { docRef: ref("users/u3"), data: { a: 3 } },
      ],
      {
        onSuccess: (r: any) => successes.push(r.path),
        onError: ({ ref: r }) => failures.push(r.path),
      },
    );

    expect(successes.sort()).toEqual(["users/u1", "users/u3"]);
    expect(failures).toEqual(["users/u2"]);
    expect(res.failures.map((f) => f.ref.path)).toEqual(["users/u2"]);
  });

  test("throws when a failure occurs and no onError handler is provided", async () => {
    const db = makeFakeDb(new Set(["users/u1"]));
    const bulk = createBulkMethods(db);
    await expect(
      bulk.set([{ docRef: ref("users/u1"), data: { a: 1 } }]),
    ).rejects.toThrow(/bulk operation failed/);
  });

  test("retryable errors are retried up to maxAttempts", async () => {
    // code 14 = UNAVAILABLE (retryable); lib retries until failedAttempts >= maxAttempts.
    const db = makeFakeDb(new Set(["users/u1"]), 14);
    const bulk = createBulkMethods(db);
    const res = await bulk.set(
      [{ docRef: ref("users/u1"), data: { a: 1 } }],
      { maxAttempts: 3, onError: () => {} },
    );
    expect(res.failures).toHaveLength(1);
  });

  test("full success returns empty failures and does not throw", async () => {
    const db = makeFakeDb(new Set());
    const bulk = createBulkMethods(db);
    const res = await bulk.delete([ref("users/u1"), ref("users/u2")]);
    expect(res.failures).toEqual([]);
  });

  test("bulk.set/update/delete produce zero unhandledRejection when BulkWriter promises reject (with onError)", async () => {
    const unhandled = await captureUnhandledRejections(async () => {
      const setBulk = createBulkMethods(
        makeRejectingPromiseDb(new Set(["users/u2"])),
      );
      const setRes = await setBulk.set(
        [
          { docRef: ref("users/u1"), data: { a: 1 } },
          { docRef: ref("users/u2"), data: { a: 2 } },
        ],
        { onError: () => {} },
      );
      expect(setRes.failures.map((f) => f.ref.path)).toEqual(["users/u2"]);

      const updBulk = createBulkMethods(
        makeRejectingPromiseDb(new Set(["users/u2"])),
      );
      const updRes = await updBulk.update(
        [
          { docRef: ref("users/u1"), data: { a: 1 } },
          { docRef: ref("users/u2"), data: { a: 2 } },
        ],
        { onError: () => {} },
      );
      expect(updRes.failures.map((f) => f.ref.path)).toEqual(["users/u2"]);

      const delBulk = createBulkMethods(
        makeRejectingPromiseDb(new Set(["users/u2"])),
      );
      const delRes = await delBulk.delete([ref("users/u1"), ref("users/u2")], {
        onError: () => {},
      });
      expect(delRes.failures.map((f) => f.ref.path)).toEqual(["users/u2"]);
    });

    expect(unhandled).toEqual([]);
  });

  test("bulk.set/update/delete produce zero unhandledRejection when failing loud without onError", async () => {
    const unhandled = await captureUnhandledRejections(async () => {
      const setBulk = createBulkMethods(
        makeRejectingPromiseDb(new Set(["users/u1"])),
      );
      await expect(
        setBulk.set([{ docRef: ref("users/u1"), data: { a: 1 } }]),
      ).rejects.toThrow(/bulk operation failed/);

      const updBulk = createBulkMethods(
        makeRejectingPromiseDb(new Set(["users/u1"])),
      );
      await expect(
        updBulk.update([{ docRef: ref("users/u1"), data: { a: 1 } }]),
      ).rejects.toThrow(/bulk operation failed/);

      const delBulk = createBulkMethods(
        makeRejectingPromiseDb(new Set(["users/u1"])),
      );
      await expect(delBulk.delete([ref("users/u1")])).rejects.toThrow(
        /bulk operation failed/,
      );
    });

    expect(unhandled).toEqual([]);
  });

  test("closes BulkWriter in finally even when an op throws synchronously", async () => {
    let closed = false;
    const db = {
      bulkWriter: () => ({
        onWriteError: () => {},
        onWriteResult: () => {},
        set: () => {
          throw new Error("invalid document payload");
        },
        close: async () => {
          closed = true;
        },
      }),
    } as any;

    const bulk = createBulkMethods(db);
    await expect(
      bulk.set([{ docRef: ref("users/u1"), data: { a: 1 } }]),
    ).rejects.toThrow(/invalid document payload/);
    expect(closed).toBe(true);
  });
});
