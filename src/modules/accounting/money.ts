// D-032 native BigInt fixed-point monetary arithmetic (zero external dependencies).
// Never converts financial values to JS Number.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ApplicationError } from '../../shared/problems.ts';

declare const moneyBrand: unique symbol;
declare const quantityBrand: unique symbol;
declare const unitPriceBrand: unique symbol;
declare const taxRateBrand: unique symbol;

export type Money = bigint & { readonly [moneyBrand]: 'Money' };
export type Quantity = bigint & { readonly [quantityBrand]: 'Quantity' };
export type UnitPrice = bigint & { readonly [unitPriceBrand]: 'UnitPrice' };
export type TaxRate = bigint & { readonly [taxRateBrand]: 'TaxRate' };

export const MONEY_SCALE = 2;
export const QTY_SCALE = 4;
export const UNIT_PRICE_SCALE = 6;
export const TAX_RATE_SCALE = 4;

// PostgreSQL exact column limits:
// DECIMAL(20, 2) -> +/- 999999999999999999.99 (18 integer + 2 fractional digits)
// DECIMAL(18, 4) -> 0.0001 .. 99999999999999.9999 (14 integer + 4 fractional digits)
// DECIMAL(20, 6) -> 0.000000 .. 99999999999999.999999 (14 integer + 6 fractional digits)
// TaxRate (%)    -> 0.0000 .. 100.0000
export const MAX_MONEY = (10n ** 20n - 1n) as Money;
export const MIN_MONEY = -(10n ** 20n - 1n) as Money;
export const ZERO_MONEY = 0n as Money;
export const MAX_QTY = (10n ** 18n - 1n) as Quantity;
export const MIN_QTY = 1n as Quantity;
export const MAX_UNIT_PRICE = (10n ** 20n - 1n) as UnitPrice;
export const MAX_TAX_RATE = 1000000n as TaxRate; // 100.0000%

const STRICT_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

export function parseFixed(raw: string, scale: number, min: bigint, max: bigint): bigint {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > 64 ||
    !STRICT_DECIMAL_RE.test(raw)
  )
    throw new ApplicationError(400);
  const negative = raw.startsWith('-');
  const unsigned = negative ? raw.slice(1) : raw;
  const dot = unsigned.indexOf('.');
  const intPart = dot === -1 ? unsigned : unsigned.slice(0, dot);
  const fracPart = dot === -1 ? '' : unsigned.slice(dot + 1);
  // Never silently truncate or round unsupported input precision.
  if (fracPart.length > scale) throw new ApplicationError(400);
  const padded = fracPart.padEnd(scale, '0');
  const magnitude = BigInt(intPart + padded);
  const value = negative && magnitude !== 0n ? -magnitude : magnitude;
  if (value < min || value > max) throw new ApplicationError(400);
  return value;
}

export function formatFixed(value: bigint, scale: number): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(scale + 1, '0');
  if (scale === 0) return negative && value !== 0n ? `-${digits}` : digits;
  const intPart = digits.slice(0, digits.length - scale);
  const fracPart = digits.slice(digits.length - scale);
  return `${negative && value !== 0n ? '-' : ''}${intPart}.${fracPart}`;
}

export function parseMoney(
  raw: string,
  options: { allowZero?: boolean; allowNegative?: boolean } = {},
): Money {
  const min = options.allowNegative ? MIN_MONEY : options.allowZero ? 0n : 1n;
  return parseFixed(raw, MONEY_SCALE, min, MAX_MONEY) as Money;
}

export function parseQuantity(raw: string): Quantity {
  return parseFixed(raw, QTY_SCALE, MIN_QTY, MAX_QTY) as Quantity;
}

export function parseUnitPrice(raw: string): UnitPrice {
  return parseFixed(raw, UNIT_PRICE_SCALE, 0n, MAX_UNIT_PRICE) as UnitPrice;
}

export function parseTaxRate(raw: string): TaxRate {
  return parseFixed(raw, TAX_RATE_SCALE, 0n, MAX_TAX_RATE) as TaxRate;
}

export function formatMoney(value: bigint): string {
  return formatFixed(value, MONEY_SCALE);
}

export function formatQuantity(value: bigint): string {
  return formatFixed(value, QTY_SCALE);
}

