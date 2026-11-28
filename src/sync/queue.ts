/**
 * Per-repo in-memory batch buffer.
 *
 * Accumulates {@link SyncEvent}s and flushes them in batches to a
 * {@link SqlAdapter}. On flush failure the events are re-published
 * to PubSub for retry (if a PubSub re-publisher is provided).
 */

import { SYNC_VERSION_COLUMN } from "./constants";
import type { SyncAdapter, SyncEvent } from "./types";

export interface SyncQueueOptions {
  /** Target adapter to flush data to */
  adapter: SyncAdapter;
  /** SQL table name or Search index UID */
  tableName: string;
  /** Primary key column/field name */
  primaryKey: string;
  /** Max rows per flush (default: 100) */
  batchSize?: number;
  /** Auto-flush interval in ms (default: 5_000). 0 = manual only. */
  flushIntervalMs?: number;
  /** Called on flush failure with the failed events. Typically re-publishes to PubSub. */
  onFlushError?: (events: SyncEvent[], error: unknown) => Promise<void>;
}

export interface SyncQueueErrorEntry {
  /** Monotonic error sequence number for this queue instance */
  seq: number;
  /** Error message string */
  message: string;
  /** Number of events in the failed batch */
  count: number;
  /** Epoch millis when the failure occurred */
  timestamp: number;
}

export interface SyncQueueStats {
  /** Total events successfully flushed to the adapter */
  flushedEvents: number;
  /** Total events whose flush failed */
  failedEvents: number;
  /** Total batches successfully flushed */
  flushedBatches: number;
  /** Total batches whose flush failed */
  failedBatches: number;
  /** Monotonic sequence counter of recorded flush errors */
  errorSeq: number;
  /** Recent flush error entries (capped ring buffer) */
  recentErrors: SyncQueueErrorEntry[];
}

export interface SyncQueueFlushReport {
  /** Events successfully flushed during this flush call */
  flushed: number;
  /** Events that failed during this flush call */
  failed: number;
  /** Error messages recorded during this flush call */
  errors: string[];
}

/**
 * In-memory buffer that batches sync events per-repo and flushes them
 * to a target adapter.
 */
export class SyncQueue {
  private static readonly MAX_RECENT_ERRORS = 50;

  private buffer: SyncEvent[] = [];
  private flushing = false;
  private lastFlushFailed = false;
  private flushPromise: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  private flushedEvents = 0;
  private failedEvents = 0;
  private flushedBatches = 0;
  private failedBatches = 0;
  private errorSeq = 0;
  private recentErrors: SyncQueueErrorEntry[] = [];

  private readonly adapter: SyncAdapter;
  private readonly tableName: string;
  private readonly primaryKey: string;
  private readonly batchSize: number;
  private readonly onFlushError?: SyncQueueOptions["onFlushError"];

  constructor(opts: SyncQueueOptions) {
    this.adapter = opts.adapter;
    this.tableName = opts.tableName;
    this.primaryKey = opts.primaryKey;
    this.batchSize = opts.batchSize ?? 100;
    this.onFlushError = opts.onFlushError;

    const interval = opts.flushIntervalMs ?? 5_000;
    if (interval > 0) {
      this.timer = setInterval(() => {
        void this.flush().catch((err) => {
          console.error(
            `[SyncQueue] Scheduled flush failed for ${this.tableName}:`,
            err,
          );
        });
      }, interval);
      // Allow the Node process to exit even if the timer is running
      if (typeof this.timer === "object" && "unref" in this.timer) {
        this.timer.unref();
      }
    }
  }

  /** Number of events waiting in the buffer. */
  get size(): number {
    return this.buffer.length;
  }

  /** Snapshot cumulative flush statistics for this queue. */
  getStats(): SyncQueueStats {
    return {
      flushedEvents: this.flushedEvents,
      failedEvents: this.failedEvents,
      flushedBatches: this.flushedBatches,
      failedBatches: this.failedBatches,
      errorSeq: this.errorSeq,
      recentErrors: this.recentErrors.map((e) => ({ ...e })),
    };
  }

  /** Push one or more events into the buffer. Triggers auto-flush if batchSize reached. */
  enqueue(...events: SyncEvent[]): void {
    this.buffer.push(...events);
    if (
      this.buffer.length >= this.batchSize &&
      !this.flushing &&
      !this.lastFlushFailed
    ) {
      void this._autoFlush().catch((err) => {
        console.error(
          `[SyncQueue] Auto-flush failed for ${this.tableName}:`,
          err,
        );
      });
    }
  }

