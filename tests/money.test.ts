import { describe, expect, it } from 'vitest';
import { bookingAmount, formatAmount, parseAmount } from '../src/money.js';

describe('EUR amounts', () => {
  it('parses an Amount string into integer cents', () => {
    expect(parseAmount('800.00')).toBe(80000);
    expect(parseAmount('0.10')).toBe(10);
    expect(parseAmount('9999999999.99')).toBe(999999999999);
  });

  it('formats cents as an Amount string with two decimals', () => {
    expect(formatAmount(80000)).toBe('800.00');
    expect(formatAmount(5)).toBe('0.05');
    expect(formatAmount(0)).toBe('0.00');
    expect(formatAmount(999999999999)).toBe('9999999999.99');
  });

  it.each(['800', '800.0', '-1.00', '01.00', '1,00', ' 1.00', 'abc', ''])(
    'rejects malformed Amount %j',
    (s) => {
      expect(() => parseAmount(s)).toThrow(/Amount/);
    },
  );

  it('rejects cents that are not a non-negative integer', () => {
    expect(() => formatAmount(1.5)).toThrow();
    expect(() => formatAmount(-1)).toThrow();
  });

  it('multiplies days by the price per day without floating-point drift', () => {
    // 0.1 * 3 is 0.30000000000000004 in floating point.
    expect(bookingAmount(3, '0.10')).toBe('0.30');
    expect(bookingAmount(3, '19.99')).toBe('59.97');
    expect(bookingAmount(1, '800.00')).toBe('800.00');
  });

  it('rejects a day count that is not a positive integer', () => {
    expect(() => bookingAmount(0, '1.00')).toThrow();
    expect(() => bookingAmount(1.5, '1.00')).toThrow();
  });

  it('rejects an amount over NUMERIC(12, 2)', () => {
    expect(() => parseAmount('10000000000.00')).toThrow(/NUMERIC/);
    expect(() => bookingAmount(2, '9999999999.99')).toThrow(/NUMERIC/);
  });
});
