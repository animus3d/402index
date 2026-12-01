// Event-loop diagnostics (src/util/diag.js): wrapper correctness, thresholds, and that the
// disabled path leaves the database untouched.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { createDiag, readDiagConfig, sqlSnippet, httpLabel, summarizeProfile } from '../src/util/diag.js'

function fakeClock() {
  let t = 0
  return { now: () => t, advance: ms => { t += ms } }
}

function setup(overrides = {}) {
  const lines = []
  const clock = fakeClock()
  const config = { ...readDiagConfig({}), enabled: true, ...overrides }
  const diag = createDiag({ config, log: l => lines.push(l), now: clock.now })
  const db = new Database(':memory:')
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
  diag.instrumentDatabase(db)
  return { diag, db, lines, clock }
}

describe('readDiagConfig', () => {
  it('is off with defaults when nothing is set', () => {
    assert.deepEqual(readDiagConfig({}), {
      enabled: false, sqlSlowMs: 250, slowMs: 2000, lagIntervalMs: 30000, blockMs: 1000,
      cpuProfileSeconds: 0, cpuProfileDelayMs: 60000,
    })
  })
  it('parses values and ignores garbage', () => {
    const c = readDiagConfig({ DIAG_ENABLED: 'true', DIAG_SQL_SLOW_MS: '50', DIAG_SLOW_MS: 'abc', DIAG_CPU_PROFILE_SECONDS: '-3' })
    assert.equal(c.enabled, true)
    assert.equal(c.sqlSlowMs, 50)
    assert.equal(c.slowMs, 2000)
    assert.equal(c.cpuProfileSeconds, 0)
  })
})

describe('instrumentDatabase', () => {
  it('returns the database untouched when disabled', () => {
    const diag = createDiag({ config: readDiagConfig({}), log: () => assert.fail('logged') })
    const db = new Database(':memory:')
    const proto = Object.getPrototypeOf(db)
    assert.equal(diag.instrumentDatabase(db), db)
    assert.equal(db.prepare, proto.prepare)
    assert.equal(db.exec, proto.exec)
    assert.equal(db.pragma, proto.pragma)
    assert.equal(db.transaction, proto.transaction)
  })

  it('keeps statement results and modifiers working', () => {
    const { db } = setup()
    const ins = db.prepare('INSERT INTO t (v) VALUES (?)')
    assert.equal(ins.run('a').changes, 1)
    ins.run('b')
    assert.equal(db.prepare('SELECT COUNT(*) FROM t').pluck().get(), 2)
    assert.deepEqual(db.prepare('SELECT v FROM t ORDER BY id').all(), [{ v: 'a' }, { v: 'b' }])
    assert.deepEqual([...db.prepare('SELECT v FROM t ORDER BY id').pluck().iterate()], ['a', 'b'])
    assert.equal(typeof db.pragma('foreign_keys', { simple: true }), 'number')
    const tx = db.transaction(n => { for (let i = 0; i < n; i++) ins.run(`x${i}`); return n })
    assert.equal(tx(3), 3)
    assert.equal(tx.immediate(2), 2)
    assert.equal(typeof tx.deferred, 'function')
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM t').get().c, 7)
    assert.throws(() => db.prepare('SELECT nope FROM t').get(), /no such column/)
  })

  it('logs only calls at or over the threshold, without bound values', () => {
    const { db, lines, clock } = setup({ sqlSlowMs: 100 })
    const proto = Object.getPrototypeOf(db.prepare('SELECT 1'))
    const realAll = proto.all
    // Make "execution" take a controlled time: the fake clock advances inside the real call.
    let cost = 0
    proto.all = function (...a) { clock.advance(cost); return realAll.apply(this, a) }
    try {
      const stmt = db.prepare("SELECT * FROM t WHERE v = ? OR v = 'secret-literal'")
      cost = 99
      stmt.all('user@example.com')
      assert.equal(lines.length, 0)
      cost = 100
      stmt.all('user@example.com')
    } finally {
      proto.all = realAll
    }
    assert.equal(lines.length, 1)
    assert.match(lines[0], /^\[diag\] slow-sql ms=100 op=all ctx="none" sql="SELECT \* FROM t WHERE v = \? OR v = '\?'"$/)
    assert.doesNotMatch(lines[0], /user@example\.com|secret-literal/)
  })

  it('attributes SQL time to the job context and reports slow jobs', async () => {
    const { diag, db, lines, clock } = setup({ sqlSlowMs: 1e9, slowMs: 2000 })
    const r = await diag.runJob('health.sweep', async () => {
      db.prepare('SELECT 1').get()
      assert.equal(diag.currentContext().sqlCount, 1)
      await new Promise(resolve => setImmediate(resolve))
      db.prepare('SELECT 2').get()
      clock.advance(2500)
      return 'done'
    })
    assert.equal(r, 'done')
    assert.equal(lines.length, 1)
    assert.match(lines[0], /^\[diag\] slow-job ms=2500 sql_ms=0 sql_n=2 status=ok ctx="job:health\.sweep"$/)
  })

  it('does not log fast jobs and passes errors through', async () => {
    const { diag, lines } = setup()
    assert.equal(diag.runJob('quick', () => 7), 7)
    await assert.rejects(diag.runJob('boom', async () => { throw new Error('x') }), /x/)
    assert.equal(lines.length, 0)
  })

  it('runJob is a plain call when disabled', () => {
    const diag = createDiag({ config: readDiagConfig({}), log: () => assert.fail('logged') })
    let store = 'unset'
    assert.equal(diag.runJob('x', () => { store = diag.currentContext(); return 1 }), 1)
    assert.equal(store, undefined)
  })
})

