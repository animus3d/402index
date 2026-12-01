// Batched aggregator writes (2026-12-01 event-loop stalls).
//
// better-sqlite3 is synchronous and the production volume runs journal_mode=DELETE, so every
// autocommit statement pays an fsync (~40-60ms on Railway). Aggregators used to upsert row by
// row: poll.mpp held the loop for 169s after boot (4,259 commits), poll.bazaar for 11-15s per
// page. Here a unit of work (a page, or a chunk of rows) runs inside one transaction, which is
// one commit, and the loop is handed back to HTTP between chunks.
//
// Row-level semantics are unchanged. Callers keep their own per-row try/catch inside `handle`.
// Each row writes with a single statement, and SQLite rolls back only the failing statement on
// an ordinary error (constraint, RAISE(ABORT), bad bind), so a bad row is still logged and
// skipped while the rest of the chunk commits. The exception is an error that makes SQLite
// abort the whole transaction (SQLITE_FULL, SQLITE_IOERR, SQLITE_NOMEM): writeChunk notices
// that the transaction is gone, stops the chunk instead of autocommitting the remaining rows,
// and reports the chunk as failed.

export const WRITE_BATCH_SIZE = 100

/** Let pending I/O (HTTP requests) run before the next chunk. */
export function yieldToEventLoop() {
  return new Promise(resolve => setImmediate(resolve))
}

/**
 * Run `handle(item)` for every item of `chunk` inside one transaction.
 * Returns true if the chunk committed, false if the transaction failed (logged with `label`).
 */
export function writeChunk(db, chunk, handle, { label = 'batch' } = {}) {
  try {
    db.transaction(() => {
      for (const item of chunk) {
        handle(item)
        if (!db.inTransaction) {
          throw new Error('SQLite aborted the transaction')
        }
      }
    })()
    return true
  } catch (err) {
    console.error(`[${label}] Batch write of ${chunk.length} rows failed, rolled back: ${err.message}`)
    return false
  }
}

/**
 * Write `items` in chunks of `batchSize`, one transaction per chunk, yielding to the event loop
 * between chunks. `handle` must be synchronous (a transaction cannot span an await).
 *
 * @returns {Promise<{ batches: number, failedBatches: number }>}
 */
export async function writeInBatches(db, items, handle, { batchSize = WRITE_BATCH_SIZE, label = 'batch' } = {}) {
  let batches = 0
  let failedBatches = 0
  for (let i = 0; i < items.length; i += batchSize) {
    if (i > 0) await yieldToEventLoop()
    batches++
    if (!writeChunk(db, items.slice(i, i + batchSize), handle, { label })) failedBatches++
  }
  return { batches, failedBatches }
}
