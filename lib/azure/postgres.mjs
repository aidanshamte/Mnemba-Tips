import pg from 'pg';
import {readFileSync} from 'node:fs';

// D1 exposes INTEGER and COUNT as JavaScript numbers. Refuse lossy conversion.
pg.types.setTypeParser(20, value => {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error('PostgreSQL integer exceeds safe JavaScript range');
  return number;
});

export function translateSQL(sql) {
  // Only the SQLite dialect used by this application is supported.
  let translated = sql.replace(/json_extract\(\s*([\w.]+)\s*,\s*'\$\.([\w.]+)'\s*\)/gi,
    (_, column, path) => `(${column}::jsonb #>> '{${path.split('.').join(',')}}')`);
  const ignore = /^\s*INSERT OR IGNORE\b/i.test(translated);
  let parameter = 0;
  translated = translated.split(/('(?:''|[^'])*'|"(?:""|[^"])*"|`[^`]*`|--[^\n]*|\/\*[\s\S]*?\*\/)/g).map((part, index) => {
    if (index % 2) return part.startsWith('`') ? '"' + part.slice(1, -1) + '"' : part;
    return part.replace(/INSERT OR IGNORE/gi, 'INSERT')
      .replace(/\bINTEGER\b/gi, 'BIGINT')
      .replace(/\bREAL\b/gi, 'DOUBLE PRECISION')
      .replace(/\bLIKE\b/gi, 'ILIKE')
      .replace(/\browid\b/gi, '_sqlite_rowid')
      .replace(/\bMAX\(0,remaining-1\)/gi, 'GREATEST(0,remaining-1)')
      .replace(/\bMIN\(provider_limits.remaining,excluded.remaining\)/gi, 'LEAST(provider_limits.remaining,excluded.remaining)')
      .replace(/\b([a-z_]+[A-Z][a-zA-Z_]*)\b/g, '"$1"')
      .replace(/\?/g, () => '$' + (++parameter));
  }).join('');
  if (ignore) translated = translated.replace(/;\s*$/, '') + ' ON CONFLICT DO NOTHING';
  return translated;
}

export function postgresDatabase(pool) {
  async function execute(sql, args) {
    if (!/^\s*INSERT INTO api_request_usage\b/i.test(sql)) return pool.query(translateSQL(sql), args);
    // SQLite serializes writers; PostgreSQL needs an explicit cross-category budget lock.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(714026)');
      const result = await client.query(translateSQL(sql), args);
      await client.query('COMMIT'); return result;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
  const statement = (sql, args = []) => ({
    sql, args,
    bind(...values) { return statement(sql, values); },
    async all() { const result = await execute(sql, args); return { results: result.rows, success: true, meta: { changes: result.rowCount } }; },
    async first(column) { const row = (await this.all()).results[0] ?? null; return column ? row?.[column] ?? null : row; },
    async run() { return this.all(); },
    async raw() { return (await pool.query({ text: translateSQL(sql), values: args, rowMode: 'array' })).rows; },
  });
  return {
    prepare: sql => statement(sql),
    /** Streams a SELECT through a read-only server-side cursor, one page at a time, in the query's own row order. */
    async *iterate(sql, args = [], pageSize = 5000) {
      if (!/^\s*SELECT\b/i.test(sql)) throw new Error('iterate() is for SELECT statements only');
      const client = await pool.connect();
      let open = false;
      try {
        await client.query('BEGIN READ ONLY'); open = true;
        // Plan exactly as the same query outside a cursor (default 0.1 favours fast-start plans, which can return rows
        // in a different order where the query leaves order or ties open; several callers depend on that order).
        await client.query('SET LOCAL cursor_tuple_fraction = 1');
        await client.query('DECLARE mnemba_iter NO SCROLL CURSOR FOR ' + translateSQL(sql), args);
        for (;;) {
          const { rows } = await client.query(`FETCH ${Number(pageSize)} FROM mnemba_iter`);
          if (rows.length) yield rows;
          if (rows.length < pageSize) break;
        }
        await client.query('COMMIT'); open = false;
      } finally {
        // Early exit (caller stopped, deadline) or error: end the transaction, which also closes the cursor.
        if (open) await client.query('ROLLBACK').catch(() => {});
        client.release();
      }
    },
    async batch(statements) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        if (statements.some(s => /^\s*INSERT INTO api_request_usage\b/i.test(s.sql))) await client.query('SELECT pg_advisory_xact_lock(714026)');
        const results = [];
        for (const s of statements) { const r = await client.query(translateSQL(s.sql), s.args); results.push({ results: r.rows, success: true, meta: { changes: r.rowCount } }); }
        await client.query('COMMIT'); return results;
      } catch (error) { await client.query('ROLLBACK'); throw error; }
      finally { client.release(); }
    },
  };
}

export function createPool(connectionString = process.env.DATABASE_URL) {
  if (!connectionString) throw new Error('DATABASE_URL is required');
  const url = new URL(connectionString);
  const local = ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
  // TLS must verify the managed PostgreSQL server certificate.
  url.searchParams.delete('sslmode');
  const schema = process.env.MNEMBA_DATABASE_SCHEMA ?? 'public';
  if (!/^[a-z][a-z0-9_]{0,40}$/.test(schema)) throw new Error('Invalid database schema');
  // MNEMBA_PG_CA_FILE: PEM bundle of the provider's public CA when its server certificate does not chain to Node's
  // default roots (Heroku Postgres on Amazon RDS: config/rds-global-bundle.pem). Verification stays ON either way.
  // MNEMBA_PG_POOL_MAX: per-process pool size (default 5) for plans with a small connection limit (Heroku Essential: 20).
  const caFile = process.env.MNEMBA_PG_CA_FILE, max = Number(process.env.MNEMBA_PG_POOL_MAX ?? 5);
  if (!Number.isInteger(max) || max < 1 || max > 20) throw new Error('Invalid MNEMBA_PG_POOL_MAX');
  const pool = new pg.Pool({ options: '-c search_path=' + schema + ',public', connectionString: url.toString(), max, connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 30000, statement_timeout: 60000, ssl: local ? false : { rejectUnauthorized: true, ...(caFile ? { ca: readFileSync(caFile, 'utf8') } : {}) } });
  // An idle client terminated by the server (Azure maintenance restart: 57P01 "administrator command") emits 'error'
  // on the pool. Unhandled, that crashes the whole process (production 2026-11-27 12:01). The pool discards the
  // client and the next query reconnects; only the error code is logged (never the connection string).
  pool.on('error', error => console.error('mnemba_pg_idle_error', describeError(error)));
  return pool;
}

/** Loggable description of a database error: code, severity and class only (messages can carry host names). */
export function describeError(error) {
  return JSON.stringify({ name: error?.name ?? 'Error', code: error?.code ?? null, severity: error?.severity ?? null, routine: error?.routine ?? null });
}
