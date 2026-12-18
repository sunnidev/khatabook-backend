import { describe, expect, it } from 'vitest';
import {
  addMoney,
  bookDateSchema,
  checkMoney,
  dbToMoney,
  dbToQuantity,
  dbToUnitPrice,
  deepCanonicalFingerprint,
  formatMoney,
  formatQuantity,
  formatTaxRate,
  formatUnitPrice,
  MAX_MONEY,
  MAX_QTY,
  MAX_TAX_RATE,
  MAX_UNIT_PRICE,
  MIN_MONEY,
  moneyPositiveSchema,
  negMoney,
  parseMoney,
  parseQuantity,
  parseTaxRate,
  parseUnitPrice,
  priceInvoice,
  priceInvoiceLine,
  roundHalfUpNonNeg,
  roundHalfUpSigned,
  subMoney,
  sumMoney,
  todayInTimezone,
  ZERO_MONEY,
} from '../../src/modules/accounting/money.ts';
import { isValidAccountClassification } from '../../src/modules/accounts/service.ts';
import { assertBalancedLines } from '../../src/modules/ledger/posting.ts';

describe('D-032 native BigInt fixed-point monetary engine', () => {
  it('performs exact addition, subtraction, negation and avoids binary float drift', () => {
    const a = parseMoney('0.10');
    const b = parseMoney('0.20');
    expect(addMoney(a, b)).toBe(30n);
    expect(formatMoney(addMoney(a, b))).toBe('0.30');
    expect(formatMoney(parseMoney('0.01'))).toBe('0.01');
    expect(formatMoney(subMoney(a, b))).toBe('-0.10');
    expect(formatMoney(negMoney(a))).toBe('-0.10');
    expect(negMoney(ZERO_MONEY)).toBe(0n);
    expect(parseMoney('-0.00', { allowZero: true })).toBe(0n);
    expect(formatMoney(parseMoney('-0.00', { allowZero: true }))).toBe('0.00');
  });

  it('rounds half-up away from zero on exact midpoints (positive and negative)', () => {
    expect(roundHalfUpNonNeg(1004n, 1)).toBe(100n);
    expect(roundHalfUpNonNeg(1005n, 1)).toBe(101n);
    expect(roundHalfUpNonNeg(1015n, 1)).toBe(102n);
    expect(roundHalfUpNonNeg(1025n, 1)).toBe(103n);
    expect(roundHalfUpNonNeg(0n, 4)).toBe(0n);
    expect(() => roundHalfUpNonNeg(-1n, 1)).toThrow(RangeError);
    expect(() => roundHalfUpNonNeg(1n, -1)).toThrow(RangeError);

    expect(roundHalfUpSigned(-4n, 1)).toBe(0n);
    expect(roundHalfUpSigned(-5n, 1)).toBe(-1n);
    expect(roundHalfUpSigned(-15n, 1)).toBe(-2n);
    expect(roundHalfUpSigned(-25n, 1)).toBe(-3n);
    expect(roundHalfUpSigned(5n, 1)).toBe(1n);
  });

  it('enforces exact precision, bounds, overflow and rejects malformed strings', () => {
    expect(parseMoney('999999999999999999.99')).toBe(MAX_MONEY);
    expect(formatMoney(MAX_MONEY)).toBe('999999999999999999.99');
    expect(parseMoney('-999999999999999999.99', { allowNegative: true })).toBe(MIN_MONEY);
    expect(parseQuantity('0.0001')).toBe(1n);
    expect(parseQuantity('99999999999999.9999')).toBe(MAX_QTY);
    expect(formatQuantity(parseQuantity('2'))).toBe('2.0000');
    expect(parseUnitPrice('0.000000')).toBe(0n);
    expect(parseUnitPrice('99999999999999.999999')).toBe(MAX_UNIT_PRICE);
    expect(formatUnitPrice(parseUnitPrice('15.5'))).toBe('15.500000');
    expect(parseTaxRate('0')).toBe(0n);
    expect(parseTaxRate('100.0000')).toBe(MAX_TAX_RATE);
    expect(formatTaxRate(parseTaxRate('17.5'))).toBe('17.5000');

    // Overflow & excess scale rejected without silent rounding
    for (const bad of [
      '',
      ' ',
      '10.00 ',
      ' 10.00',
      '00.10',
      '01',
      '+10.00',
      '.50',
      '10.',
      '10.001',
      '10.999',
      '1e2',
      '1_000',
      '1,000.00',
      'NaN',
      'Infinity',
      '-Infinity',
      '1000000000000000000.00',
      '0.00',
      '-1.00',
    ]) {
      expect(() => parseMoney(bad), bad).toThrow();
      expect(moneyPositiveSchema.safeParse(bad).success, bad).toBe(false);
    }
    expect(() => checkMoney(MAX_MONEY + 1n)).toThrow();
    expect(() => checkMoney(MIN_MONEY - 1n)).toThrow();
    expect(() => addMoney(MAX_MONEY, parseMoney('0.01'))).toThrow();
    expect(() => parseQuantity('0')).toThrow();
    expect(() => parseQuantity('1.00001')).toThrow();
    expect(() => parseUnitPrice('-0.01')).toThrow();
    expect(() => parseUnitPrice('1.0000001')).toThrow();
    expect(() => parseTaxRate('100.0001')).toThrow();
    expect(() => parseTaxRate('-0.01')).toThrow();
  });

  it('converts Prisma Decimal-like values without touching Number', () => {
    expect(dbToMoney(null)).toBe(0n);
    expect(dbToMoney(undefined)).toBe(0n);
    expect(dbToMoney('123456789012345678.99')).toBe(12345678901234567899n);
    expect(dbToMoney({ toString: () => '42.5' })).toBe(4250n);
    expect(dbToQuantity({ toString: () => '3.25' })).toBe(32500n);
    expect(dbToUnitPrice({ toString: () => '9.123456' })).toBe(9123456n);
  });

  it('prices BR-FIN-002 invoice lines exactly and enforces discount and tax exclusivity', () => {
    const inv = priceInvoice([
      {
        description: '  Item A  ',
        quantity: '2',
        unitPrice: '15.555',
        discount: '1.11',
        taxRate: '10',
      },
      {
        description: 'Item B',
        quantity: '3',
        unitPrice: '10.005',
        discount: '0',
        taxRate: '10',
      },
    ]);
    expect(inv.lines[0]?.description).toBe('Item A');
    expect(formatMoney(inv.lines[0]!.extended)).toBe('31.11');
    expect(formatMoney(inv.lines[0]!.tax)).toBe('3.00');
    expect(formatMoney(inv.lines[0]!.lineTotal)).toBe('33.00');
    expect(formatMoney(inv.lines[1]!.extended)).toBe('30.02');
    expect(formatMoney(inv.lines[1]!.tax)).toBe('3.00');
    expect(formatMoney(inv.lines[1]!.lineTotal)).toBe('33.02');
    expect(formatMoney(inv.subtotal)).toBe('61.13');
    expect(formatMoney(inv.discountTotal)).toBe('1.11');
    expect(formatMoney(inv.taxTotal)).toBe('6.00');
    expect(formatMoney(inv.total)).toBe('66.02');

    // Half-up tax boundary
    expect(
      formatMoney(
        priceInvoiceLine(1, { description: 'X', quantity: '1', unitPrice: '30.05', taxRate: '10' })
          .tax,
      ),
    ).toBe('3.01');
    expect(
      formatMoney(
        priceInvoiceLine(1, { description: 'X', quantity: '1', unitPrice: '30.04', taxRate: '10' })
          .tax,
      ),
    ).toBe('3.00');

    // Discount === extended permitted; discount > extended rejected
    const free = priceInvoiceLine(1, {
      description: 'Free',
      quantity: '1',
      unitPrice: '10',
      discount: '10.00',
    });
    expect(free.lineTotal).toBe(0n);
    expect(() =>
      priceInvoiceLine(1, {
        description: 'Over',
        quantity: '1',
        unitPrice: '10',
        discount: '10.01',
      }),
    ).toThrow();

    // Explicit tax allowed; both tax and taxRate rejected
    expect(
      formatMoney(
        priceInvoiceLine(1, { description: 'Exp', quantity: '1', unitPrice: '100', tax: '17.50' })
          .lineTotal,
      ),
    ).toBe('117.50');
    expect(() =>
      priceInvoiceLine(1, {
        description: 'Both',
        quantity: '1',
        unitPrice: '100',
        tax: '10',
        taxRate: '10',
      }),
    ).toThrow();

    // Empty or >200 lines rejected
    expect(() => priceInvoice([])).toThrow();
    expect(() =>
      priceInvoice(
        Array.from({ length: 201 }, () => ({ description: 'x', quantity: '1', unitPrice: '1' })),
      ),
    ).toThrow();
  });

  it('aggregates 10,000 lines of 0.01 exactly without drift', () => {
    const penny = parseMoney('0.01');
    const total = sumMoney(Array.from({ length: 10_000 }, () => penny));
    expect(formatMoney(total)).toBe('100.00');
  });

  it('computes deterministic canonical fingerprints preserving array order and raw text', () => {
    expect(deepCanonicalFingerprint({ b: 1, a: { d: 2, c: 3 } })).toBe(
      deepCanonicalFingerprint({ a: { c: 3, d: 2 }, b: 1, x: undefined }),
    );
    expect(deepCanonicalFingerprint({ lines: [1, 2] })).not.toBe(
      deepCanonicalFingerprint({ lines: [2, 1] }),
    );
    // Does not silently rewrite arbitrary strings like "100" vs "100.00"
    expect(deepCanonicalFingerprint({ description: '100' })).not.toBe(
      deepCanonicalFingerprint({ description: '100.00' }),
    );
  });

  it('validates account classifications, balanced lines, bookDate range and timezone dates', () => {
    expect(isValidAccountClassification('ASSET', 'CASH')).toBe(true);
    expect(isValidAccountClassification('LIABILITY', 'CASH')).toBe(false);
    expect(isValidAccountClassification('LIABILITY', 'PAYABLE')).toBe(true);
    expect(isValidAccountClassification('ASSET', 'PAYABLE')).toBe(false);
    expect(isValidAccountClassification('LIABILITY', 'CUSTOMER_ADVANCE')).toBe(true);
    expect(isValidAccountClassification('ASSET', 'SUPPLIER_ADVANCE')).toBe(true);
    expect(isValidAccountClassification('EQUITY', 'OPENING')).toBe(true);
    expect(isValidAccountClassification('EXPENSE', 'GENERAL')).toBe(true);

    expect(
      assertBalancedLines([
        { accountId: 'a', side: 'DEBIT', amount: parseMoney('10.00') },
        { accountId: 'b', side: 'CREDIT', amount: parseMoney('10.00') },
      ]),
    ).toBe(1000n);
    expect(() =>
      assertBalancedLines([{ accountId: 'a', side: 'DEBIT', amount: parseMoney('10.00') }]),
    ).toThrow();
    expect(() =>
      assertBalancedLines([
        { accountId: 'a', side: 'DEBIT', amount: parseMoney('10.00') },
        { accountId: 'b', side: 'CREDIT', amount: parseMoney('9.99') },
      ]),
    ).toThrow();
    expect(() =>
      assertBalancedLines([
        { accountId: 'a', side: 'DEBIT', amount: ZERO_MONEY },
        { accountId: 'b', side: 'CREDIT', amount: ZERO_MONEY },
      ]),
    ).toThrow();

    expect(bookDateSchema.safeParse('1970-01-01').success).toBe(true);
    expect(bookDateSchema.safeParse('2100-12-31').success).toBe(true);
    expect(bookDateSchema.safeParse('1969-12-31').success).toBe(false);
    expect(bookDateSchema.safeParse('2101-01-01').success).toBe(false);

    // 2026-12-18T20:00:00Z is 2026-12-19 in Asia/Karachi (UTC+5)
    expect(todayInTimezone('Asia/Karachi', new Date('2026-12-18T20:00:00Z'))).toBe('2026-12-19');
    expect(todayInTimezone('UTC', new Date('2026-12-18T20:00:00Z'))).toBe('2026-12-18');
  });
});
