// Batched aggregator writes, poll in-flight guard and the soft-delete index (2026-12-01
// event-loop stalls: poll.mpp held the loop 169s, poll.bazaar 11-15s per page, the boot prune
// scanned services for 287s before listen).
//
// Run: DB_PATH=:memory: node --test test/batch-aggregator-writes.test.js

import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import db from '../src/db.js'
import { writeInBatches, writeChunk } from '../src/util/batch-writes.js'
import { runExclusive, isJobRunning } from '../src/scheduler.js'

const originalFetch = globalThis.fetch

function scratchDb() {
  const d = new Database(':memory:')
  d.exec('CREATE TABLE t (k TEXT PRIMARY KEY, v INTEGER NOT NULL)')
  return d
}

// The per-row pattern every aggregator uses: try { write } catch { count and skip }.
function rowHandler(d, counters) {
  const ins = d.prepare('INSERT INTO t (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
  return (item) => {
    try {
      ins.run(item.k, item.v)
      counters.ok++
    } catch {
      counters.errors++
    }
  }
}

describe('writeInBatches', () => {
  it('writes the same rows and counters at batch size 1 and 100', async () => {
    const items = Array.from({ length: 250 }, (_, i) => ({ k: `k${i % 240}`, v: i === 77 ? null : i }))
    const results = []
    for (const batchSize of [1, 100]) {
      const d = scratchDb()
      const counters = { ok: 0, errors: 0 }
      const { batches, failedBatches } = await writeInBatches(d, items, rowHandler(d, counters), { batchSize })
      results.push({ counters, rows: d.prepare('SELECT k, v FROM t ORDER BY k').all(), batches, failedBatches })
    }
    assert.deepEqual(results[0].counters, { ok: 249, errors: 1 })
    assert.deepEqual(results[1].counters, results[0].counters)
    assert.deepEqual(results[1].rows, results[0].rows)
    assert.equal(results[1].rows.length, 239) // k0..k239, minus k77 (the bad row; nothing else writes k77)
    assert.equal(results[0].batches, 250)
    assert.equal(results[1].batches, 3)
    assert.equal(results[1].failedBatches, 0)
  })

  it('runs each chunk in a transaction and yields to the event loop between chunks', async () => {
    const d = scratchDb()
    const seenInTxn = []
    let immediates = 0
    let ticking = true
    const tick = () => { if (ticking) { immediates++; setImmediate(tick) } }
    setImmediate(tick)
    const startImmediates = immediates
    await writeInBatches(d, Array.from({ length: 300 }, (_, i) => i), (i) => {
      seenInTxn.push(d.inTransaction)
      d.prepare('INSERT INTO t (k, v) VALUES (?, ?)').run(`k${i}`, i)
    }, { batchSize: 100 })
    ticking = false
    assert.ok(seenInTxn.every(Boolean), 'every row is written inside a transaction')
    assert.ok(immediates - startImmediates >= 2, 'other callbacks ran between chunks')
  })

  it('a bad row is skipped without losing the rest of its chunk', async () => {
    const d = scratchDb()
    const counters = { ok: 0, errors: 0 }
    const items = Array.from({ length: 100 }, (_, i) => ({ k: `k${i}`, v: i === 50 ? null : i }))
    const { failedBatches } = await writeInBatches(d, items, rowHandler(d, counters), { batchSize: 100 })
    assert.equal(failedBatches, 0)
    assert.deepEqual(counters, { ok: 99, errors: 1 })
    assert.equal(d.prepare('SELECT COUNT(*) AS c FROM t').get().c, 99)
  })

  it('stops a chunk whose transaction SQLite aborted instead of autocommitting the rest', () => {
    const d = scratchDb()
    const handled = []
    const ok = writeChunk(d, [1, 2, 3, 4], (i) => {
      handled.push(i)
      d.prepare('INSERT INTO t (k, v) VALUES (?, ?)').run(`k${i}`, i)
      if (i === 2) d.exec('ROLLBACK') // what SQLITE_FULL / SQLITE_IOERR do to the transaction
    }, { label: 'test' })
    assert.equal(ok, false)
    assert.deepEqual(handled, [1, 2])
    assert.equal(d.prepare('SELECT COUNT(*) AS c FROM t').get().c, 0)
    assert.equal(d.inTransaction, false)
  })
})

describe('pollMPP batched writes', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch
    db.exec('DROP TRIGGER IF EXISTS temp.batch_test_bad_row')
    db.prepare("DELETE FROM services WHERE url LIKE 'https://batch-test.mpp.example%'").run()
  })

  function fixture(n) {
    return {
      services: [{
        id: 'batch-test', name: 'Batch Test', url: 'https://batch-test.mpp.example',
        description: 'Batch test service', categories: ['ai'], status: 'active',
        provider: { name: 'Batch Test', url: 'https://batch-test.example' },
        endpoints: Array.from({ length: n }, (_, i) => ({
          method: 'POST', path: `/p${i}`, description: `Endpoint ${i}`,
          payment: { intent: 'charge', method: 'tempo', currency: '0x20c000000000000000000000b9537d11c60e8b50', decimals: 6, amount: '10000' },
        })),
      }],
    }
  }

  it('keeps counters and rows across 250 endpoints, skipping one bad row', async () => {
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => fixture(250) })
    db.exec(`CREATE TEMP TRIGGER batch_test_bad_row BEFORE INSERT ON main.services
             WHEN NEW.url = 'https://batch-test.mpp.example/p137'
             BEGIN SELECT RAISE(ABORT, 'bad row'); END`)
    const { pollMPP } = await import('../src/aggregators/mpp.js')

    const first = await pollMPP()
    assert.equal(first.new, 249)
    assert.equal(first.updated, 0)
    assert.equal(first.errors, 1)
    const count = () => db.prepare("SELECT COUNT(*) AS c FROM services WHERE url LIKE 'https://batch-test.mpp.example%'").get().c
    assert.equal(count(), 249)
    assert.equal(db.inTransaction, false)

    db.exec('DROP TRIGGER temp.batch_test_bad_row')
    const second = await pollMPP()
    assert.equal(second.new, 1)
    assert.equal(second.updated, 249)
    assert.equal(second.errors, 0)
    assert.equal(count(), 250)
  })
})

