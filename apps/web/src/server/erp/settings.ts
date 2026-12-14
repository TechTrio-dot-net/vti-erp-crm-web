import { inArray, sql } from 'drizzle-orm';
import { db } from '../db/index';
import { companySettings } from '../db/schema';
import { caseWhen } from '../lib/batch';
import { SETTINGS_KEY, flushLookups, forget, remember } from './cache';

const TTL_MS = 60 * 60 * 1000;

/** key → value for every setting */
export function allSettings(): Promise<Record<string, unknown>> {
  return remember(SETTINGS_KEY, TTL_MS, async () => {
    const rows = await db.select({ key: companySettings.key, value: companySettings.value }).from(companySettings);
    return Object.fromEntries(rows.map((row) => [row.key, row.value]));
  });
}

export async function getSetting<T>(key: string, fallback: T): Promise<T> {
  const value = (await allSettings())[key];
  return value === undefined || value === null ? fallback : (value as T);
}

export async function getString(key: string, fallback = ''): Promise<string> {
  return String(await getSetting<unknown>(key, fallback));
}

export async function getBoolean(key: string, fallback = false): Promise<boolean> {
  const value = await getSetting<unknown>(key, fallback);
  return value === true || value === 'true' || value === 1 || value === '1';
}

export async function getNumber(key: string, fallback = 0): Promise<number> {
  const value = Number(await getSetting<unknown>(key, fallback));
  return Number.isFinite(value) ? value : fallback;
}

/** Writes the given key → value pairs; unknown keys are ignored */
export async function updateSettings(values: Record<string, unknown>): Promise<void> {
  const keys = Object.keys(values);
  if (!keys.length) return;
  await writeSettings(db, values);
  flushSettings();
}

type Executor = Pick<typeof db, 'update'>;

/**
 * Writes key → value pairs in one UPDATE (a CASE per key) rather than one UPDATE per key.
 * Keys with no row are ignored; `undefined` leaves the stored value as it is.
 */
export async function writeSettings(executor: Executor, values: Record<string, unknown>): Promise<void> {
  const entries = Object.entries(values);
  if (!entries.length) return;
  const toJson = (v: unknown) => (v === undefined ? companySettings.value : v === null ? sql`NULL` : sql`${JSON.stringify(v)}::jsonb`);
  await executor
    .update(companySettings)
    .set({
      value: caseWhen(companySettings.key, entries.map(([k, v]) => [k, toJson(v)]), companySettings.value),
      updatedAt: new Date(),
    })
    .where(inArray(companySettings.key, entries.map(([k]) => k)));
}

/** Clears the settings cache and the dropdown data derived from it */
export function flushSettings(): void {
  forget(SETTINGS_KEY);
  flushLookups();
}