export function formatUnitPrice(value: bigint): string {
  return formatFixed(value, UNIT_PRICE_SCALE);
}

export function formatTaxRate(value: bigint): string {
  return formatFixed(value, TAX_RATE_SCALE);
}

// Convert Prisma.Decimal / pg numeric string safely without ever touching JS Number.
export function dbToMoney(value: { toString(): string } | string | null | undefined): Money {
  if (value === null || value === undefined) return ZERO_MONEY;
  return parseFixed(
    typeof value === 'string' ? value : value.toString(),
    MONEY_SCALE,
    MIN_MONEY,
    MAX_MONEY,
  ) as Money;
}

export function dbToQuantity(value: { toString(): string } | string): Quantity {
  return parseFixed(
    typeof value === 'string' ? value : value.toString(),
    QTY_SCALE,
    MIN_QTY,
    MAX_QTY,
  ) as Quantity;
}

export function dbToUnitPrice(value: { toString(): string } | string): UnitPrice {
  return parseFixed(
    typeof value === 'string' ? value : value.toString(),
    UNIT_PRICE_SCALE,
    0n,
    MAX_UNIT_PRICE,
  ) as UnitPrice;
}

export function checkMoney(value: bigint): Money {
  if (value < MIN_MONEY || value > MAX_MONEY) throw new ApplicationError(400);
  return value as Money;
}

export function addMoney(a: Money, b: Money): Money {
  return checkMoney(a + b);
}

export function subMoney(a: Money, b: Money): Money {
  return checkMoney(a - b);
}

export function negMoney(a: Money): Money {
  return (a === 0n ? 0n : -BigInt(a)) as Money;
}

export function sumMoney(values: Iterable<Money>): Money {
  let acc = 0n;
  for (const v of values) acc = checkMoney(acc + v);
  return acc as Money;
}

// ROUND_HALF_UP (away from zero on exact .5 midpoint) for non-negative scaled integers.
export function roundHalfUpNonNeg(value: bigint, drop: number): bigint {
  if (value < 0n) throw new RangeError('Negative input to roundHalfUpNonNeg');
  if (!Number.isInteger(drop) || drop < 0) throw new RangeError('Invalid drop digits');
  if (drop === 0) return value;
  const factor = 10n ** BigInt(drop);
  return (value + factor / 2n) / factor;
}

// ROUND_HALF_UP (away from zero on exact .5 midpoint) for signed scaled integers.
export function roundHalfUpSigned(value: bigint, drop: number): bigint {
  if (value < 0n) return -roundHalfUpNonNeg(-value, drop);
  return roundHalfUpNonNeg(value, drop);
}

export interface InvoiceLineInput {
  readonly description: string;
  readonly quantity: string;
  readonly unitPrice: string;
  readonly discount?: string | undefined;
  readonly tax?: string | undefined;
  readonly taxRate?: string | undefined;
}

export interface PricedInvoiceLine {
  readonly lineNo: number;
  readonly description: string;
  readonly quantity: Quantity;
  readonly unitPrice: UnitPrice;
  readonly extended: Money;
  readonly discount: Money;
  readonly taxableBase: Money;
  readonly tax: Money;
  readonly lineTotal: Money;
}

export interface PricedInvoice {
  readonly lines: readonly PricedInvoiceLine[];
  readonly subtotal: Money;
  readonly discountTotal: Money;
  readonly taxTotal: Money;
  readonly total: Money;
}

