// One Neon database is shared with other projects. Every table Medico owns starts
// with `medico_`. Never read or write a table without that prefix.
//
// MEDICO_LOCAL_DB=1 switches to PGlite (in-process Postgres, files in .local-db/).
// In that mode the Neon driver is never loaded and DATABASE_URL is ignored, so a
// local run can never reach the live database.
const path = require('path');

let sql = null;
let local = null; // Promise<PGlite>

const isLocal = () => process.env.MEDICO_LOCAL_DB === '1';
const hasDb = () => isLocal() || Boolean(process.env.DATABASE_URL);

/** Local data directory. MEDICO_LOCAL_DB_DIR=memory keeps everything in RAM (tests). */
function localDir() {
  const dir = process.env.MEDICO_LOCAL_DB_DIR;
  if (dir === 'memory') return undefined;
  return dir || path.join(__dirname, '..', '..', '.local-db');
}

function localClient() {
  if (!local) {
    local = import('@electric-sql/pglite').then(({ PGlite }) => {
      const dir = localDir();
      return dir ? new PGlite(dir) : new PGlite();
    });
    local.catch(() => { local = null; });
  }
  return local;
}

function neonClient() {
  if (!process.env.DATABASE_URL) throw new Error('Database is not connected (DATABASE_URL is missing).');
  if (!sql) sql = require('@neondatabase/serverless').neon(process.env.DATABASE_URL);
  return sql;
}

/** Parameterised query. Throws on failure; public readers catch and fall back. Returns an array of rows. */
async function query(text, params = []) {
  if (isLocal()) return (await (await localClient()).query(text, params)).rows;
  return neonClient().query(text, params);
}

/**
 * Run several statements as ONE transaction: all succeed or none are kept.
 * `statements` is an array of [text, params] pairs. Returns one rows-array per statement.
 * Neon's HTTP transaction is non-interactive, so a later statement cannot use an earlier
 * result in JavaScript; put any dependent logic in SQL (e.g. a guarded UPDATE).
 */
async function transaction(statements) {
  const list = statements.map((s) => (Array.isArray(s) ? [s[0], s[1] || []] : [s, []]));
  if (isLocal()) {
    const db = await localClient();
    return db.transaction(async (tx) => {
      const out = [];
      for (const [text, params] of list) out.push((await tx.query(text, params)).rows);
      return out;
    });
  }
  const client = neonClient();
  return client.transaction(list.map(([text, params]) => client.query(text, params)));
}

/** Flush and close the local database (no-op for Neon). Lets a script exit cleanly. */
async function close() {
  if (!local) return;
  const db = await local;
  local = null;
  await db.close();
}

/** Reject after `ms` so a slow database never hangs a page render. */
const withTimeout = (promise, ms = 2500) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('Database timed out.')), ms))]);

module.exports = { query, transaction, close, hasDb, isLocal, withTimeout };