  /**
   * Auto-flush full batches triggered by `enqueue()`.
   * Only drains complete batches of `batchSize` so events trickling in during
   * an async flush are not sent as tiny 1-2 row micro-batches.
   */
  private async _autoFlush(): Promise<void> {
    while (this.flushPromise) {
      await this.flushPromise;
    }
    if (this.buffer.length < this.batchSize || this.lastFlushFailed) return;

    this.flushing = true;
    this.flushPromise = this._drain(true).finally(() => {
      this.flushing = false;
      this.flushPromise = null;
    });
    await this.flushPromise;
  }

  /**
   * Flush all buffered events to the target adapter.
   * Upserts and deletes are batched separately.
   */
  async flush(): Promise<void> {
    while (this.flushPromise) {
      await this.flushPromise;
    }
    if (this.buffer.length === 0) return;

    this.flushing = true;
    this.flushPromise = this._drain(false).finally(() => {
      this.flushing = false;
      this.flushPromise = null;
    });
    await this.flushPromise;
  }

  /**
   * Flush all buffered events and return the delta of flushed/failed counts
   * and error messages recorded while draining.
   */
  async flushWithReport(): Promise<SyncQueueFlushReport> {
    const before = this.getStats();
    await this.flush();
    const after = this.getStats();
    return {
      flushed: after.flushedEvents - before.flushedEvents,
      failed: after.failedEvents - before.failedEvents,
      errors: after.recentErrors
        .filter((e) => e.seq > before.errorSeq)
        .map((e) => e.message),
    };
  }

  /**
   * Drain the buffer. When `fullBatchesOnly` is true, stops once fewer than
   * `batchSize` events remain so partial batches wait for explicit `flush()`
   * or the periodic timer.
   */
  private async _drain(fullBatchesOnly: boolean): Promise<void> {
    try {
      while (
        fullBatchesOnly
          ? this.buffer.length >= this.batchSize
          : this.buffer.length > 0
      ) {
        const progressed = await this._doFlush();
        if (!progressed) break;
      }
    } finally {
      this.flushing = false;
    }
  }

  /**
   * Flush a single batch (up to `batchSize` events) to the adapter.
   */
  private async _doFlush(): Promise<boolean> {
    // Drain the buffer atomically
    const batch = this.buffer.splice(0, this.batchSize);
    if (batch.length === 0) return false;

    try {
      const upsertsById = new Map<string, Record<string, unknown>>();
      const deleteIds: string[] = [];

      for (const evt of batch) {
        if (evt.operation === "DELETE") {
          deleteIds.push(evt.docId);
          // A delete supersedes any pending upsert in the same batch.
          upsertsById.delete(evt.docId);
        } else if (evt.data) {
          // Multiple updates to the same doc within a single batch:
          // Keep only the row with the highest __sync_version per docId.
          const existing = upsertsById.get(evt.docId);
          if (!existing) {
            upsertsById.set(evt.docId, evt.data);
          } else {
            const a = Number(existing[SYNC_VERSION_COLUMN] ?? 0);
            const b = Number(evt.data[SYNC_VERSION_COLUMN] ?? 0);
            if (b >= a) upsertsById.set(evt.docId, evt.data);
          }
        }
      }

      const upserts = Array.from(upsertsById.values());

      if (upserts.length > 0) {
        if (typeof this.adapter.upsert === "function") {
          await this.adapter.upsert(this.tableName, upserts, this.primaryKey);
        } else if (typeof (this.adapter as any).upsertRows === "function") {
          await (this.adapter as any).upsertRows(this.tableName, upserts, this.primaryKey);
        }
      }
      if (deleteIds.length > 0) {
        if (typeof this.adapter.delete === "function") {
          await this.adapter.delete(
            this.tableName,
            this.primaryKey,
            deleteIds,
          );
        } else if (typeof (this.adapter as any).deleteRows === "function") {
          await (this.adapter as any).deleteRows(
            this.tableName,
            this.primaryKey,
            deleteIds,
          );
        }
      }

      this.flushedEvents += batch.length;
      this.flushedBatches++;
      this.lastFlushFailed = false;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.failedEvents += batch.length;
      this.failedBatches++;
      this.errorSeq++;
      this.recentErrors.push({
        seq: this.errorSeq,
        message: msg,
        count: batch.length,
        timestamp: Date.now(),
      });
      if (this.recentErrors.length > SyncQueue.MAX_RECENT_ERRORS) {
        this.recentErrors.shift();
      }

      if (this.onFlushError) {
        await this.onFlushError(batch, err);
      } else {
        // Re-insert at the front so we retry next flush
        this.buffer.unshift(...batch);
        this.lastFlushFailed = true;
        console.error(`[SyncQueue] Flush failed for ${this.tableName}:`, err);
        return false;
      }
    }
    return true;
  }

  /** Stop the auto-flush timer and flush remaining events. */
  async shutdown(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
  }
}