describe('block attribution', () => {
  it('names the context that ran the most SQL in the blocked window', () => {
    const { diag, lines } = setup({ blockMs: 1000 })
    diag.runJob('poll.bazaar', () => diag.recordSql('UPDATE services SET x = 1', 200, 'run'))
    diag.recordSql('SELECT 1', 50, 'get')
    lines.length = 0
    diag.probeTick(1500)
    assert.equal(lines.length, 1)
    assert.match(lines[0], /^\[diag\] block ms=1500 sql_ms=250 top_ctx="job:poll\.bazaar" top_ctx_sql_ms=200 active_jobs="-"$/)
    diag.probeTick(999) // under threshold: nothing, and the window was reset
    diag.probeTick(1000)
    assert.match(lines[1], /block ms=1000 sql_ms=0 top_ctx="-"/)
  })
})

describe('labels', () => {
  it('sqlSnippet masks literals, collapses whitespace and truncates', () => {
    assert.equal(sqlSnippet("SELECT *\n  FROM t WHERE a = 'it''s'"), "SELECT * FROM t WHERE a = '?'")
    const long = sqlSnippet('SELECT ' + 'x, '.repeat(200))
    assert.equal(long.length, 201)
  })
  it('httpLabel uses the route pattern and only query parameter names', () => {
    assert.equal(httpLabel({ method: 'GET', originalUrl: '/api/v1/services/abc123?q=agent.pocket.network&limit=20', baseUrl: '/api/v1', route: { path: '/services/:id' } }),
      'GET /api/v1/services/:id?q,limit')
    assert.equal(httpLabel({ method: 'POST', originalUrl: '/api/v1/register' }), 'POST /api/v1/register')
  })
})

describe('summarizeProfile', () => {
  it('ranks self time and app inclusive time', () => {
    const cf = (functionName, url = '', lineNumber = 0) => ({ functionName, url, lineNumber, columnNumber: 0 })
    const profile = {
      nodes: [
        { id: 1, callFrame: cf('(root)'), children: [2, 5] },
        { id: 2, callFrame: cf('queryServicesHybrid', 'file:///app/src/queries/services.js', 233), children: [3] },
        { id: 3, callFrame: cf('all'), children: [] },
        { id: 5, callFrame: cf('(idle)'), children: [] },
      ],
      samples: [3, 3, 3, 2, 5, 3],
      timeDeltas: [0, 1000, 1000, 1000, 1000, 1000],
    }
    const lines = summarizeProfile(profile)
    assert.match(lines[0], /total_ms=5 samples=6 idle_ms=1 /)
    assert.match(lines[1], /cpu-self #1 ms=3 pct=60\.0 fn="all" at=native/)
    assert.ok(lines.some(l => /cpu-app #1 incl_ms=4 pct=80\.0 fn="queryServicesHybrid" at=src\/queries\/services\.js:234/.test(l)), lines.join('\n'))
  })
})
