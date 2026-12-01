// Regression guards for the 2026-12-01 event-loop blocking ([diag] logs, deployment f4b2262f):
// the loop was blocked 84% of the time. GET / ran 17 whole-table statements per request,
// /api/v1/health took 13.6s on a cache miss (5.1s of it a COUNT(*) over the vec index), the
// health sweep ran 32 workers of synchronous writes, and every boot spent 350s re-normalizing
// ~196k Bazaar rows whose CAIP-2 network id each poll wrote back.

import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import appDb, { runPaymentBackfill, paymentBackfillNeeded, PAYMENT_BACKFILL_VERSION } from '../src/db.js'
import { createStatsCache, runStepsSync, runStepsAsync } from '../src/services/stats-cache.js'
import { computeHomepageStats } from '../src/routes/pages.js'
import { computeHealthStats } from '../src/routes/api/health.js'
import { CONCURRENCY, persistHealthResult } from '../src/health/checker.js'
import { mapNetworkToPaymentNetwork, normalizeItem } from '../src/aggregators/bazaar-utils.js'
import { LISTED } from '../src/services/visibility.js'
import { demoPage } from '../src/views/demo.js'

// ─── stats cache ─────────────────────────────────────────────────────────────

describe('createStatsCache', () => {
  it('is empty until a refresh, and reads never compute', async () => {
    let runs = 0
    const cache = createStatsCache({ name: 't1', compute: () => ++runs, ttlMs: 60_000 })
    assert.equal(cache.get(), null)
    assert.equal(cache.get(), null)
    assert.equal(runs, 0)
    await cache.refresh()
    assert.equal(cache.get().value, 1)
    assert.equal(cache.get().value, 1)
    assert.equal(runs, 1)
  })

  it('ttlMs=0 computes synchronously on every read', () => {
    let runs = 0
    const cache = createStatsCache({ name: 't2', compute: () => ++runs, ttlMs: 0 })
    assert.equal(cache.get().value, 1)
    assert.equal(cache.get().value, 2)
    assert.equal(cache.start(), false, 'no timers when the cache is off')
  })

  it('concurrent refreshes share one run', async () => {
    let runs = 0
    const cache = createStatsCache({ name: 't3', compute: () => ++runs, ttlMs: 60_000 })
    await Promise.all([cache.refresh(), cache.refresh(), cache.refresh()])
    assert.equal(runs, 1)
  })

  it('a failed refresh keeps the last good value and does not reject', async () => {
    let fail = false
    const cache = createStatsCache({ name: 't4', compute: () => { if (fail) throw new Error('boom'); return 'ok' }, ttlMs: 60_000 })
    await cache.refresh()
    fail = true
    const errors = []
    const orig = console.error
    console.error = (...a) => errors.push(a.join(' '))
    try { await cache.refresh() } finally { console.error = orig }
    assert.equal(cache.get().value, 'ok')
    assert.ok(errors.some(e => e.includes('t4 refresh failed')))
  })

  it('a generator compute hands the event loop a turn at every yield', async () => {
    let otherWork = 0
    const ticker = setInterval(() => otherWork++, 0)
    function* steps() {
      const seen = []
      for (let i = 0; i < 5; i++) {
        const t = Date.now(); while (Date.now() - t < 3) { /* simulate a statement */ }
        seen.push(otherWork)
        yield
      }
      return seen
    }
    const seen = await runStepsAsync(steps())
    clearInterval(ticker)
    assert.ok(seen[seen.length - 1] > seen[0], `timers ran between steps (${seen.join(',')})`)
    assert.deepEqual(runStepsSync((function* () { yield; return 7 })()), 7)
    assert.equal(runStepsSync(9), 9)
  })
})

// ─── seeded rows for the stats comparisons ─────────────────────────────────