// D-032 exact per-line calculation order:
// 1. qty (s=4) * unitPrice (s=6) -> raw extended (s=10)
// 2. ROUND_HALF_UP to extended (s=2)
// 3. discount (s=2), must satisfy 0 <= discount <= extended
// 4. taxableBase = extended - discount (s=2)
// 5. tax = explicit tax (s=2) OR ROUND_HALF_UP(taxableBase * taxRate (s=4) / 100, drop 6)
// 6. lineTotal = taxableBase + tax (s=2)
// 7. invoice totals = exact sum of rounded line components
export function priceInvoiceLine(lineNo: number, input: InvoiceLineInput): PricedInvoiceLine {
  if (input.tax !== undefined && input.taxRate !== undefined) throw new ApplicationError(400);
  const quantity = parseQuantity(input.quantity);
  const unitPrice = parseUnitPrice(input.unitPrice);
  const rawExtended = BigInt(quantity) * BigInt(unitPrice); // scale 10
  const extended = checkMoney(
    roundHalfUpNonNeg(rawExtended, QTY_SCALE + UNIT_PRICE_SCALE - MONEY_SCALE),
  );
  const discount =
    input.discount !== undefined ? parseMoney(input.discount, { allowZero: true }) : ZERO_MONEY;
  if (discount > extended) throw new ApplicationError(400);
  const taxableBase = subMoney(extended, discount);
  let tax = ZERO_MONEY;
  if (input.taxRate !== undefined) {
    const rate = parseTaxRate(input.taxRate);
    // taxableBase (s=2) * rate (s=4) / 100 -> s=8; drop 6 to reach s=2
    tax = checkMoney(roundHalfUpNonNeg(BigInt(taxableBase) * BigInt(rate), TAX_RATE_SCALE + 2));
  } else if (input.tax !== undefined) {
    tax = parseMoney(input.tax, { allowZero: true });
  }
  const lineTotal = addMoney(taxableBase, tax);
  return {
    lineNo,
    description: input.description.trim(),
    quantity,
    unitPrice,
    extended,
    discount,
    taxableBase,
    tax,
    lineTotal,
  };
}

export function priceInvoice(inputs: readonly InvoiceLineInput[]): PricedInvoice {
  if (inputs.length === 0 || inputs.length > 200) throw new ApplicationError(400);
  const lines = inputs.map((line, i) => priceInvoiceLine(i + 1, line));
  return {
    lines,
    subtotal: sumMoney(lines.map((l) => l.extended)),
    discountTotal: sumMoney(lines.map((l) => l.discount)),
    taxTotal: sumMoney(lines.map((l) => l.tax)),
    total: sumMoney(lines.map((l) => l.lineTotal)),
  };
}

// Zod schemas for strict base-10 string inputs at HTTP boundary.
export const moneyPositiveSchema = z
  .string()
  .max(64)
  .regex(STRICT_DECIMAL_RE)
  .refine((v) => {
    try {
      parseMoney(v);
      return true;
    } catch {
      return false;
    }
  });

export const moneyNonNegSchema = z
  .string()
  .max(64)
  .regex(STRICT_DECIMAL_RE)
  .refine((v) => {
    try {
      parseMoney(v, { allowZero: true });
      return true;
    } catch {
      return false;
    }
  });

export const quantitySchema = z
  .string()
  .max(64)
  .regex(STRICT_DECIMAL_RE)
  .refine((v) => {
    try {
      parseQuantity(v);
      return true;
    } catch {
      return false;
    }
  });

export const unitPriceSchema = z
  .string()
  .max(64)
  .regex(STRICT_DECIMAL_RE)
  .refine((v) => {
    try {
      parseUnitPrice(v);
      return true;
    } catch {
      return false;
    }
  });

export const taxRateSchema = z
  .string()
  .max(64)
  .regex(STRICT_DECIMAL_RE)
  .refine((v) => {
    try {
      parseTaxRate(v);
      return true;
    } catch {
      return false;
    }
  });

export const MIN_BOOK_DATE = '1970-01-01';
export const MAX_BOOK_DATE = '2100-12-31';

export const bookDateSchema = z.iso.date().refine((d) => d >= MIN_BOOK_DATE && d <= MAX_BOOK_DATE);

export function formatIsoDate(date: Date | string): string {
  if (typeof date === 'string') return date.slice(0, 10);
  return date.toISOString().slice(0, 10);
}

export function todayInTimezone(timezone: string, now: Date): string {
  // en-CA yields YYYY-MM-DD deterministically in Node 24 ICU.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

// Recursively sorts object keys while strictly preserving array ordering.
// Does NOT modify or coerce strings; callers must normalize typed decimal fields explicitly beforehand.
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record).sort()) {
      const v = record[key];
      if (v !== undefined) out[key] = canonicalize(v);
    }
    return out;
  }
  return value;
}

export function deepCanonicalFingerprint(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalize(value)))
    .digest('hex');
}
