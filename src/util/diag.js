// Event-loop blocking diagnostics (2026-12-01 outage).
//
// better-sqlite3 is synchronous, so any slow statement, transaction or JS loop holds the only
// thread and every HTTP request waits behind it. This module measures what holds it. Railway
// logs are the only output we can read, so everything goes to stdout as one line per event
// with a greppable `[diag]` prefix.
//
// Off by default. With DIAG_ENABLED unset, instrumentDatabase() returns the database untouched,
// runJob() is a plain call, the HTTP middleware is not registered and no timers start.
// DIAG_CPU_PROFILE_SECONDS works on its own (one profile, then nothing).
//
// Privacy: SQL is logged as prepared text with string literals masked and no bound values;
// request context is method + route pattern + query-parameter NAMES only.

import { AsyncLocalStorage } from 'node:async_hooks'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'

function num(value, dflt) {
  if (value === undefined || value === null || value === '') return dflt
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : dflt
}

export function readDiagConfig(env = process.env) {
  return {
    enabled: env.DIAG_ENABLED === '1' || env.DIAG_ENABLED === 'true',
    sqlSlowMs: num(env.DIAG_SQL_SLOW_MS, 250),
    slowMs: num(env.DIAG_SLOW_MS, 2000),
    lagIntervalMs: num(env.DIAG_LAG_INTERVAL_MS, 30_000),
    blockMs: num(env.DIAG_BLOCK_MS, 1000),
    cpuProfileSeconds: num(env.DIAG_CPU_PROFILE_SECONDS, 0),
    cpuProfileDelayMs: num(env.DIAG_CPU_PROFILE_DELAY_MS, 60_000),
  }
}

const SQL_SNIPPET_LEN = 200
const PROBE_MS = 500
const MAX_BLOCK_LINES_PER_INTERVAL = 60
const NONE = Symbol('no-context')
const INSTRUMENTED = Symbol('diag-instrumented')

/** Prepared SQL for a log line: string literals masked, whitespace collapsed, truncated. */
export function sqlSnippet(source) {
  const s = String(source ?? '')
    .replace(/'(?:[^']|'')*'/g, "'?'")
    .replace(/\s+/g, ' ')
    .trim()
  return s.length > SQL_SNIPPET_LEN ? s.slice(0, SQL_SNIPPET_LEN) + '…' : s
}

/** "GET /api/v1/services/:id?q,limit" — route pattern when matched, query param names only. */
export function httpLabel(req) {
  const url = req.originalUrl || req.url || ''
  const qi = url.indexOf('?')
  let path
  if (req.route && req.route.path !== undefined) path = (req.baseUrl || '') + String(req.route.path)
  else path = qi === -1 ? url : url.slice(0, qi)
  if (path.length > 120) path = path.slice(0, 120) + '…'
  let keys = ''
  if (qi !== -1) {
    const names = []
    for (const k of new URLSearchParams(url.slice(qi + 1)).keys()) {
      const clean = k.replace(/[^\w.-]/g, '').slice(0, 30)
      if (clean && !names.includes(clean)) names.push(clean)
      if (names.length >= 8) break
    }
    if (names.length) keys = '?' + names.join(',')
  }
  return `${req.method} ${path}${keys}`
}

export function contextLabel(store) {
  if (!store) return 'none'
  if (store.kind === 'job') return `job:${store.name}`
  return httpLabel(store.req)
}

const fmt = ms => Math.round(ms)

/**
 * Build a diagnostics instance. The module exports one built from process.env; tests build
 * their own with a fake config, logger and clock.
 */