function seed(db) {
  const ins = db.prepare(`INSERT OR REPLACE INTO services
    (id, name, url, protocol, source, status, health_status, x402_payment_valid, is_template, is_demo, hostname, provider_deleted, category)
    VALUES (@id, @id, @url, @protocol, @source, @status, @health, @valid, @tpl, @demo, @hostname, @deleted, @category)`)
  const protos = ['L402', 'x402', 'MPP']
  const healths = ['healthy', 'degraded', 'down', 'unknown']
  const statuses = ['active', 'active', 'active', null, 'retired', 'pending']
  for (let i = 0; i < 60; i++) {
    const protocol = protos[i % 3]
    const host = i % 7 === 0 ? `svc${i}.mpp.tempo.xyz` : i % 11 === 0 ? `bad host ${i}` : `h${i % 13}.blocking.test`
    ins.run({
      id: `elb-${i}`,
      url: host.startsWith('bad') ? `not a url ${i}` : `https://${host}/p${i}`,
      protocol,
      source: i % 4 === 0 ? 'satring' : 'bazaar',
      status: statuses[i % statuses.length],
      health: healths[i % 4],
      valid: i % 5 === 0 ? 1 : i % 5 === 1 ? 0 : null,
      tpl: i % 17 === 0 ? 1 : 0,
      demo: i % 19 === 0 ? 1 : 0,
      hostname: host.startsWith('bad') ? null : host,
      deleted: i % 23 === 0 ? 1 : 0,
      category: i % 3 === 0 ? 'data/weather' : null,
    })
  }
}

// The homepage stats exactly as GET / computed them per request before this change.
function legacyHomepageStats(db) {
  const ACTIVE_FILTER = `WHERE ${LISTED}`
  const totalIndexed = db.prepare(`SELECT COUNT(*) as c FROM services ${ACTIVE_FILTER}`).get().c
  const verifiedCount = db.prepare(
    `SELECT COUNT(*) as c FROM services ${ACTIVE_FILTER} AND ((protocol = 'x402' AND x402_payment_valid = 1) OR (protocol = 'L402' AND health_status = 'healthy') OR (protocol = 'MPP' AND health_status = 'healthy'))`
  ).get().c
  const healthRows = db.prepare(`SELECT health_status, COUNT(*) as c FROM services ${ACTIVE_FILTER} GROUP BY health_status`).all()
  const healthMap = { healthy: 0, degraded: 0, down: 0, unknown: 0 }
  for (const row of healthRows) healthMap[row.health_status] = row.c
  const allUrls = db.prepare(`SELECT url, protocol, is_template, is_demo, x402_payment_valid, health_status FROM services ${ACTIVE_FILTER}`).all()
  const providerSets = { total: new Set(), L402: new Set(), x402: new Set(), MPP: new Set() }
  const allProviderSets = { total: new Set(), L402: new Set(), x402: new Set(), MPP: new Set() }
  for (const svc of allUrls) {
    if (svc.is_template || svc.is_demo) continue
    let host
    try { host = new URL(svc.url).hostname } catch { continue }
    allProviderSets.total.add(host)
    allProviderSets[svc.protocol]?.add(host)
    if ((svc.protocol === 'L402' && svc.health_status === 'healthy') ||
        (svc.protocol === 'x402' && svc.x402_payment_valid === 1) ||
        (svc.protocol === 'MPP' && svc.health_status === 'healthy')) {
      providerSets.total.add(host)
      providerSets[svc.protocol]?.add(host)
    }
  }
  const c = (w) => db.prepare(`SELECT COUNT(*) as c FROM services ${ACTIVE_FILTER} AND ${w}`).get().c
  const l402Total = c("protocol = 'L402'")
  const l402Healthy = c("protocol = 'L402' AND health_status = 'healthy'")
  const x402Total = c("protocol = 'x402'")
  const x402Verified = c("protocol = 'x402' AND x402_payment_valid = 1")
  const x402Healthy = c("protocol = 'x402' AND health_status = 'healthy'")
  const mppTotal = c("protocol = 'MPP'")
  const mppHealthy = c("protocol = 'MPP' AND health_status = 'healthy'")
  const mppGatewayTotal = c("protocol = 'MPP' AND (hostname LIKE '%.mpp.tempo.xyz' OR hostname LIKE '%.mpp.paywithlocus.com')")
  const mppGatewayHealthy = c("protocol = 'MPP' AND health_status = 'healthy' AND (hostname LIKE '%.mpp.tempo.xyz' OR hostname LIKE '%.mpp.paywithlocus.com')")
  const lastHealthCheck = db.prepare('SELECT MAX(checked_at) as t FROM health_checks').get()?.t || null
  return {
    totalIndexed,
    verified: verifiedCount,
    distinctProviders: allProviderSets.total.size,
    verifiedProviders: providerSets.total.size,
    ...healthMap,
    lastHealthCheck,
    l402: { endpoints: l402Total, verified: l402Healthy, healthy: l402Healthy, providers: providerSets.L402.size, allProviders: allProviderSets.L402.size },
    x402: { endpoints: x402Total, verified: x402Verified, healthy: x402Healthy, providers: providerSets.x402.size, allProviders: allProviderSets.x402.size },
    mpp: { endpoints: mppTotal, verified: mppHealthy, healthy: mppHealthy, providers: providerSets.MPP.size, allProviders: allProviderSets.MPP.size, gatewayEndpoints: mppGatewayTotal, gatewayVerified: mppGatewayHealthy },
  }
}