describe('pollBazaar batched writes', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch
    db.exec('DROP TRIGGER IF EXISTS temp.batch_test_bad_bazaar')
    db.prepare("DELETE FROM services WHERE url LIKE 'https://batch-test-bazaar-%'").run()
    db.prepare("DELETE FROM sync_state WHERE key IN ('bazaar_offset', 'bazaar_last_full_pass')").run()
  })

  it('writes a page in one transaction and still skips a bad row', async () => {
    const items = Array.from({ length: 100 }, (_, i) => {
      const url = `https://batch-test-bazaar-${i}.example.com/api`
      return { resource: url, accepts: [{ resource: url, maxAmountRequired: '10000', network: 'base', description: `Item ${i}` }] }
    })
    items.push(items[3]) // duplicate within the poll: skipped, not counted
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ pagination: { total: 100 }, items }) })
    db.exec(`CREATE TEMP TRIGGER batch_test_bad_bazaar BEFORE INSERT ON main.services
             WHEN NEW.url LIKE 'https://batch-test-bazaar-42.%'
             BEGIN SELECT RAISE(ABORT, 'bad row'); END`)
    const { pollBazaar } = await import('../src/aggregators/bazaar.js')
    const result = await pollBazaar()
    assert.deepEqual(result, { new: 99, updated: 0, errors: 1 })
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM services WHERE url LIKE 'https://batch-test-bazaar-%'").get().c, 99)
    assert.equal(db.inTransaction, false)
  })
})

describe('runExclusive (poll in-flight guard)', () => {
  it('skips a run while the previous one is still in progress, then allows the next', async () => {
    let release
    let calls = 0
    const job = () => { calls++; return new Promise(r => { release = r }) }
    const before = db.prepare("SELECT COUNT(*) AS c FROM scheduler_events WHERE job = 'poll.test-guard' AND event = 'skipped'").get().c

    const first = runExclusive('poll.test-guard', job)
    assert.equal(isJobRunning('poll.test-guard'), true)
    const second = await runExclusive('poll.test-guard', job)
    assert.deepEqual(second, { skipped: true })
    assert.equal(calls, 1)
    const after = db.prepare("SELECT COUNT(*) AS c FROM scheduler_events WHERE job = 'poll.test-guard' AND event = 'skipped'").get().c
    assert.equal(after, before + 1)

    release('done')
    assert.equal(await first, 'done')
    assert.equal(isJobRunning('poll.test-guard'), false)
    assert.equal(await runExclusive('poll.test-guard', () => 'sync result'), 'sync result')
    assert.equal(calls, 1)
  })

  it('clears the guard when the job throws or rejects', async () => {
    await assert.rejects(runExclusive('poll.test-guard-err', () => { throw new Error('boom') }), /boom/)
    assert.equal(isJobRunning('poll.test-guard-err'), false)
    await assert.rejects(runExclusive('poll.test-guard-err', () => Promise.reject(new Error('later'))), /later/)
    assert.equal(isJobRunning('poll.test-guard-err'), false)
  })
})

describe('purgeSoftDeleted index', () => {
  it('the purge lookup uses idx_services_soft_deleted, not a scan of services', () => {
    const idx = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_services_soft_deleted'").get()
    assert.ok(idx, 'index exists')
    assert.match(idx.sql, /ON services\s*\(\s*deleted_at\s*\)\s*WHERE provider_deleted = 1/i)
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT id FROM services WHERE provider_deleted = 1 AND deleted_at < datetime('now', ?)")
      .all('-30 days').map(r => r.detail).join(' | ')
    assert.match(plan, /USING INDEX idx_services_soft_deleted/, plan)
    assert.doesNotMatch(plan, /^SCAN services$/, plan)
  })
})
