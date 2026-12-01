import { Router } from 'express'
import db, { getVecIndexStats, SQLITE_VEC_AVAILABLE } from '../../db.js'
import { extractHostname } from '../../services/url-normalize.js'
import { getSnapshots } from '../../services/daily-snapshot.js'
import { getQueueDepth, getCircuitState, getQueryEmbeddingCacheStats } from '../../services/embeddings.js'
import { LISTED, countQuarantined } from '../../services/visibility.js'
import { bazaarDrift } from '../../aggregators/bazaar-presence.js'
import { createStatsCache, runStepsSync, ttlFromEnv } from '../../services/stats-cache.js'

const router = Router()

/**
 * The DB half of /api/v1/health is ~15 full scans of the services table (365k rows on
 * 2026-12-01) plus a COUNT(*) over the vec index (5.1s alone); a cache miss took 13.6s of
 * synchronous better-sqlite3 work, blocking all other HTTP on the single Node thread. The
 * counts move slowly, so a background timer computes them (src/services/stats-cache.js) and
 * requests only ever read the cached copy; the embedding/circuit fields below stay live.
 * HEALTH_CACHE_TTL_MS sets the refresh interval (default 5 min). 0 disables the cache and
 * computes per request (the test suite does, so counts reflect inserts).
 * stats_computed_at says when the counts were taken (null until the first refresh lands).
 */
const HEALTH_CACHE_TTL_MS = ttlFromEnv(process.env.HEALTH_CACHE_TTL_MS, 5 * 60_000)

export const healthStatsCache = createStatsCache({
  name: 'health',
  compute: (database = db) => computeHealthStats(database),
  ttlMs: HEALTH_CACHE_TTL_MS,
  initialDelayMs: 10_000,
})

/** Same fields as computeHealthStats, all unknown: served until the first refresh lands. */
function pendingHealthStats() {
  return {
    total_endpoints: null,
    distinct_services: null,
    distinct_providers_raw: null,
    distinct_providers: null,
    excluded_templates: null,
    excluded_demos: null,
    excluded_quarantined: null,
    excluded_retired: null,
    bazaar: { upstream_total: null, upstream_missing: null, last_complete_pass: null, last_complete_pass_at: null },
    by_protocol: {},
    by_health: {},
    by_source: {},
    last_bazaar_sync: null,
    last_satring_sync: null,
    last_l402apps_sync: null,
    last_mpp_sync: null,
    last_health_check_run: null,
    vec_available: SQLITE_VEC_AVAILABLE,
    vec_embeddings: null,
    vec_indexed: null,
    stats_computed_at: null,
  }
}

/** The DB stats for /api/v1/health. Never computes in the request path unless ttlMs = 0. */
export function getHealthStats(database = db, { ttlMs = HEALTH_CACHE_TTL_MS } = {}) {
  if (ttlMs === 0) {
    return { ...runStepsSync(computeHealthStats(database)), stats_computed_at: new Date().toISOString() }
  }
  const entry = healthStatsCache.peek()
  if (!entry) return pendingHealthStats()
  return { ...entry.value, stats_computed_at: new Date(entry.computedAt).toISOString() }
}

export function resetHealthStatsCache() {
  healthStatsCache.reset()
}

// Rowids per statement in the chunked hostname scan: bounds each statement's run time.
const SCAN_CHUNK_ROWS = 20_000

/**
 * A generator: yields between statements so the background refresh gives HTTP a turn after
 * each one. Drive it with runStepsSync / runStepsAsync (src/services/stats-cache.js).
 */
