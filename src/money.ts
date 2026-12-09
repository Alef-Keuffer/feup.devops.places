// EUR amounts travel as OpenAPI `Amount` strings ("800.00"), the same text pg returns for
// NUMERIC(12, 2). Arithmetic happens in integer cents, which stay exact far past that range.

const AMOUNT = /^(0|[1-9][0-9]*)\.[0-9]{2}$/;
const MAX_CENTS = 999_999_999_999; // NUMERIC(12, 2) tops out at 9999999999.99.

/** Parses an `Amount` string into integer cents. */
export function parseAmount(amount: string): number {
  if (!AMOUNT.test(amount)) throw new RangeError(`Not an Amount: ${JSON.stringify(amount)}`);
  const cents = Number(amount.replace('.', ''));
  if (cents > MAX_CENTS) throw new RangeError(`Amount exceeds NUMERIC(12, 2): ${amount}`);
  return cents;
}

/** Formats integer cents as an `Amount` string. */
export function formatAmount(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents < 0) throw new RangeError(`Not a cent count: ${cents}`);
  if (cents > MAX_CENTS) throw new RangeError(`Amount exceeds NUMERIC(12, 2): ${cents} cents`);
  const s = String(cents).padStart(3, '0');
  return `${s.slice(0, -2)}.${s.slice(-2)}`;
}

/** The amount of a Booking: `days * pricePerDay`, exactly. */
export function bookingAmount(days: number, pricePerDay: string): string {
  if (!Number.isSafeInteger(days) || days < 1) throw new RangeError(`Not a day count: ${days}`);
  return formatAmount(days * parseAmount(pricePerDay));
}
