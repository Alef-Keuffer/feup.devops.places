import { describe, expect, it } from 'vitest';
import { createClock, systemClock } from '../src/clock.js';

const at = (iso: string) => createClock(() => new Date(iso));

describe('Europe/Lisbon clock', () => {
  it('gives today as YYYY-MM-DD', () => {
    expect(at('2027-06-06T12:00:00Z').today()).toBe('2027-06-06');
  });

  it('rolls over at Lisbon midnight in summer time (UTC+1), not UTC midnight', () => {
    expect(at('2027-07-14T22:59:59Z').today()).toBe('2027-07-14');
    expect(at('2027-07-14T23:00:00Z').today()).toBe('2027-07-15');
  });

  it('rolls over at UTC midnight in winter time (UTC+0)', () => {
    expect(at('2027-01-14T23:59:59Z').today()).toBe('2027-01-14');
    expect(at('2027-01-15T00:00:00Z').today()).toBe('2027-01-15');
  });

  it('stays on the right day across the DST switches', () => {
    // Spring forward: 2027-03-28 01:00 UTC; autumn back: 2027-10-31 01:00 UTC.
    expect(at('2027-03-27T23:30:00Z').today()).toBe('2027-03-27');
    expect(at('2027-03-28T23:30:00Z').today()).toBe('2027-03-29');
    expect(at('2027-10-30T23:30:00Z').today()).toBe('2027-10-31');
    expect(at('2027-10-31T23:30:00Z').today()).toBe('2027-10-31');
  });

  it('system clock reads the real time', () => {
    expect(systemClock.today()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
