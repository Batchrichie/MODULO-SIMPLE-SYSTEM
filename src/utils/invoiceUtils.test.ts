import { describe, it, expect } from 'vitest';
import {
  normalizeTaxRate,
  resolveTaxRate,
  computeInvoiceTotals,
  getInvoicePaidAmount,
  getInvoiceGrandTotalGHS,
  getInvoiceBalance,
} from './invoiceUtils';

describe('normalizeTaxRate', () => {
  it('returns 0 for null, undefined and empty string', () => {
    expect(normalizeTaxRate(null)).toBe(0);
    expect(normalizeTaxRate(undefined)).toBe(0);
    expect(normalizeTaxRate('')).toBe(0);
  });

  it('returns 0 for non-numeric input', () => {
    expect(normalizeTaxRate('abc')).toBe(0);
    expect(normalizeTaxRate(Number.NaN)).toBe(0);
  });

  it('treats values above 1 as percentages and divides by 100', () => {
    expect(normalizeTaxRate(15)).toBeCloseTo(0.15, 10);
    expect(normalizeTaxRate('17.5')).toBeCloseTo(0.175, 10);
    expect(normalizeTaxRate(150)).toBeCloseTo(1.5, 10);
  });

  it('keeps fractional rates as-is', () => {
    expect(normalizeTaxRate(0.15)).toBeCloseTo(0.15, 10);
    expect(normalizeTaxRate('0.025')).toBeCloseTo(0.025, 10);
  });

  it('returns 0 for zero', () => {
    expect(normalizeTaxRate(0)).toBe(0);
    expect(normalizeTaxRate('0')).toBe(0);
  });
});

describe('resolveTaxRate', () => {
  it('returns the normalized rate when present', () => {
    expect(resolveTaxRate(0.05, 0.025)).toBeCloseTo(0.05, 10);
    expect(resolveTaxRate('20', 0.15)).toBeCloseTo(0.2, 10);
  });

  it('falls back when the value is missing or zero', () => {
    expect(resolveTaxRate(null, 0.025)).toBeCloseTo(0.025, 10);
    expect(resolveTaxRate(0, 0.15)).toBeCloseTo(0.15, 10);
    expect(resolveTaxRate('', 0.025)).toBeCloseTo(0.025, 10);
  });
});

describe('computeInvoiceTotals', () => {
  const item = { lineType: 'item', qty: 2, rate: 100 };

  it('sums only item lines into the subtotal', () => {
    const totals = computeInvoiceTotals(
      [item, { lineType: 'note', qty: 99, rate: 999 }],
      0, 0.025, 0.15, false, false
    );
    expect(totals.subtotal).toBeCloseTo(200, 2);
  });

  it('applies discount before taxes', () => {
    // 200 subtotal, 10% discount -> 180 base; NHIL 2.5% = 4.50, VAT 15% = 27.00
    const totals = computeInvoiceTotals([item], 10, 0.025, 0.15, true, true);
    expect(totals.discount).toBeCloseTo(20, 2);
    expect(totals.newSubtotal).toBeCloseTo(180, 2);
    expect(totals.nhilGetfund).toBeCloseTo(4.5, 2);
    expect(totals.vat).toBeCloseTo(27, 2);
    expect(totals.grandTotal).toBeCloseTo(211.5, 2);
  });

  it('skips NHIL/GETFUND and VAT when not charged', () => {
    const totals = computeInvoiceTotals([item], 0, 0.025, 0.15, false, false);
    expect(totals.nhilGetfund).toBe(0);
    expect(totals.vat).toBe(0);
    expect(totals.grandTotal).toBeCloseTo(200, 2);
  });

  it('applies only VAT when NHIL is disabled', () => {
    const totals = computeInvoiceTotals([item], 0, 0.025, 0.15, false, true);
    expect(totals.nhilGetfund).toBe(0);
    expect(totals.vat).toBeCloseTo(30, 2);
    expect(totals.grandTotal).toBeCloseTo(230, 2);
  });

  it('uses sensible defaults for zero rates (2.5% NHIL, 15% VAT)', () => {
    const totals = computeInvoiceTotals([item], 0, 0, 0, true, true);
    expect(totals.nhilGetfund).toBeCloseTo(5, 2);
    expect(totals.vat).toBeCloseTo(30, 2);
  });

  it('treats percentage-style rate inputs correctly', () => {
    const totals = computeInvoiceTotals([item], 0, 2.5, 15, true, true);
    expect(totals.nhilGetfund).toBeCloseTo(5, 2);
    expect(totals.vat).toBeCloseTo(30, 2);
  });

  it('returns zero totals for an empty invoice', () => {
    const totals = computeInvoiceTotals([], 0, 0.025, 0.15, true, true);
    expect(totals.grandTotal).toBe(0);
  });
});

