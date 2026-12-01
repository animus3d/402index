// Regression guards for the 2026-11-30 → 2026-12-01 outage.
//
// From ~02:49Z on 11-30 the Railway edge recorded no 2xx for 402index.io: every request
// ended 499 (client gave up) or 502 (connection dial timeout). The process stayed up and
// logged 200s, but answered each one long after the client had left. Synchronous
// better-sqlite3 work on the single Node thread outran the request rate: /api/v1/health
// (~15 full scans, 4-5s each call), classifyServices (rewrote all 365k rows, 20-30s,
// after every poll), and search. These tests pin the pieces that made it worse.

import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { classifyServices, computeClassification } from '../src/services/classify.js'
import { scheduleDerivedRefresh, resetDerivedRefresh } from '../src/scheduler.js'
import { getHealthStats, resetHealthStatsCache, healthStatsCache } from '../src/routes/api/health.js'
import { dropAbandonedRequests } from '../src/middleware/drop-abandoned.js'
import appDb from '../src/db.js'

function servicesDb() {
  const db = new Database(':memory:')
  db.exec(`CREATE TABLE services (
    id TEXT PRIMARY KEY, url TEXT NOT NULL,
    is_template INTEGER DEFAULT 0, is_demo INTEGER DEFAULT 0
  )`)
  return db
}

describe('classifyServices writes only rows whose flags change', () => {
  it('a second run with nothing changed writes zero rows', () => {
    const db = servicesDb()
    const ins = db.prepare('INSERT INTO services (id, url) VALUES (?, ?)')
    for (let i = 0; i < 6; i++) ins.run(`t${i}`, `https://h${i}.example.com/starter/api`)
    ins.run('d1', 'https://demo.site.com/x')
    ins.run('p1', 'https://real.site.com/x')

    const first = classifyServices(db)
    assert.equal(first.templates, 6)
    assert.equal(first.demos, 7) // six example.com hosts plus demo.site.com
    assert.equal(first.changed, 7)

    const changesBefore = db.prepare('SELECT total_changes() AS c').get().c
    const second = classifyServices(db)
    assert.equal(second.changed, 0)
    assert.equal(db.prepare('SELECT total_changes() AS c').get().c, changesBefore, 'no row was rewritten')
  })

  it('clears a stale flag', () => {
    const db = servicesDb()
    db.prepare("INSERT INTO services (id, url, is_template, is_demo) VALUES ('x', 'https://prod.site.com/a', 1, 1)").run()
    const r = classifyServices(db)
    assert.equal(r.changed, 1)
    assert.deepEqual(db.prepare("SELECT is_template, is_demo FROM services WHERE id = 'x'").get(), { is_template: 0, is_demo: 0 })
  })

  it('computeClassification skips invalid URLs and the root path', () => {
    const rows = [{ id: 'bad', url: 'not a url' }]
    for (let i = 0; i < 5; i++) rows.push({ id: `r${i}`, url: `https://h${i}.prod.com/` })
    const m = computeClassification(rows)
    assert.deepEqual(m.get('bad'), { is_template: 0, is_demo: 0 })
    assert.equal(m.get('r0').is_template, 0)
  })
})

describe('scheduleDerivedRefresh coalesces post-poll refreshes', () => {
  beforeEach(() => resetDerivedRefresh())

  it('six polls finishing together produce one refresh', async () => {
    let runs = 0
    const opts = { refresh: () => { runs++ }, delayMs: 10, minIntervalMs: 0 }
    const scheduled = Array.from({ length: 6 }, () => scheduleDerivedRefresh(opts))
    assert.deepEqual(scheduled, [true, false, false, false, false, false])
    await new Promise(r => setTimeout(r, 40))
    assert.equal(runs, 1)
  })

  it('a refresh requested soon after the last one waits out the minimum interval', async () => {
    let runs = 0
    let t = 1_000_000
    const now = () => t
    const opts = { refresh: () => { runs++ }, now, delayMs: 5, minIntervalMs: 60_000 }
    scheduleDerivedRefresh(opts)
    await new Promise(r => setTimeout(r, 30))
    assert.equal(runs, 1)
    t += 1000 // one second later on the injected clock
    scheduleDerivedRefresh(opts)
    await new Promise(r => setTimeout(r, 30))
    assert.equal(runs, 1, 'second refresh is held until the interval has passed')
    resetDerivedRefresh()
  })
})

describe('getHealthStats serves the DB half of /api/v1/health from a background cache', () => {
  beforeEach(() => resetHealthStatsCache())

  const add = (id) => appDb.prepare(
    "INSERT OR REPLACE INTO services (id, name, url, protocol, source, status, hostname, registered_at) VALUES (?, ?, ?, 'x402', 'bazaar', 'active', ?, datetime('now'))"
  ).run(id, id, `https://${id}.example.test/x`, `${id}.example.test`)

  it('never computes in the request path: placeholder until a refresh, then the refreshed counts', async () => {
    add('cache-a')
    const pending = getHealthStats(appDb, { ttlMs: 1000 })
    assert.equal(pending.total_endpoints, null)
    assert.equal(pending.stats_computed_at, null)

    await healthStatsCache.refresh(appDb)
    const first = getHealthStats(appDb, { ttlMs: 1000 })
    assert.ok(first.total_endpoints >= 1)
    assert.ok(first.stats_computed_at)

    add('cache-b')
    const stale = getHealthStats(appDb, { ttlMs: 1000 })
    assert.equal(stale.total_endpoints, first.total_endpoints, 'reads do not recompute')

    await healthStatsCache.refresh(appDb)
    assert.equal(getHealthStats(appDb, { ttlMs: 1000 }).total_endpoints, first.total_endpoints + 1)
  })

  it('ttlMs=0 always recomputes', () => {
    const a = getHealthStats(appDb, { now: 0, ttlMs: 0 })
    const b = getHealthStats(appDb, { now: 0, ttlMs: 0 })
    assert.notEqual(a, b)
  })
})

describe('dropAbandonedRequests', () => {
  it('does not call the handler when the socket is already destroyed', () => {
    let called = false
    dropAbandonedRequests({ socket: { destroyed: true } }, {}, () => { called = true })
    assert.equal(called, false)
  })
  it('passes live requests through', () => {
    let called = false
    dropAbandonedRequests({ socket: { destroyed: false, writable: true } }, {}, () => { called = true })
    assert.equal(called, true)
  })
})
