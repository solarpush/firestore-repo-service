import {
  type CollectionReference,
  FieldPath,
  type Firestore,
  type Query,
  type QueryDocumentSnapshot,
} from "firebase-admin/firestore";

/** Per-document failure surfaced by a system maintenance operation. */
export interface SystemBackfillFailure {
  path: string;
  error: Error;
}

/** Result returned by {@link SystemMethods.backfillKeys}. */
export interface SystemBackfillResult {
  /** Documents inspected. */
  scanned: number;
  /** Documents that actually needed (and received) a patch. */
  written: number;
  /** Documents skipped because every managed key was already present. */
  skipped: number;
  /** Per-document permanent failures (after retries). Empty on full success. */
  failures: SystemBackfillFailure[];
}

/** Options accepted by {@link SystemMethods.backfillKeys}. */
export interface SystemBackfillOptions {
  /**
   * Overwrite `createdKey` even when already present. Default `false` —
   * existing creation timestamps are preserved.
   */
  overwriteCreated?: boolean;
  /**
   * Set `updatedKey` to now when missing. Existing values are preserved.
   * Default `true`.
   */
  touchUpdated?: boolean;
  /**
   * Always rewrite `pathKey` from the document's live reference path, even if
   * a value is already stored. Default `false` — only filled when missing.
   */
  overwritePath?: boolean;
  /** Page size used to stream the collection. Default `300`. */
  pageSize?: number;
  /** Inspect and count only, without writing. Default `false`. */
  dryRun?: boolean;
  /** Called once per document that fails permanently (after retries). */
  onError?: (failure: SystemBackfillFailure) => void;
  /** Called once per document successfully patched. */
  onSuccess?: (path: string) => void;
  /** Max attempts per document for retryable errors. Default `5`. */
  maxAttempts?: number;
  /**
   * Flush BulkWriter after this many queued writes to keep memory bounded on
   * large collections. Default `500`.
   */
  flushThreshold?: number;
}

/** gRPC status codes that are safe to retry (matches BulkWriter defaults). */
const RETRYABLE_CODES = new Set([4, 8, 10, 13, 14]);
/** gRPC NOT_FOUND status code (document deleted between read and write). */
const NOT_FOUND_CODE = 5;
/** Max attempts for transient page read failures. */
const READ_MAX_ATTEMPTS = 3;
/** Base delay (ms) for exponential backoff on transient page read failures. */
const READ_RETRY_BASE_DELAY_MS = 100;
/** Default queued write threshold before flushing BulkWriter for backpressure. */
const DEFAULT_FLUSH_THRESHOLD = 500;