export function createDiag({ config = readDiagConfig(), log = (line) => console.log(line), now = () => performance.now() } = {}) {
  const als = new AsyncLocalStorage()
  const activeJobs = new Set()
  // SQL time per context since the last probe tick: attributes a detected block to whoever ran SQL in it.
  let windowSql = new Map()
  let windowSqlMs = 0
  let intervalSqlMs = 0

  function recordSql(source, ms, op) {
    const store = als.getStore()
    if (store) { store.sqlMs += ms; store.sqlCount++ }
    const key = store || NONE
    windowSql.set(key, (windowSql.get(key) || 0) + ms)
    windowSqlMs += ms
    intervalSqlMs += ms
    if (ms >= config.sqlSlowMs) {
      log(`[diag] slow-sql ms=${fmt(ms)} op=${op} ctx="${contextLabel(store)}" sql="${sqlSnippet(source)}"`)
    }
  }

  function timed(fn, self, args, source, op) {
    const t = now()
    try {
      return fn.apply(self, args)
    } finally {
      recordSql(source, now() - t, op)
    }
  }

  function* timedIterator(it, source) {
    let ms = 0
    let done = false
    try {
      while (true) {
        const t = now()
        let r
        try { r = it.next() } finally { ms += now() - t }
        if (r.done) { done = true; return r.value }
        yield r.value
      }
    } finally {
      if (!done && typeof it.return === 'function') it.return()
      recordSql(source, ms, 'iterate')
    }
  }

  function instrumentStatement(stmt, source) {
    for (const op of ['run', 'get', 'all']) {
      const orig = stmt[op]
      stmt[op] = function (...args) { return timed(orig, stmt, args, source, op) }
    }
    const iterate = stmt.iterate
    stmt.iterate = function (...args) { return timedIterator(iterate.apply(stmt, args), source) }
    return stmt
  }

  function wrapTransaction(tx) {
    const variants = {}
    for (const v of ['default', 'deferred', 'immediate', 'exclusive']) {
      const fn = v === 'default' ? tx : tx[v]
      // Logged when slow, not added to context SQL time: the statements inside already were.
      variants[v] = function (...args) {
        const t = now()
        try {
          return fn.apply(this, args)
        } finally {
          const ms = now() - t
          if (ms >= config.sqlSlowMs) log(`[diag] slow-sql ms=${fmt(ms)} op=tx-${v} ctx="${contextLabel(als.getStore())}" sql="<transaction>"`)
        }
      }
    }
    for (const v of Object.keys(variants)) {
      for (const w of ['deferred', 'immediate', 'exclusive']) variants[v][w] = variants[w]
      variants[v].default = variants.default
      variants[v].database = tx.database
    }
    return variants.default
  }

  /** Wrap prepare/exec/pragma/transaction on one better-sqlite3 Database. No-op when disabled. */
  function instrumentDatabase(db) {
    if (!config.enabled || db[INSTRUMENTED]) return db
    const prepare = db.prepare
    db.prepare = function (source, ...rest) {
      return instrumentStatement(prepare.call(db, source, ...rest), source)
    }
    const exec = db.exec
    db.exec = function (source) { return timed(exec, db, [source], source, 'exec') }
    const pragma = db.pragma
    db.pragma = function (source, ...rest) { return timed(pragma, db, [source, ...rest], `PRAGMA ${source}`, 'pragma') }
    const transaction = db.transaction
    db.transaction = function (fn) { return wrapTransaction(transaction.call(db, fn)) }
    Object.defineProperty(db, INSTRUMENTED, { value: true })
    return db
  }

  function finishLine(kind, store, extra = '') {
    return `[diag] ${kind} ms=${fmt(now() - store.start)} sql_ms=${fmt(store.sqlMs)} sql_n=${store.sqlCount}${extra} ctx="${contextLabel(store)}"`
  }

  /** Run a scheduler job inside a named context; logs it when it takes longer than slowMs. */
  function runJob(name, fn) {
    if (!config.enabled) return fn()
    const store = { kind: 'job', name, start: now(), sqlMs: 0, sqlCount: 0 }
    activeJobs.add(store)
    const finish = (status) => {
      activeJobs.delete(store)
      if (now() - store.start >= config.slowMs) log(finishLine('slow-job', store, ` status=${status}`))
    }
    let result
    try {
      result = als.run(store, fn)
    } catch (err) {
      finish('error')
      throw err
    }
    if (result && typeof result.then === 'function') {
      return result.then(v => { finish('ok'); return v }, err => { finish('error'); throw err })
    }
    finish('ok')
    return result
  }

  function httpMiddleware(req, res, next) {
    const store = { kind: 'http', req, start: now(), sqlMs: 0, sqlCount: 0 }
    let done = false
    const finish = () => {
      if (done) return
      done = true
      if (now() - store.start >= config.slowMs) {
        log(finishLine('slow-request', store, ` status=${res.statusCode} finished=${res.writableFinished ? 1 : 0}`))
      }
    }
    res.once('finish', finish)
    res.once('close', finish)
    als.run(store, next)
  }

  /** Called every PROBE_MS: `driftMs` is how late the tick fired. Exposed for tests. */
  let blocks = 0
  let blockLines = 0
  let worstBlock = 0
  function probeTick(driftMs) {
    if (driftMs >= config.blockMs) {
      blocks++
      worstBlock = Math.max(worstBlock, driftMs)
      if (blockLines < MAX_BLOCK_LINES_PER_INTERVAL) {
        blockLines++
        let topKey = null
        let topMs = 0
        for (const [k, ms] of windowSql) if (ms > topMs) { topKey = k; topMs = ms }
        const top = topKey === null ? '-' : contextLabel(topKey === NONE ? null : topKey)
        log(`[diag] block ms=${fmt(driftMs)} sql_ms=${fmt(windowSqlMs)} top_ctx="${top}" top_ctx_sql_ms=${fmt(topMs)} active_jobs="${jobsSummary()}"`)
      }
    }
    windowSql = new Map()
    windowSqlMs = 0
  }

  function jobsSummary() {
    const parts = []
    for (const s of activeJobs) parts.push(`${s.name}:${Math.round((now() - s.start) / 1000)}s/sql=${Math.round(s.sqlMs / 1000)}s`)
    return parts.join(',') || '-'
  }

  const timers = []
  function startLagMonitor() {
    const h = monitorEventLoopDelay({ resolution: 20 })
    h.enable()
    let last = now()
    const probe = setInterval(() => {
      const t = now()
      probeTick(t - last - PROBE_MS)
      last = t
    }, PROBE_MS)
    probe.unref?.()
    const report = setInterval(() => {
      const mem = process.memoryUsage()
      log(`[diag] loop p50=${fmt(h.percentile(50) / 1e6)} p99=${fmt(h.percentile(99) / 1e6)} max=${fmt(h.max / 1e6)} blocks_over_${config.blockMs}ms=${blocks} worst_block=${fmt(worstBlock)} sql_ms=${fmt(intervalSqlMs)} rss_mb=${fmt(mem.rss / 1048576)} heap_mb=${fmt(mem.heapUsed / 1048576)} active_jobs="${jobsSummary()}"`)
      h.reset()
      blocks = 0
      blockLines = 0
      worstBlock = 0
      intervalSqlMs = 0
    }, config.lagIntervalMs)
    report.unref?.()
    timers.push(probe, report)
  }

  async function runCpuProfile(seconds) {
    const inspector = await import('node:inspector')
    const session = new inspector.Session()
    session.connect()
    const post = (method, params = {}) => new Promise((resolve, reject) =>
      session.post(method, params, (err, r) => (err ? reject(err) : resolve(r))))
    try {
      await post('Profiler.enable')
      await post('Profiler.setSamplingInterval', { interval: 1000 }) // µs
      await post('Profiler.start')
      log(`[diag] cpu-profile started seconds=${seconds}`)
      await new Promise(resolve => setTimeout(resolve, seconds * 1000).unref?.())
      const { profile } = await post('Profiler.stop')
      for (const line of summarizeProfile(profile)) log(line)
    } finally {
      session.disconnect()
    }
  }

  function start() {
    if (config.enabled) {
      log(`[diag] enabled sql_slow_ms=${config.sqlSlowMs} slow_ms=${config.slowMs} block_ms=${config.blockMs} lag_interval_ms=${config.lagIntervalMs}`)
      startLagMonitor()
    }
    if (config.cpuProfileSeconds > 0) {
      log(`[diag] cpu-profile scheduled delay_ms=${config.cpuProfileDelayMs} seconds=${config.cpuProfileSeconds}`)
      const t = setTimeout(() => {
        runCpuProfile(config.cpuProfileSeconds).catch(err => log(`[diag] cpu-profile failed: ${err.message}`))
      }, config.cpuProfileDelayMs)
      t.unref?.()
      timers.push(t)
    }
  }

  function stop() {
    for (const t of timers) clearInterval(t)
    timers.length = 0
  }

  return { config, als, recordSql, instrumentDatabase, runJob, httpMiddleware, probeTick, start, stop, currentContext: () => als.getStore() }
}

