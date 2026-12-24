import { describe, it, expect } from 'vitest';
import {
  yearPeriod,
  pctLabel,
  swingLabel,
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