async function getPageWithRetry(pageQuery: Query) {
  let attempt = 0;
  for (;;) {
    attempt++;
    try {
      return await pageQuery.get();
    } catch (err: any) {
      const code = err?.code;
      const retryable = typeof code === "number" && RETRYABLE_CODES.has(code);
      if (!retryable || attempt >= READ_MAX_ATTEMPTS) {
        throw err;
      }
      const delayMs = READ_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export interface SystemMethods {
  backfillKeys: (
    options?: SystemBackfillOptions,
  ) => Promise<SystemBackfillResult>;
}

/**
 * Maintenance helpers that operate on the whole collection.
 *
 * `backfillKeys` streams every document and fills the auto-managed system
 * fields (`documentKey`, `pathKey`, `createdKey`, `updatedKey`) on legacy
 * documents that were written outside this package. It is idempotent and only
 * writes documents that are actually missing one of those fields, so it is safe
 * to run repeatedly. The live `doc.ref.path` is authoritative for `pathKey`,
 * which means subcollection / collectionGroup documents get the **full** nested
 * path — exactly what the CRUD/admin server handlers need to update or delete
 * them later.
 *
 * @param db - Firestore database instance
 * @param collectionRef - Collection or collectionGroup query to scan
 * @param documentKey - Field name used as document ID
 * @param pathKey - Optional field name storing the document path
 * @param createdKey - Optional field name for the creation timestamp
 * @param updatedKey - Optional field name for the update timestamp
 *
 * @example
 * ```typescript
 * // Backfill documentPath + createdAt/updatedAt on legacy docs.
 * const { scanned, written, failures } = await repos.residences.system.backfillKeys();
 *
 * // Preview without writing:
 * const preview = await repos.residences.system.backfillKeys({ dryRun: true });
 * ```
 */
export function createSystemMethods(
  db: Firestore,
  collectionRef: CollectionReference | Query,
  documentKey: string,
  pathKey?: string,
  createdKey?: string,
  updatedKey?: string,
): SystemMethods {
  const now = () => new Date();

  const backfillKeys = async (
    options: SystemBackfillOptions = {},
  ): Promise<SystemBackfillResult> => {
    const {
      overwriteCreated = false,
      touchUpdated = true,
      overwritePath = false,
      pageSize = 300,
      dryRun = false,
      maxAttempts = 5,
      flushThreshold = DEFAULT_FLUSH_THRESHOLD,
      onError,
      onSuccess,
    } = options;

    const effectiveFlushThreshold = Math.max(1, flushThreshold);
    const selectFields = Array.from(
      new Set(
        [documentKey, pathKey, createdKey, updatedKey].filter(
          (k): k is string => typeof k === "string" && k.length > 0,
        ),
      ),
    );

    const failures: SystemBackfillFailure[] = [];
    let scanned = 0;
    let written = 0;
    let skipped = 0;
    let queuedSinceFlush = 0;

    const bulkWriter = dryRun ? null : db.bulkWriter();
    try {
      if (bulkWriter) {
        bulkWriter.onWriteError((err: any) => {
          const code = err?.code as number | undefined;
          if (code === NOT_FOUND_CODE) {
            // Document was deleted between page read and BulkWriter execution;
            // count as skipped rather than failing or resurrecting it.
            skipped++;
            return false;
          }
          if (
            err.failedAttempts < maxAttempts &&
            code !== undefined &&
            RETRYABLE_CODES.has(code)
          ) {
            return true;
          }
          const failure: SystemBackfillFailure = {
            path: err?.documentRef?.path ?? "(unknown)",
            error: err as Error,
          };
          failures.push(failure);
          onError?.(failure);
          return false;
        });
        bulkWriter.onWriteResult((ref) => {
          written++;
          onSuccess?.(ref.path);
        });
      }

      // Stream the collection ordered by document id so pagination works for
      // both plain collections and collectionGroup queries.
      let cursor: QueryDocumentSnapshot | undefined;
      for (;;) {
        let pageQuery: Query = (collectionRef as Query).orderBy(
          FieldPath.documentId(),
        );
        if (selectFields.length > 0 && typeof pageQuery.select === "function") {
          pageQuery = pageQuery.select(...selectFields);
        }
        if (cursor) pageQuery = pageQuery.startAfter(cursor);
        pageQuery = pageQuery.limit(pageSize);

        const snapshot = await getPageWithRetry(pageQuery);
        if (snapshot.empty) break;

        for (const doc of snapshot.docs) {
          scanned++;
          const data = doc.data();
          const patch: Record<string, unknown> = {};

          if (
            documentKey &&
            (data[documentKey] == null || data[documentKey] === "")
          ) {
            patch[documentKey] = doc.id;
          }
          if (
            pathKey &&
            (overwritePath || data[pathKey] == null || data[pathKey] === "")
          ) {
            if (data[pathKey] !== doc.ref.path) patch[pathKey] = doc.ref.path;
          }
          if (createdKey && (overwriteCreated || data[createdKey] == null)) {
            patch[createdKey] = doc.createTime?.toDate?.() ?? now();
          }
          if (touchUpdated && updatedKey && data[updatedKey] == null) {
            patch[updatedKey] =
              doc.updateTime?.toDate?.() ??
              doc.createTime?.toDate?.() ??
              now();
          }

          if (Object.keys(patch).length === 0) {
            skipped++;
            continue;
          }

          if (bulkWriter) {
            // Use update() rather than set(..., { merge: true }) so documents
            // deleted between read and write are not resurrected as ghost docs.
            // Guard the returned promise so permanent failures (which still
            // reject even when onWriteError returns false) never trigger an
            // UnhandledPromiseRejection.
            void Promise.resolve(bulkWriter.update(doc.ref, patch)).catch(
              () => {},
            );
            queuedSinceFlush++;
            if (
              queuedSinceFlush >= effectiveFlushThreshold &&
              typeof bulkWriter.flush === "function"
            ) {
              await bulkWriter.flush();
              queuedSinceFlush = 0;
            }
          } else {
            written++;
          }
        }

        if (snapshot.size < pageSize) break;
        cursor = snapshot.docs[snapshot.docs.length - 1];
      }
    } finally {
      if (bulkWriter) await bulkWriter.close();
    }

    return { scanned, written, skipped, failures };
  };

  return { backfillKeys };
}
