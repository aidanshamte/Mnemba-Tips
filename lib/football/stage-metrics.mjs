// Per-stage resource accounting for scheduled runs: process memory (RSS, JS heap, external/array buffers) before,
// after and at the sampled peak of each stage, database work (statements, rows returned, time in queries) and the
// heaviest statements by rows. One `mnemba_stage_mem` line per stage; never logs parameters or row contents.
const MB = 1024 * 1024, mb = n => Math.round(n / MB);

export function memorySnapshot() {
  const m = process.memoryUsage();
  return {rssMB: mb(m.rss), heapMB: mb(m.heapUsed), heapTotalMB: mb(m.heapTotal), externalMB: mb(m.external), arrayBuffersMB: mb(m.arrayBuffers)};
}

export function createStageMeter({sampleMs = 200, log = line => console.log(line), clock = Date.now} = {}) {
  let stage = null, peak = null, timer = null, db = null;
  const runPeak = {rssMB: 0, heapMB: 0, stage: null};
  const sample = () => {
    const s = memorySnapshot();
    if (peak && s.rssMB > peak.rssMB) peak = s;
    if (s.rssMB > runPeak.rssMB) Object.assign(runPeak, {rssMB: s.rssMB, stage: stage?.name ?? null});
    if (s.heapMB > runPeak.heapMB) runPeak.heapMB = s.heapMB;
  };
  const statementKey = sql => String(sql).replace(/\s+/g, ' ').trim().slice(0, 90);
  return {
    /** Wrap a D1-style database: counts statements, rows and query time for the current stage. */
    wrapDatabase(base) {
      const record = (sql, started, rows) => {
        if (!db) return;
        const ms = clock() - started; db.statements++; db.rows += rows; db.ms += ms;
        const k = statementKey(sql), e = db.top.get(k) ?? {rows: 0, ms: 0, n: 0}; e.rows += rows; e.ms += ms; e.n++; db.top.set(k, e);
      };
      const wrap = (statement, sql) => new Proxy(statement, {get(target, key) {
        if (key === 'bind') return (...args) => wrap(target.bind(...args), sql);
        if (key === 'all') return async (...a) => { const t = clock(), r = await target.all(...a); record(sql, t, r?.results?.length ?? 0); return r; };
        if (key === 'first') return async (...a) => { const t = clock(), r = await target.first(...a); record(sql, t, r == null ? 0 : 1); return r; };
        if (key === 'raw') return async (...a) => { const t = clock(), r = await target.raw(...a); record(sql, t, r?.length ?? 0); return r; };
        if (key === 'run') return async (...a) => { const t = clock(), r = await target.run(...a); record(sql, t, 0); return r; };
        return Reflect.get(target, key);
      }});
      return {prepare: sql => wrap(base.prepare(sql), sql), batch: statements => base.batch(statements),
        ...(base.iterate ? {async *iterate(sql, args, size) { for await (const page of base.iterate(sql, args, size)) { record(sql, clock(), page.length); yield page; } }} : {})};
    },
    begin(name) {
      const before = memorySnapshot();
      stage = {name, started: clock(), before}; peak = {...before};
      db = {statements: 0, rows: 0, ms: 0, top: new Map()};
      if (!timer) { timer = setInterval(sample, sampleMs); timer.unref?.(); }
    },
    end(extra = {}) {
      if (!stage) return null;
      sample();
      const after = memorySnapshot(), top = [...db.top.entries()].sort((a, b) => b[1].rows - a[1].rows).slice(0, 3)
        .map(([sql, e]) => ({sql, rows: e.rows, ms: e.ms, n: e.n}));
      const line = {stage: stage.name, ms: clock() - stage.started, before: stage.before, after, peak,
        retainedMB: after.heapMB - stage.before.heapMB, db: {statements: db.statements, rows: db.rows, ms: db.ms, top}, ...extra};
      log('mnemba_stage_mem ' + JSON.stringify(line));
      stage = null; db = null;
      return line;
    },
    finish() { sample(); clearInterval(timer); timer = null; const r = {...runPeak, now: memorySnapshot()}; log('mnemba_run_mem ' + JSON.stringify(r)); return r; },
  };
}