describe('homepage stats (background computation)', () => {
  beforeEach(() => seed(appDb))

  it('match the old per-request computation exactly, including across small scan chunks', () => {
    const legacy = legacyHomepageStats(appDb)
    for (const chunkRows of [1, 2, 7, 20_000]) {
      const { stats } = runStepsSync(computeHomepageStats(appDb, { chunkRows }))
      assert.deepEqual(stats, legacy, `chunkRows=${chunkRows}`)
    }
    assert.ok(legacy.totalIndexed > 0 && legacy.distinctProviders > 0, 'seed produced listed rows')
  })

  it('include the probe sample the page needs', () => {
    const { probeSample } = runStepsSync(computeHomepageStats(appDb))
    assert.ok(probeSample.flow && probeSample.service)
  })

  it('the view renders a placeholder without stats and the full panel with them', () => {
    const { stats, probeSample } = runStepsSync(computeHomepageStats(appDb))
    const full = demoPage({ stats, probeSample })
    assert.ok(full.includes('Endpoints Indexed'))
    assert.ok(full.includes(`Browse full directory (${stats.totalIndexed.toLocaleString('en-US')} endpoints)`))
    assert.ok(!full.includes('demo-stats-loading'))

    const loading = demoPage({ stats: null, probeSample })
    assert.ok(loading.includes('Ecosystem stats are loading'))
    assert.ok(!loading.includes('Endpoints Indexed'))
    assert.ok(loading.includes('Browse full directory &rarr;'))
  })
})

describe('/api/v1/health stats (background computation)', () => {
  beforeEach(() => seed(appDb))

  it('give the same result whatever the scan chunk size', () => {
    const base = runStepsSync(computeHealthStats(appDb))
    for (const chunkRows of [1, 3, 50]) {
      assert.deepEqual(runStepsSync(computeHealthStats(appDb, { chunkRows })), base, `chunkRows=${chunkRows}`)
    }
    assert.ok(base.total_endpoints > 0)
    assert.ok('vec_indexed' in base && 'vec_embeddings' in base)
  })
})

// ─── health sweep ────────────────────────────────────────────────────────────

describe('health sweep', () => {
  it('defaults to 8 workers', { skip: process.env.HEALTH_SWEEP_CONCURRENCY ? 'HEALTH_SWEEP_CONCURRENCY is set' : false }, () => {
    assert.equal(CONCURRENCY, 8)
  })

  const fields = (over = {}) => ({
    checkStatus: 'healthy', healthStatus: 'healthy', httpStatus: 402, responseTimeMs: 120, errorMessage: null,
    consecutiveFailures: 0, consecutiveLatencySpikes: 0, historicalP50: null, registeredAt: '2026-01-01 00:00:00', ...over,
  })
  const addSvc = (id) => appDb.prepare(
    "INSERT OR REPLACE INTO services (id, name, url, protocol, source, status, health_status) VALUES (?, ?, ?, 'L402', 'satring', 'active', 'unknown')"
  ).run(id, id, `https://${id}.persist.test/x`)
  const checks = (id) => appDb.prepare('SELECT COUNT(*) AS c FROM health_checks WHERE service_id = ?').get(id).c

  it('stores one result as the check row plus the services update', () => {
    addSvc('persist-ok')
    persistHealthResult('persist-ok', fields())
    assert.equal(checks('persist-ok'), 1)
    const row = appDb.prepare("SELECT health_status, latency_p50_ms, last_checked FROM services WHERE id = 'persist-ok'").get()
    assert.equal(row.health_status, 'healthy')
    assert.equal(row.latency_p50_ms, 120)
    assert.ok(row.last_checked)
  })

  it('writes both in one transaction: a failed services update rolls back the check row', () => {
    addSvc('persist-fail')
    appDb.exec(`CREATE TEMP TRIGGER block_persist BEFORE UPDATE ON services
      WHEN NEW.id = 'persist-fail' BEGIN SELECT RAISE(ABORT, 'blocked for test'); END`)
    const orig = console.error
    console.error = () => {}
    try {
      assert.throws(() => persistHealthResult('persist-fail', fields()), /blocked for test/)
    } finally {
      console.error = orig
      appDb.exec('DROP TRIGGER block_persist')
    }
    assert.equal(checks('persist-fail'), 0, 'no orphan health_checks row')
  })
})

