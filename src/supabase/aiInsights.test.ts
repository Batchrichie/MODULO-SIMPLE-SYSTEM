import { describe, it, expect } from 'vitest';
import {
  yearPeriod,
  pctLabel,
  swingLabel,
  isRoundAmount,
  countRoundAmounts,
  sanitizePayrollSummary,
  balanceSheetAsOfLabel,
  canViewAiInsights,
  canViewAiPayrollSummary,
  AI_ACCESS_DENIED,
  AI_PAYROLL_DENIED,
} from './aiInsights';

describe('yearPeriod', () => {
  it('returns Jan 1 to Dec 31 as ISO strings', () => {
    expect(yearPeriod(2026)).toEqual({ start: '2026-01-01', end: '2026-12-31' });
    expect(yearPeriod(1999)).toEqual({ start: '1999-01-01', end: '1999-12-31' });
  });
});

describe('pctLabel', () => {
  it('formats percentages with one decimal by default', () => {
    expect(pctLabel(23.44)).toBe('23.4%');
    expect(pctLabel(0)).toBe('0.0%');
  });

  it('honours custom digit counts', () => {
    expect(pctLabel(12.3456, 2)).toBe('12.35%');
  });

  it('renders an em dash for null, undefined and NaN', () => {
    expect(pctLabel(null)).toBe('—');
    expect(pctLabel(undefined)).toBe('—');
    expect(pctLabel(Number.NaN)).toBe('—');
  });
});

describe('swingLabel', () => {
  it('describes a measured swing', () => {
    expect(swingLabel({ month: '2026-06', pct_vs_previous: 23.44 })).toBe(
      '2026-06: total debits moved 23.4% vs the previous month.'
    );
  });

  it('explains when there is not enough data', () => {
    expect(swingLabel({ month: null, pct_vs_previous: null })).toBe(
      'Not enough months in the period to measure swings.'
    );
  });
});

describe('access guards', () => {
  it('grants insight access to admin and CEO tokens only', () => {
    expect(canViewAiInsights(['all'])).toBe(true);
    expect(canViewAiInsights(['ceo:access'])).toBe(true);
    expect(canViewAiInsights(['payroll:self'])).toBe(false);
    expect(canViewAiInsights(['loans:approve'])).toBe(false);
    expect(canViewAiInsights([])).toBe(false);
  });

  it('grants payroll-summary access to admin, CEO or payroll write', () => {
    expect(canViewAiPayrollSummary(['all'])).toBe(true);
    expect(canViewAiPayrollSummary(['ceo:access'])).toBe(true);
    expect(canViewAiPayrollSummary(['ceo:payroll:write'])).toBe(true);
    expect(canViewAiPayrollSummary(['payroll:self'])).toBe(false);
    expect(canViewAiPayrollSummary([])).toBe(false);
  });

  it('keeps the denial messages user-facing and non-technical', () => {
    expect(AI_ACCESS_DENIED).toContain('accountant');
    expect(AI_PAYROLL_DENIED).toContain('payroll');
  });
});

describe('round-amount detection', () => {
  it('matches the ai_anomalies predicate: non-zero integer multiples of 1000', () => {
    expect(isRoundAmount(2000)).toBe(true);
    expect(isRoundAmount(-3000)).toBe(true); // reversed round entries count too
    expect(isRoundAmount(0)).toBe(false);    // zero-amount entries excluded
    expect(isRoundAmount(2000.5)).toBe(false);
    expect(isRoundAmount(999)).toBe(false);
    expect(isRoundAmount(null)).toBe(false);
    expect(isRoundAmount(undefined)).toBe(false);
    expect(isRoundAmount(Number.NaN)).toBe(false);
  });

  it('counts over the FULL population, not a capped largest-N subset', () => {
    // Regression for review round 1: the SQL previously counted only within
    // the largest 100 entries, so small round amounts were missed. Build a
    // period where round amounts sit OUTSIDE the largest 100 by amount.
    const bigEntries = Array.from({ length: 150 }, (_, i) => 50050 + i); // none round
    const smallRound = [1000, 2000, -3000, 4000]; // all round, all below 50000
    const totals = [...bigEntries, ...smallRound];
    // A top-100-by-amount cut would see none of the small round amounts.
    expect([...totals].sort((a, b) => b - a).slice(0, 100).filter(isRoundAmount))
      .toHaveLength(0);
    // The corrected count must cover every entry in the period.
    expect(countRoundAmounts(totals)).toBe(4);
  });

  it('ignores missing values and an empty period', () => {
    expect(countRoundAmounts([])).toBe(0);
    expect(countRoundAmounts([null, undefined, Number.NaN, 1000])).toBe(1);
  });
});

describe('sanitizePayrollSummary', () => {
  it('strips salary-range keys from a legacy RPC payload', () => {
    const legacy = {
      year: 2026,
      runs: 12,
      headcount: 7,
      payslip_lines: 84,
      gross_total: 500000,
      paye_total: 60000,
      ssnit_employee_total: 27500,
      ssnit_employer_total: 65000,
      loan_deduction_total: 12000,
      net_total: 380000,
      gross_min: 1200,   // privacy leak from an older RPC build
      gross_max: 90000,  // privacy leak from an older RPC build
      anomalies: { loan_deduction_exceeds_gross_lines: 2, negative_net_lines: 1 },
    };
    const clean = sanitizePayrollSummary(legacy);
    expect(clean).not.toHaveProperty('gross_min');
    expect(clean).not.toHaveProperty('gross_max');
    expect(clean.gross_total).toBe(500000);
    expect(clean.headcount).toBe(7);
    expect(clean.anomalies).toEqual({
      loan_deduction_exceeds_gross_lines: 2,
      negative_net_lines: 1,
    });
  });

  it('fills defaults for missing pieces and for null input', () => {
    const empty = sanitizePayrollSummary(null);
    expect(empty.anomalies).toEqual({
      loan_deduction_exceeds_gross_lines: 0,
      negative_net_lines: 0,
    });
    const partial = sanitizePayrollSummary({ gross_total: 100, anomalies: null });
    expect(partial.gross_total).toBe(100);
    expect(partial.anomalies).toEqual({
      loan_deduction_exceeds_gross_lines: 0,
      negative_net_lines: 0,
    });
  });
});

describe('balanceSheetAsOfLabel', () => {
  it('labels the figures as current, distinct from period figures', () => {
    expect(balanceSheetAsOfLabel({ as_of: '2026-12-24' })).toBe(
      'Current balances (live ledger as of 2026-12-24 — not period figures)'
    );
  });

  it('still distinguishes basis when as_of is missing', () => {
    expect(balanceSheetAsOfLabel({ as_of: null })).toBe(
      'Current balances (live ledger — not period figures)'
    );
    expect(balanceSheetAsOfLabel({})).toContain('not period figures');
  });
});