export function* computeHealthStats(db, { chunkRows = SCAN_CHUNK_ROWS } = {}) {
  const ACTIVE_FILTER = `WHERE ${LISTED}`

  const total = db.prepare(`SELECT COUNT(*) as c FROM services ${ACTIVE_FILTER}`).get().c
  yield

  const byProtocol = {}
  db.prepare(`SELECT protocol, COUNT(*) as c FROM services ${ACTIVE_FILTER} GROUP BY protocol`).all()
    .forEach(r => { byProtocol[r.protocol] = r.c })
  yield

  const byHealth = {}
  db.prepare(`SELECT health_status, COUNT(*) as c FROM services ${ACTIVE_FILTER} GROUP BY health_status`).all()
    .forEach(r => { byHealth[r.health_status] = r.c })
  yield

  const bySource = {}
  db.prepare(`SELECT source, COUNT(*) as c FROM services ${ACTIVE_FILTER} GROUP BY source`).all()
    .forEach(r => { bySource[r.source] = r.c })
  yield

  // Distinct services (by hostname) and providers — computed in JS since SQLite
  // lacks a reliable URL hostname extractor. Hostname = provider key.
  // Scanned in rowid ranges (one bounded statement each) rather than one .all() of every row.
  const hostnameSets = { total: new Set(), L402: new Set(), x402: new Set(), MPP: new Set() }
  const rawProviders = { total: new Set(), L402: new Set(), x402: new Set(), MPP: new Set() }
  const filteredProviders = { total: new Set(), L402: new Set(), x402: new Set(), MPP: new Set() }

  const bounds = db.prepare('SELECT MIN(rowid) AS lo, MAX(rowid) AS hi FROM services').get()
  const chunk = db.prepare(
    `SELECT url, protocol, is_template, is_demo FROM services NOT INDEXED WHERE rowid > ? AND rowid <= ? AND ${LISTED}`
  )
  for (let from = (bounds?.lo ?? 1) - 1; bounds?.hi != null && from < bounds.hi; from += chunkRows) {
    for (const svc of chunk.all(from, from + chunkRows)) {
      const host = extractHostname(svc.url)
      hostnameSets.total.add(host)
      hostnameSets[svc.protocol]?.add(host)

      rawProviders.total.add(host)
      rawProviders[svc.protocol]?.add(host)

      if (!svc.is_template && !svc.is_demo) {
        filteredProviders.total.add(host)
        filteredProviders[svc.protocol]?.add(host)
      }
    }
    yield
  }

  const excludedTemplates = db.prepare('SELECT COUNT(*) as c FROM services WHERE is_template = 1').get().c
  yield
  const excludedDemos = db.prepare('SELECT COUNT(*) as c FROM services WHERE is_demo = 1').get().c
  yield
  const excludedQuarantined = countQuarantined(db)
  yield
  const drift = bazaarDrift(db)
  yield

  const lastBazaarSync = db.prepare(
    "SELECT MAX(updated_at) as t FROM services WHERE source = 'bazaar'"
  ).get()?.t || null
  yield

  const lastSatringSync = db.prepare(
    "SELECT MAX(updated_at) as t FROM services WHERE source = 'satring'"
  ).get()?.t || null
  yield

  const lastL402AppsSync = db.prepare(
    "SELECT MAX(updated_at) as t FROM services WHERE source LIKE '%l402apps%'"
  ).get()?.t || null
  yield

  const lastMppSync = db.prepare(
    "SELECT MAX(updated_at) as t FROM services WHERE source = 'mpp'"
  ).get()?.t || null
  yield

  const lastHealthCheck = db.prepare(
    'SELECT MAX(checked_at) as t FROM health_checks'
  ).get()?.t || null
  yield

  // COUNT(*) over the vec index (5.1s on 2026-12-01): background only, its own step.
  const vecStats = getVecIndexStats(db)

  return {
    total_endpoints: total,
    distinct_services: hostnameSets.total.size,
    distinct_providers_raw: rawProviders.total.size,
    distinct_providers: filteredProviders.total.size,
    excluded_templates: excludedTemplates,
    excluded_demos: excludedDemos,
    excluded_quarantined: excludedQuarantined,
    excluded_retired: drift.retired,
    bazaar: { upstream_total: drift.upstream_total, upstream_missing: drift.upstream_missing, last_complete_pass: drift.last_complete_pass, last_complete_pass_at: drift.last_complete_pass_at },
    by_protocol: Object.fromEntries(
      Object.entries(byProtocol).map(([proto, endpoints]) => [proto, {
        endpoints,
        services: hostnameSets[proto]?.size || 0,
        providers_raw: rawProviders[proto]?.size || 0,
        providers: filteredProviders[proto]?.size || 0,
      }])
    ),
    by_health: byHealth,
    by_source: bySource,
    last_bazaar_sync: lastBazaarSync,
    last_satring_sync: lastSatringSync,
    last_l402apps_sync: lastL402AppsSync,
    last_mpp_sync: lastMppSync,
    last_health_check_run: lastHealthCheck,
    // Index coverage, so a backfill can be confirmed from outside the container.
    // vec_indexed well below vec_embeddings means semantic search is running blind.
    vec_available: vecStats.available,
    vec_embeddings: vecStats.embeddings,
    vec_indexed: vecStats.indexed,
  }
}