// ─── payment backfill ───────────────────────────────────────────────────────

describe('payment backfill', () => {
  it('Bazaar CAIP-2 network ids are stored as friendly names at insert time', () => {
    assert.equal(mapNetworkToPaymentNetwork('eip155:8453'), 'Base')
    assert.equal(mapNetworkToPaymentNetwork('eip155:84532'), 'Base Sepolia')
    assert.equal(mapNetworkToPaymentNetwork('solana'), 'solana')
    const item = normalizeItem({
      resource: 'https://caip.example.test/x', x402Version: 2, description: 'd',
      accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '5000', extra: { name: 'USD Coin' } }],
    })
    assert.equal(item.payment_network, 'Base')
  })

  it('normalizes the same rows the old boot statements did, once, in chunks, then skips', async () => {
    const ins = appDb.prepare(`INSERT OR REPLACE INTO services (id, name, url, protocol, source, payment_asset, payment_network)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
    const rows = [
      ['pb-1', 'x402', 'bazaar', null, null],
      ['pb-2', 'x402', 'bazaar', 'USD Coin', 'eip155:8453'],
      ['pb-3', 'L402', 'satring', null, null],
      ['pb-4', 'L402', 'satring,l402apps', null, 'lightning'],
      ['pb-5', 'L402', 'l402apps', 'BTC/Lightning', 'Lightning'],
      ['pb-6', 'x402', 'bazaar', 'USDC', 'eip155:42161'],
      ['pb-7', 'x402', 'self-registered', null, null],
      ['pb-8', 'x402', 'bazaar', 'USDC', 'solana'],
      ['pb-9', 'x402', 'sponge', 'USDC', 'eip155:137'],
    ]
    for (const [id, protocol, source, asset, network] of rows) {
      ins.run(id, id, `https://${id}.backfill.test/x`, protocol, source, asset, network)
    }
    appDb.prepare("DELETE FROM sync_state WHERE key = 'payment_backfill_version'").run()
    assert.equal(paymentBackfillNeeded(appDb), true)

    let pauses = 0
    const r = await runPaymentBackfill(appDb, { chunkRows: 2, pause: async () => { pauses++ } })
    assert.equal(r.skipped, false)
    assert.ok(pauses > 1, 'ran in more than one chunk')

    const got = Object.fromEntries(appDb.prepare("SELECT id, payment_asset, payment_network FROM services WHERE id LIKE 'pb-%'").all()
      .map(x => [x.id, [x.payment_asset, x.payment_network]]))
    assert.deepEqual(got, {
      'pb-1': ['USDC', 'Base'],
      'pb-2': ['USD Coin', 'Base'],
      'pb-3': ['BTC', 'Lightning'],
      'pb-4': ['BTC', 'Lightning'],
      'pb-5': ['BTC', 'Lightning'],
      'pb-6': ['USDC', 'Arbitrum'],
      'pb-7': [null, null],
      'pb-8': ['USDC', 'solana'],
      'pb-9': ['USDC', 'Polygon'],
    })

    assert.equal(paymentBackfillNeeded(appDb), false)
    assert.equal(appDb.prepare("SELECT value FROM sync_state WHERE key = 'payment_backfill_version'").get().value, PAYMENT_BACKFILL_VERSION)
    ins.run('pb-10', 'pb-10', 'https://pb-10.backfill.test/x', 'x402', 'bazaar', null, null)
    const again = await runPaymentBackfill(appDb)
    assert.deepEqual(again, { skipped: true, changed: 0 })
    assert.equal(appDb.prepare("SELECT payment_asset FROM services WHERE id = 'pb-10'").get().payment_asset, null, 'second run did not scan')
  })

  it('no longer runs during module load (boot)', async () => {
    const { readFileSync } = await import('node:fs')
    const src = readFileSync(new URL('../src/db.js', import.meta.url), 'utf8')
    assert.ok(!/^try \{\n\s+const backfills = \[/m.test(src), 'the boot-time backfill list is gone')
    const sched = readFileSync(new URL('../src/scheduler.js', import.meta.url), 'utf8')
    assert.ok(sched.includes('runPaymentBackfill()'), 'scheduler runs it after listen')
  })
})