describe('getInvoicePaidAmount', () => {
  it('returns 0 for missing invoices or payments', () => {
    expect(getInvoicePaidAmount(null)).toBe(0);
    expect(getInvoicePaidAmount(undefined)).toBe(0);
    expect(getInvoicePaidAmount({ payments: null })).toBe(0);
    expect(getInvoicePaidAmount({ payments: [] })).toBe(0);
  });

  it('ignores null or missing payment amounts', () => {
    expect(
      getInvoicePaidAmount({ payments: [{ amountGHS: 50 }, { amountGHS: null }, {}] })
    ).toBe(50);
  });

  it('sums all payment amounts', () => {
    expect(
      getInvoicePaidAmount({ payments: [{ amountGHS: 50.25 }, { amountGHS: 25.75 }] })
    ).toBe(76);
  });
});

describe('getInvoiceGrandTotalGHS', () => {
  it('prefers a stored GHS total over recomputation', () => {
    const invoice = {
      totals: { total_ghs: 999.99 },
      items: [{ lineType: 'item', qty: 1, rate: 1 }],
    };
    expect(getInvoiceGrandTotalGHS(invoice)).toBeCloseTo(999.99, 2);
  });

  it('recomputes from items for GHS invoices without a stored total', () => {
    const invoice = {
      items: [{ lineType: 'item', qty: 2, rate: 100 }],
      discountPct: 10,
      totals: { chargeNhil: true, chargeVat: true },
    };
    // 180 + NHIL 4.5 + VAT 27
    expect(getInvoiceGrandTotalGHS(invoice, { nhilGetfundRate: 0.025, vatRate: 0.15 })).toBeCloseTo(211.5, 2);
  });

  // NOTE: documents current behavior, which looks wrong. `stored` treats
  // totals.total as an already-converted GHS amount and returns it before the
  // currency branch runs, so USD/EUR totals are never multiplied by the
  // exchange rate. getInvoiceBalance DOES convert. Flagged in the tracker;
  // flip this expectation when the conversion bug is fixed.
  it('returns foreign-currency totals UNCONVERTED (known bug, see issue tracker)', () => {
    const invoice = {
      currency: 'USD',
      exchangeRate: 12.5,
      totals: { total: 100 },
    };
    expect(getInvoiceGrandTotalGHS(invoice)).toBeCloseTo(100, 2);
  });

  it('converts when only computed totals exist for a foreign currency', () => {
    // No stored totals at all -> stored is 0 -> falls through to the
    // currency branch using the computed grand total.
    const invoice = {
      currency: 'USD',
      exchangeRate: 12.5,
      items: [{ lineType: 'item', qty: 2, rate: 100 }],
      totals: null,
    };
    expect(getInvoiceGrandTotalGHS(invoice)).toBeCloseTo(2500, 2);
  });

  it('returns 0 for a null invoice', () => {
    expect(getInvoiceGrandTotalGHS(null)).toBe(0);
  });
});

describe('getInvoiceBalance', () => {
  it('subtracts payments from the stored GHS total', () => {
    const invoice = {
      totals: { total_ghs: 211.5 },
      payments: [{ amountGHS: 100 }],
    };
    expect(getInvoiceBalance(invoice)).toBeCloseTo(111.5, 2);
  });

  it('clamps at zero for overpaid invoices', () => {
    const invoice = {
      totals: { total_ghs: 100 },
      payments: [{ amountGHS: 150 }],
    };
    expect(getInvoiceBalance(invoice)).toBe(0);
  });

  it('converts foreign-currency totals before subtracting payments', () => {
    const invoice = {
      currency: 'USD',
      exchangeRate: 10,
      totals: { total: 50 },
      payments: [{ amountGHS: 100 }],
    };
    expect(getInvoiceBalance(invoice)).toBeCloseTo(400, 2);
  });

  it('returns 0 for a null invoice', () => {
    expect(getInvoiceBalance(null)).toBe(0);
  });
});
