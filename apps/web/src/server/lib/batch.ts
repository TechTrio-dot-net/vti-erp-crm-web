import { sql, type AnyColumn, type SQL } from 'drizzle-orm';

/**
 * Helpers for writing many rows in one statement instead of one query per row (N+1).
 */

/** Splits a list into chunks, keeping each statement well under Postgres' 65,535 bind-parameter limit */
export function chunk<T>(items: T[], size = 1000): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * `CASE key WHEN k1 THEN v1 WHEN k2 THEN v2 … ELSE fallback END` — sets a different value per row in a
 * single UPDATE. Values may be plain parameters or SQL fragments (e.g. with a cast).
 */
export function caseWhen(key: AnyColumn | SQL, pairs: Array<[unknown, unknown]>, fallback: AnyColumn | SQL): SQL {
  return sql`CASE ${key} ${sql.join(
    pairs.map(([k, v]) => sql`WHEN ${k} THEN ${v}`),
    sql` `
  )} ELSE ${fallback} END`;
}

/**
 * The first of `base`, `base{sep}2`, `base{sep}3`… not in `taken`. Pair it with one query that loads every
 * existing value starting with `base`, instead of probing the database once per candidate.
 */
export function firstFree(base: string, sep: string, taken: Iterable<string | null>): string {
  const used = new Set(taken);
  let candidate = base;
  for (let i = 2; used.has(candidate); i++) candidate = `${base}${sep}${i}`;
  return candidate;
}

/** Escapes LIKE wildcards so a value can be used as a literal prefix: `${likePrefix(base)}%` */
export function likePrefix(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}