router.get('/health', (req, res) => {
  try {
    res.json({
      status: 'ok',
      ...getHealthStats(),
      embedding_queue_depth: getQueueDepth(),
      ...(() => {
        const cs = getCircuitState()
        return {
          embedding_circuit: cs.circuit,
          embedding_circuit_failures: cs.failures,
          embedding_circuit_opened_at: cs.openedAt ? new Date(cs.openedAt).toISOString() : null,
          embedding_half_open_trial: cs.halfOpenTrialInFlight,
        }
      })(),
      ...(() => {
        const qc = getQueryEmbeddingCacheStats()
        return { query_embedding_cache: { size: qc.size, hits: qc.hits, misses: qc.misses } }
      })(),
    })
  } catch (err) {
    console.error('GET /api/v1/health error:', err)
    res.status(500).json({ error: 'Internal Server Error' })
  }
})

// GET /api/v1/stats/snapshots
router.get('/stats/snapshots', (req, res) => {
  try {
    const days = Math.min(Math.max(1, parseInt(req.query.days) || 30), 365)
    const snapshots = getSnapshots(db, days)
    res.json({ snapshots, count: snapshots.length })
  } catch (err) {
    console.error('GET /api/v1/stats/snapshots error:', err)
    res.status(500).json({ error: 'Internal Server Error' })
  }
})

// GET /api/v1/categories
//
// The homepage fetches this on every view, and it is a full scan of the listed rows, so it is
// background-refreshed on the homepage interval (HOMEPAGE_STATS_TTL_MS; 0 = per request).
export function computeCategoryTree(database = db) {
  const rows = database.prepare(
    `SELECT category, protocol, COUNT(*) as count
     FROM services
     WHERE ${LISTED}
       AND category IS NOT NULL
       AND is_template = 0 AND is_demo = 0
     GROUP BY category, protocol
     ORDER BY count DESC`
  ).all()

  // Build tree: { "crypto": { L402: 5, x402: 200, MPP: 10, total: 215, subcategories: { "defi": {...} } } }
  const tree = {}
  for (const row of rows) {
    const parts = row.category.split('/')
    const top = parts[0]
    const sub = parts.length > 1 ? parts.slice(1).join('/') : null

    if (!tree[top]) tree[top] = { L402: 0, x402: 0, MPP: 0, total: 0, subcategories: {} }
    tree[top][row.protocol] = (tree[top][row.protocol] || 0) + row.count
    tree[top].total += row.count

    if (sub) {
      if (!tree[top].subcategories[sub]) tree[top].subcategories[sub] = { L402: 0, x402: 0, MPP: 0, total: 0 }
      tree[top].subcategories[sub][row.protocol] = (tree[top].subcategories[sub][row.protocol] || 0) + row.count
      tree[top].subcategories[sub].total += row.count
    }
  }
  return tree
}

export const categoriesCache = createStatsCache({
  name: 'categories',
  compute: (database = db) => computeCategoryTree(database),
  ttlMs: ttlFromEnv(process.env.HOMEPAGE_STATS_TTL_MS, 10 * 60_000),
})

router.get('/categories', (req, res) => {
  try {
    const entry = categoriesCache.get()
    if (!entry) {
      // 200, not 503: the homepage fetches this on every load, and a 503 is a browser
      // console error ("Failed to load resource") for every visitor in the first seconds
      // after boot. An empty tree just leaves the category filter unpopulated until then.
      res.set('Retry-After', '30').set('Cache-Control', 'no-store')
      return res.json({ categories: {}, computing: true })
    }
    res.json({ categories: entry.value })
  } catch (err) {
    console.error('GET /api/v1/categories error:', err)
    res.status(500).json({ error: 'Internal Server Error' })
  }
})

export default router
