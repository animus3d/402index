// Background-refreshed caches for whole-table stats (2026-12-01).
//
// better-sqlite3 is synchronous, so every full scan of the 365k-row services table blocks the
// single Node thread for its whole duration. On 2026-12-01 the homepage ran 17 such statements
// per request (~4-5s each time, ~10 requests a minute) and /api/v1/health took 13.6s on a cache
// miss; together they held the event loop 84% of the time and the edge returned 502s.
//
// A cache here is never filled from a request. A timer refreshes it shortly after listen and
// then every ttlMs; requests read whatever is cached (null before the first refresh finishes,
// and the route shows a placeholder). The compute function may be a generator that yields
// between statements: the background refresh hands the loop back to HTTP at every yield, so
// the longest stall is one statement instead of the whole computation.
//
// ttlMs = 0 turns the cache off: every read computes synchronously (the test suite does this so
// counts reflect rows inserted a moment earlier).

import { setImmediate as nextTurn } from 'node:timers/promises'
import { runJob } from '../util/diag.js'

const isIterator = (v) => v != null && typeof v.next === 'function' && typeof v[Symbol.iterator] === 'function'

/** Drive a compute result to completion without yielding (plain values pass through). */
export function runStepsSync(result) {
  if (!isIterator(result)) return result
  let step = result.next()
  while (!step.done) step = result.next()
  return step.value
}

/** Drive a compute result, giving the event loop a turn at every yield. */
export async function runStepsAsync(result) {
  if (!isIterator(result)) return result
  let step = result.next()
  while (!step.done) {
    await nextTurn()
    step = result.next()
  }
  return step.value
}

/** Parse a non-negative integer env var, falling back to dflt. */
export function ttlFromEnv(value, dflt) {
  const v = parseInt(value)
  return Number.isFinite(v) && v >= 0 ? v : dflt
}

const registry = new Set()

/**
 * @param {object} opts
 * @param {string} opts.name - label for logs and [diag] job context
 * @param {(database?: object) => any} opts.compute - returns the value, or a generator that yields between statements
 * @param {number} opts.ttlMs - refresh interval; 0 = no cache, compute on every read
 * @param {number} [opts.initialDelayMs] - delay after start() before the first refresh
 */
export function createStatsCache({ name, compute, ttlMs, initialDelayMs = 5_000 }) {
  let entry = null // { value, computedAt }
  let inFlight = null
  let timers = []

  const cache = {
    name,
    ttlMs,
    /** Cached entry, or null before the first refresh. With ttlMs = 0, computes now. */
    get(database) {
      if (ttlMs === 0) return { value: runStepsSync(compute(database)), computedAt: Date.now() }
      return entry
    },
    /** Cached entry or null; never computes, whatever ttlMs is. */
    peek() {
      return entry
    },
    /** Recompute in the background; concurrent callers share one run. Never rejects. */
    refresh(database) {
      if (inFlight) return inFlight
      const started = Date.now()
      inFlight = Promise.resolve()
        .then(() => runJob(`stats.${name}`, () => runStepsAsync(compute(database))))
        .then(value => {
          entry = { value, computedAt: Date.now() }
          const ms = Date.now() - started
          if (ms >= 2000) console.log(`[stats] ${name} refreshed in ${ms}ms`)
          return entry
        })
        .catch(err => {
          console.error(`[stats] ${name} refresh failed: ${err.message}`)
          return entry
        })
        .finally(() => { inFlight = null })
      return inFlight
    },
    /** First refresh after initialDelayMs, then every ttlMs. No-op when ttlMs = 0 or already started. */
    start({ delayMs = initialDelayMs } = {}) {
      if (ttlMs === 0 || timers.length) return false
      const first = setTimeout(() => cache.refresh(), delayMs)
      const every = setInterval(() => cache.refresh(), ttlMs)
      first.unref?.()
      every.unref?.()
      timers = [first, every]
      return true
    },
    stop() {
      for (const t of timers) { clearTimeout(t); clearInterval(t) }
      timers = []
    },
    /** Test-only: forget the cached value. */
    reset() {
      entry = null
    },
  }
  registry.add(cache)
  return cache
}

/** Call once after the HTTP server is listening. Staggers first refreshes a few seconds apart. */
export function startStatsCaches({ baseDelayMs = 5_000, staggerMs = 5_000 } = {}) {
  let i = 0
  for (const cache of registry) {
    if (cache.start({ delayMs: baseDelayMs + staggerMs * i })) i++
  }
}
