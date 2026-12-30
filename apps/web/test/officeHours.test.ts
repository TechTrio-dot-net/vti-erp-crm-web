import { describe, expect, it } from 'vitest';
import { isOfficeOpen } from '../src/server/lib/officeHours';

describe('office hours (Mon–Sat, 10:00–19:30 IST)', () => {
  it.each([
    ['2026-12-29T09:59:00+05:30', false],
    ['2026-12-29T10:00:00+05:30', true],
    ['2026-12-29T19:29:00+05:30', true],
    ['2026-12-29T19:30:00+05:30', false],
    ['2027-01-02T12:00:00+05:30', true], // Saturday
    ['2027-01-03T12:00:00+05:30', false], // Sunday
  ])('%s → %s', (at, open) => expect(isOfficeOpen(new Date(at))).toBe(open));
});
