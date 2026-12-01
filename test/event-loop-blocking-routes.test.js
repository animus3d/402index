// Routes read background caches and never compute stats in the request path (2026-12-01).
// This file turns the caches on (the npm test script sets their TTLs to 0) before the app loads;
// node --test runs each file in its own process, so the override stays here.

process.env.HOMEPAGE_STATS_TTL_MS = '600000'
process.env.HEALTH_CACHE_TTL_MS = '600000'

import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'

let BASE, stopServer, db, pages, health

before(async () => {
  const srv = await import('./helpers/server.js')
  stopServer = srv.stopServer
  BASE = await srv.startServer()
  db = (await import('../src/db.js')).default
  pages = await import('../src/routes/pages.js')
  health = await import('../src/routes/api/health.js')
  db.prepare(`INSERT OR REPLACE INTO services (id, name, url, protocol, source, status, health_status, hostname, category)
    VALUES ('elbr-1', 'elbr-1', 'https://elbr.example.test/x', 'L402', 'satring', 'active', 'healthy', 'elbr.example.test', 'data/weather')`).run()
})
after(async () => {
  db.prepare("DELETE FROM services WHERE id LIKE 'elbr-%'").run()
  await stopServer()
})

describe('before the first background refresh', () => {
  it('GET / renders the loading placeholder, uncached', async () => {
    const r = await fetch(`${BASE}/`)
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('cache-control'), 'no-store')
    const html = await r.text()
    assert.ok(html.includes('Ecosystem stats are loading'))
  })

  it('HEAD / answers too', async () => {
    const r = await fetch(`${BASE}/`, { method: 'HEAD' })
    assert.equal(r.status, 200)
  })

  it('/api/v1/health answers 200 with the same fields, counts null', async () => {
    const r = await fetch(`${BASE}/api/v1/health`)
    assert.equal(r.status, 200)
    const body = await r.json()
    assert.equal(body.status, 'ok')
    assert.equal(body.total_endpoints, null)
    assert.equal(body.stats_computed_at, null)
    for (const k of ['distinct_providers', 'by_protocol', 'by_health', 'vec_indexed', 'last_health_check_run', 'embedding_circuit']) {
      assert.ok(k in body, `field ${k} present`)
    }
  })

  it('/stats and /opportunities serve a 200 loading page, not cached', async () => {
    for (const path of ['/stats', '/opportunities']) {
      const r = await fetch(`${BASE}${path}`)
      assert.equal(r.status, 200, path)
      assert.equal(r.headers.get('retry-after'), '30', path)
      assert.equal(r.headers.get('cache-control'), 'no-store', path)
      assert.match(await r.text(), /Stats are loading/, path)
    }
  })

  it('/api/v1/opportunities answers 503 with Retry-After', async () => {
    const r = await fetch(`${BASE}/api/v1/opportunities`)
    assert.equal(r.status, 503)
    assert.equal(r.headers.get('retry-after'), '30')
  })

  it('/api/v1/categories answers 200 with an empty tree (the homepage fetches it on load)', async () => {
    const r = await fetch(`${BASE}/api/v1/categories`)
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('retry-after'), '30')
    assert.equal(r.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await r.json(), { categories: {}, computing: true })
  })
})

describe('after the background refresh', () => {
  before(async () => {
    await Promise.all([
      pages.homepageCache.refresh(), pages.statsPageCache.refresh(), pages.opportunitiesCache.refresh(),
      health.healthStatsCache.refresh(), health.categoriesCache.refresh(),
    ])
  })

  it('GET / shows the cached counts with the normal cache header', async () => {
    const r = await fetch(`${BASE}/`)
    assert.equal(r.headers.get('cache-control'), 'public, max-age=300')
    const html = await r.text()
    const { stats } = pages.homepageCache.get().value
    assert.ok(stats.totalIndexed >= 1)
    assert.ok(html.includes('Endpoints Indexed'))
    assert.ok(!html.includes('Ecosystem stats are loading'))
    assert.ok(html.includes(`(${stats.totalIndexed.toLocaleString('en-US')} endpoints)`))
  })

  it('a request does not run the stats SQL', async () => {
    const before = pages.homepageCache.get()
    db.prepare(`INSERT OR REPLACE INTO services (id, name, url, protocol, source, status, hostname)
      VALUES ('elbr-2', 'elbr-2', 'https://elbr2.example.test/x', 'L402', 'satring', 'active', 'elbr2.example.test')`).run()
    await fetch(`${BASE}/`)
    const h = await (await fetch(`${BASE}/api/v1/health`)).json()
    assert.equal(pages.homepageCache.get(), before, 'homepage cache entry unchanged')
    assert.equal(h.total_endpoints, before.value.stats.totalIndexed, 'health still serves the refreshed count')
    assert.ok(h.stats_computed_at)
  })

  it('llms.txt, /stats, /opportunities and categories serve from cache', async () => {
    const llms = await (await fetch(`${BASE}/llms.txt`)).text()
    assert.match(llms, /Currently indexing: \d+ endpoints \(\d+ L402, \d+ x402, \d+ MPP\)/)
    assert.equal((await fetch(`${BASE}/stats`)).status, 200)
    assert.equal((await fetch(`${BASE}/opportunities`)).status, 200)
    const api = await (await fetch(`${BASE}/api/v1/opportunities?protocol=L402`)).json()
    assert.ok(Array.isArray(api.opportunities))
    const cats = await (await fetch(`${BASE}/api/v1/categories`)).json()
    assert.ok(cats.categories.data)
  })
})
