/**
 * Copies the live database into the local one (`pnpm db:local`) so changes can be tested on real data.
 *
 *   pnpm --filter @voicetunes/web db:copy-live
 *
 * - Live is only read: the session is READ ONLY, so this script cannot change it.
 * - The previous local database is kept as voicetunes_before_<timestamp> (drop it when you no longer need it).
 * - The local schema comes from this checkout's migrations (./drizzle); data is copied table by table for the
 *   columns both sides have. Live's URL comes from .env.local, local's from .env.development.local.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { execFileSync } from 'child_process';
import pg from 'pg';

const LOCAL_ADMIN = 'postgresql://postgres:postgres@localhost:5433/postgres';
const LOCAL_DB = 'voicetunes';
const LOCAL_URL = `postgresql://postgres:postgres@localhost:5433/${LOCAL_DB}?sslmode=disable`;
const BATCH = 500;

function liveUrl(): string {
  const text = readFileSync(join(process.cwd(), '.env.local'), 'utf8');
  const url = text.match(/^DATABASE_URL=(.*)$/m)?.[1]?.trim().replace(/^["']|["']$/g, '');
  if (!url) throw new Error('DATABASE_URL not found in .env.local');
  if (/localhost|127\.0\.0\.1/.test(url)) throw new Error('.env.local points at a local database, not live');
  return url;
}

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;

async function main() {
  const live = new pg.Client({ connectionString: liveUrl(), options: '-c default_transaction_read_only=on' });
  await live.connect();
  await live.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); // one consistent snapshot of live
  console.log('Connected to live (read only).');

  // 1. Fresh local database, keeping the old one
  const admin = new pg.Client({ connectionString: LOCAL_ADMIN });
  await admin.connect();
  const exists = (await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [LOCAL_DB])).rowCount;
  if (exists) {
    const backup = `${LOCAL_DB}_before_${new Date().toISOString().replace(/\D/g, '').slice(0, 12)}`;
    await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [LOCAL_DB]);
    await admin.query(`ALTER DATABASE ${q(LOCAL_DB)} RENAME TO ${q(backup)}`);
    console.log(`Previous local database kept as ${backup}.`);
  }
  await admin.query(`CREATE DATABASE ${q(LOCAL_DB)}`);
  await admin.end();

  // 2. Schema from this checkout's migrations
  execFileSync('npx', ['tsx', 'src/server/scripts/migrate.ts'], {
    stdio: 'inherit',
    shell: true,
    env: { ...process.env, DATABASE_URL: LOCAL_URL },
  });

  const local = new pg.Client({ connectionString: LOCAL_URL });
  await local.connect();
  // Skip foreign-key and trigger checks while loading, so table order doesn't matter
  await local.query("SET session_replication_role = 'replica'");

  const tablesSql = `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`;
  const liveTables = new Set((await live.query(tablesSql)).rows.map((r) => r.table_name as string));
  const localTables = (await local.query(tablesSql)).rows.map((r) => r.table_name as string);
  const columnsOf = async (c: pg.Client, table: string) =>
    (await c.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND is_generated = 'NEVER' ORDER BY ordinal_position`, [table])).rows.map((r) => r.column_name as string);

  // Empty every table once up front (migrations may seed rows). Truncating table by table with CASCADE
  // would wipe tables that were already copied through their foreign keys.
  if (localTables.length) await local.query(`TRUNCATE ${localTables.map(q).join(', ')}`);

  const report: Array<{ table: string; rows: number; note?: string }> = [];
  for (const table of localTables) {
    if (!liveTables.has(table)) {
      report.push({ table, rows: 0, note: 'not in live (new in this checkout)' });
      continue;
    }
    const liveCols = new Set(await columnsOf(live, table));
    const cols = (await columnsOf(local, table)).filter((c) => liveCols.has(c));
    const jsonCols = new Set(
      (await local.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND data_type IN ('json', 'jsonb')`, [table])).rows.map((r) => r.column_name as string)
    );
    const missing = [...liveCols].filter((c) => !cols.includes(c));
    const colList = cols.map(q).join(', ');
    let copied = 0;
    const cursor = `c_${table}`;
    await live.query(`DECLARE ${q(cursor)} NO SCROLL CURSOR FOR SELECT ${colList} FROM ${q(table)}`);
    for (;;) {
      const { rows } = await live.query(`FETCH ${BATCH} FROM ${q(cursor)}`);
      if (!rows.length) break;
      const values: unknown[] = [];
      const tuples = rows.map((row, r) => `(${cols.map((c, i) => {
        const v = row[c];
        values.push(jsonCols.has(c) && v !== null ? JSON.stringify(v) : v);
        return `$${r * cols.length + i + 1}`;
      }).join(', ')})`);
      await local.query(`INSERT INTO ${q(table)} (${colList}) VALUES ${tuples.join(', ')}`, values);
      copied += rows.length;
    }
    await live.query(`CLOSE ${q(cursor)}`);
    report.push({ table, rows: copied, ...(missing.length && { note: `live-only columns skipped: ${missing.join(', ')}` }) });
    process.stdout.write(`  ${table}: ${copied}\n`);
  }
  for (const t of liveTables) if (!localTables.includes(t)) report.push({ table: t, rows: 0, note: 'in live only — not copied (no migration here)' });

  // 3. Sequences follow the copied ids
  const seqs = await local.query(`
    SELECT s.relname AS seq, t.relname AS tbl, a.attname AS col
    FROM pg_class s JOIN pg_depend d ON d.objid = s.oid JOIN pg_class t ON t.oid = d.refobjid
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
    WHERE s.relkind = 'S' AND t.relnamespace = 'public'::regnamespace`);
  for (const s of seqs.rows) {
    await local.query(`SELECT setval(${`'${q(s.seq)}'`}, COALESCE((SELECT max(${q(s.col)}) FROM ${q(s.tbl)}), 0) + 1, false)`);
  }

  // 4. Every copied table must hold exactly what was read from live
  const mismatched: string[] = [];
  for (const r of report.filter((r) => !r.note?.startsWith('in live only'))) {
    const { rows } = await local.query(`SELECT count(*)::int AS n FROM ${q(r.table)}`);
    if (rows[0].n !== r.rows) mismatched.push(`${r.table} (copied ${r.rows}, local has ${rows[0].n})`);
  }
  if (mismatched.length) throw new Error(`Row counts differ: ${mismatched.join('; ')}`);

  await local.query("SET session_replication_role = 'origin'");
  await live.query('ROLLBACK');
  await live.end();
  await local.end();

  console.log('\nDone. Notes:');
  for (const r of report.filter((r) => r.note)) console.log(`  ${r.table}: ${r.note}`);
  console.log(`  ${report.reduce((n, r) => n + r.rows, 0)} rows in ${report.filter((r) => r.rows).length} tables.`);
}

main().catch((err) => {
  console.error('Copy failed:', (err as Error).message);
  process.exit(1);
});