function shortUrl(url) {
  if (!url) return 'native'
  let u = url.replace(/^file:\/\//, '')
  const i = Math.max(u.lastIndexOf('/src/'), u.lastIndexOf('/node_modules/'))
  if (i !== -1) u = u.slice(i + 1)
  return u
}

/**
 * Summarise a V8 CPU profile as log lines: totals, top functions by self time, and the
 * app (src/) functions with the most inclusive time — those name the hot path when the
 * self time sits in a native better-sqlite3 call.
 */
export function summarizeProfile(profile, { top = 25, appTop = 15 } = {}) {
  const nodes = profile.nodes || []
  const samples = profile.samples || []
  const deltas = profile.timeDeltas || []
  const byId = new Map(nodes.map(n => [n.id, n]))
  const parent = new Map()
  for (const n of nodes) for (const c of n.children || []) parent.set(c, n.id)

  const selfUs = new Map()
  let totalUs = 0
  for (let i = 0; i < samples.length; i++) {
    // A sample lasts until the next one: deltas[i + 1] is its duration.
    const d = Math.max(0, deltas[i + 1] ?? 0)
    totalUs += d
    selfUs.set(samples[i], (selfUs.get(samples[i]) || 0) + d)
  }

  const keyOf = n => {
    const cf = n.callFrame || {}
    return `${cf.functionName || '(anonymous)'}\t${shortUrl(cf.url)}${cf.url ? ':' + (cf.lineNumber + 1) : ''}`
  }
  const isApp = n => {
    const url = n.callFrame?.url || ''
    return url.includes('/src/') && !url.includes('node_modules') && !url.includes('/src/util/diag.js')
  }

  const selfByKey = new Map()
  const special = { '(idle)': 0, '(garbage collector)': 0, '(program)': 0 }
  for (const [id, us] of selfUs) {
    const n = byId.get(id)
    if (!n) continue
    const name = n.callFrame?.functionName
    if (name in special) special[name] += us
    const k = keyOf(n)
    selfByKey.set(k, (selfByKey.get(k) || 0) + us)
  }

  // Inclusive time for app frames: each sampled node's time counts once per distinct app frame above it.
  const chainCache = new Map()
  const appChain = id => {
    if (chainCache.has(id)) return chainCache.get(id)
    const n = byId.get(id)
    const up = parent.has(id) ? appChain(parent.get(id)) : []
    const chain = n && isApp(n) && !up.includes(keyOf(n)) ? [...up, keyOf(n)] : up
    chainCache.set(id, chain)
    return chain
  }
  const inclByKey = new Map()
  for (const [id, us] of selfUs) for (const k of appChain(id)) inclByKey.set(k, (inclByKey.get(k) || 0) + us)

  const ms = us => Math.round(us / 1000)
  const pct = us => (totalUs ? (100 * us / totalUs).toFixed(1) : '0.0')
  const lines = [`[diag] cpu-profile total_ms=${ms(totalUs)} samples=${samples.length} idle_ms=${ms(special['(idle)'])} gc_ms=${ms(special['(garbage collector)'])} program_ms=${ms(special['(program)'])}`]
  const sorted = m => [...m.entries()].sort((a, b) => b[1] - a[1])
  sorted(selfByKey).slice(0, top).forEach(([k, us], i) => {
    const sp = k.indexOf('\t')
    lines.push(`[diag] cpu-self #${i + 1} ms=${ms(us)} pct=${pct(us)} fn="${k.slice(0, sp)}" at=${k.slice(sp + 1)}`)
  })
  sorted(inclByKey).slice(0, appTop).forEach(([k, us], i) => {
    const sp = k.indexOf('\t')
    lines.push(`[diag] cpu-app #${i + 1} incl_ms=${ms(us)} pct=${pct(us)} fn="${k.slice(0, sp)}" at=${k.slice(sp + 1)}`)
  })
  return lines
}

export const diag = createDiag()
export const diagConfig = diag.config
export const instrumentDatabase = diag.instrumentDatabase
export const runJob = diag.runJob
export const diagHttpMiddleware = diag.httpMiddleware
export const startDiagnostics = diag.start
