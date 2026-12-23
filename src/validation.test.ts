import { describe, it, expect } from 'vitest';
import {
  assertJournalEntry,
  assertInvoice,
  assertAccount,
  assertEmployee,
  assertProject,
  assertPayment,
} from './validation';

describe('assertJournalEntry', () => {
  const line = (account = '1000', debit = '0', credit = '0') => ({ account, debit, credit });

  it('requires a date', () => {
    expect(
      assertJournalEntry({ date: '', description: 'x', lines: [line('1000', '100'), line('5000', '0', '100')] })
    ).toMatch(/date/i);
  });

  it('requires a description', () => {
    expect(
      assertJournalEntry({ date: '2026-01-01', description: '   ', lines: [line('1000', '100'), line('5000', '0', '100')] })
    ).toMatch(/description/i);
  });

  it('requires at least two valid lines', () => {
    expect(
      assertJournalEntry({ date: '2026-01-01', description: 'x', lines: [line('1000', '100'), line('', '0', '100')] })
    ).toMatch(/at least two/i);
  });

  it('rejects unbalanced entries and reports both totals', () => {
    const result = assertJournalEntry({
      date: '2026-01-01',
      description: 'x',
      lines: [line('1000', '100'), line('5000', '0', '90')],
    });
    expect(result).toMatch(/not balanced/i);
    expect(result).toMatch(/100\.00/);
    expect(result).toMatch(/90\.00/);
  });

  it('accepts a balanced entry', () => {
    expect(
      assertJournalEntry({
        date: '2026-01-01',
        description: 'Consulting revenue',
        lines: [line('1000', '100'), line('5000', '0', '100')],
      })
    ).toBeNull();
  });

  it('allows sub-cent rounding differences within 0.01', () => {
    expect(
      assertJournalEntry({
        date: '2026-01-01',
        description: 'x',
        lines: [line('1000', '100.005'), line('5000', '0', '100')],
      })
    ).toBeNull();
  });

  it('ignores lines without an account when balancing', () => {
    expect(
      assertJournalEntry({
        date: '2026-01-01',
        description: 'x',
        lines: [line('1000', '100'), line('', '50', '0'), line('5000', '0', '100')],
      })
    ).toBeNull();
  });
});

describe('assertInvoice', () => {
  const item = { description: 'Consulting', lineType: 'item', qty: '2', rate: '50' };

  it('requires a customer name', () => {
    expect(assertInvoice({ billTo: '  ', items: [item], dueDate: '2026-02-01', date: '2026-01-01' })).toMatch(/billed to/i);
  });

  it('requires at least one item line with a description', () => {
    expect(
      assertInvoice({ billTo: 'ACME', items: [{ ...item, description: ' ' }], dueDate: '2026-02-01', date: '2026-01-01' })
    ).toMatch(/at least one item/i);
  });

  it('rejects zero or negative quantities', () => {
    expect(
      assertInvoice({ billTo: 'ACME', items: [{ ...item, qty: '0' }], dueDate: '2026-02-01', date: '2026-01-01' })
    ).toMatch(/quantity/i);
  });

  it('rejects negative rates but allows zero-rate lines', () => {
    expect(
      assertInvoice({ billTo: 'ACME', items: [{ ...item, rate: '-5' }], dueDate: '2026-02-01', date: '2026-01-01' })
    ).toMatch(/negative/i);
    expect(
      assertInvoice({ billTo: 'ACME', items: [{ ...item, rate: '0' }], dueDate: '2026-02-01', date: '2026-01-01' })
    ).toBeNull();
  });

  it('rejects a due date before the invoice date', () => {
    expect(assertInvoice({ billTo: 'ACME', items: [item], dueDate: '2025-12-31', date: '2026-01-01' })).toMatch(/due date/i);
  });

  it('accepts a valid invoice', () => {
    expect(assertInvoice({ billTo: 'ACME', items: [item], dueDate: '2026-02-01', date: '2026-01-01' })).toBeNull();
  });
});

describe('assertAccount', () => {
  it('requires code, name and type', () => {
    expect(assertAccount({ code: '', name: 'Cash', type: 'Asset' }, new Set())).toMatch(/code/i);
    expect(assertAccount({ code: '1000', name: '  ', type: 'Asset' }, new Set())).toMatch(/name/i);
    expect(assertAccount({ code: '1000', name: 'Cash', type: '' }, new Set())).toMatch(/type/i);
  });

  it('rejects duplicate codes', () => {
    expect(
      assertAccount({ code: ' 1000 ', name: 'Petty Cash', type: 'Asset' }, new Set(['1000']))
    ).toMatch(/already exists/i);
  });

  it('accepts a valid new account', () => {
    expect(assertAccount({ code: '2000', name: 'Payables', type: 'Liability' }, new Set(['1000']))).toBeNull();
  });
});

describe('assertEmployee', () => {
  it('requires a name', () => {
    expect(assertEmployee({ name: '', baseSalary: 1000 })).toMatch(/name/i);
  });

  it('requires a finite, non-negative salary', () => {
    expect(assertEmployee({ name: 'Kofi', baseSalary: -1 })).toMatch(/zero or greater/i);
    expect(assertEmployee({ name: 'Kofi', baseSalary: Number.NaN })).toMatch(/zero or greater/i);
    expect(assertEmployee({ name: 'Kofi', baseSalary: 0 })).toBeNull();
  });
});

describe('assertProject', () => {
  it('requires a name', () => {
    expect(assertProject({ name: '', contractValue: 100, estimatedCost: 50 })).toMatch(/name/i);
  });

  it('rejects negative financials', () => {
    expect(assertProject({ name: 'Bridge', contractValue: -1, estimatedCost: 0 })).toMatch(/contract value/i);
    expect(assertProject({ name: 'Bridge', contractValue: 1, estimatedCost: -0.01 })).toMatch(/estimated cost/i);
  });

  it('accepts a valid project', () => {
    expect(assertProject({ name: 'Bridge', contractValue: 100, estimatedCost: 50 })).toBeNull();
  });
});

describe('assertPayment', () => {
  it('rejects zero, negative and missing amounts', () => {
    expect(assertPayment(0)).toMatch(/greater than 0/i);
    expect(assertPayment(-5)).toMatch(/greater than 0/i);
    expect(assertPayment(Number.NaN)).toMatch(/greater than 0/i);
  });

  it('accepts a positive amount', () => {
    expect(assertPayment(10)).toBeNull();
  });
});
