import { describe, it, expect } from 'vitest';
import {
  ALL,
  CEO,
  CEO_LOANS_WRITE,
  CEO_PAYROLL_WRITE,
  CEO_EXPENSES_CREATE,
  DASHBOARD_OPS,
  PAYROLL_SELF,
  PAYROLL_STATEMENT,
  MEDIA_WRITE,
  PROJECTS_VIEW,
  LOANS_APPROVE,
  isAdmin,
  isCeo,
  canViewFinancialReports,
  canAccess,
  canWrite,
  canApproveLoans,
  getNavGroups,
  getMobileBottomNav,
  getMobileMoreItems,
} from './permissions';

const ADMIN = [ALL];
const CEO_USER = [CEO];

describe('role predicates', () => {
  it('identifies admins and CEOs', () => {
    expect(isAdmin(ADMIN)).toBe(true);
    expect(isAdmin(CEO_USER)).toBe(false);
    expect(isCeo(CEO_USER)).toBe(true);
    expect(isCeo([])).toBe(false);
  });

  it('limits financial reports to admins and CEOs', () => {
    expect(canViewFinancialReports(ADMIN)).toBe(true);
    expect(canViewFinancialReports(CEO_USER)).toBe(true);
    expect(canViewFinancialReports([])).toBe(false);
    expect(canViewFinancialReports([PAYROLL_SELF])).toBe(false);
  });
});

describe('canAccess', () => {
  it('always grants admins and CEOs access', () => {
    expect(canAccess(ADMIN, PAYROLL_SELF)).toBe(true);
    expect(canAccess(CEO_USER, LOANS_APPROVE)).toBe(true);
  });

  it('auto-grants portal-only tokens to non-admin users', () => {
    expect(canAccess([], DASHBOARD_OPS)).toBe(true);
    expect(canAccess([], PAYROLL_SELF)).toBe(true);
    expect(canAccess([], MEDIA_WRITE)).toBe(true);
  });

  it('requires the exact scoped token for non-portal access', () => {
    expect(canAccess([], PROJECTS_VIEW)).toBe(false);
    expect(canAccess([PROJECTS_VIEW], PROJECTS_VIEW)).toBe(true);
    expect(canAccess([PAYROLL_SELF], PROJECTS_VIEW)).toBe(false);
  });

  it('grants loan approval to users holding any approval token', () => {
    expect(canAccess([CEO_LOANS_WRITE], LOANS_APPROVE)).toBe(true);
    expect(canAccess([], LOANS_APPROVE)).toBe(false);
  });

  it('treats an empty required token as public access', () => {
    expect(canAccess([], '')).toBe(true);
  });
});

describe('canWrite', () => {
  it('admins can always write', () => {
    expect(canWrite(ADMIN, CEO_PAYROLL_WRITE)).toBe(true);
  });

  it('a CEO needs the specific write token', () => {
    expect(canWrite(CEO_USER, CEO_PAYROLL_WRITE)).toBe(false);
    expect(canWrite([CEO, CEO_PAYROLL_WRITE], CEO_PAYROLL_WRITE)).toBe(true);
  });
});

describe('canApproveLoans', () => {
  it('admins, CEOs and token holders can approve loans', () => {
    expect(canApproveLoans(ADMIN)).toBe(true);
    expect(canApproveLoans(CEO_USER)).toBe(true);
    expect(canApproveLoans([LOANS_APPROVE])).toBe(true);
    expect(canApproveLoans([CEO_LOANS_WRITE])).toBe(true);
    expect(canApproveLoans([])).toBe(false);
    expect(canApproveLoans([PAYROLL_SELF])).toBe(false);
  });
});

describe('getNavGroups', () => {
  const allKeys = (permissions: string[]) =>
    getNavGroups(permissions).flatMap((group) => group.keys);

  it('shows admin pages and hides employee portal pages for admins', () => {
    const keys = allKeys(ADMIN);
    expect(keys).toContain('dashboard');
    expect(keys).toContain('journal');
    expect(keys).toContain('expenses');
    expect(keys).toContain('accounting-periods');
    expect(keys).not.toContain('my-payslips');
    expect(keys).not.toContain('my-loans');
    expect(keys).toContain('logout');
  });

  it('orders groups starting with Overview', () => {
    const labels = getNavGroups(ADMIN).map((group) => group.label);
    expect(labels[0]).toBe('Overview');
    expect(labels).toContain('Operations');
    expect(labels).toContain('Setup');
  });

  it('hides admin-only and portal-only pages from the CEO', () => {
    const keys = allKeys(CEO_USER);
    expect(keys).toContain('invoicing');
    expect(keys).toContain('projects');
    expect(keys).toContain('loans');
    expect(keys).not.toContain('expenses');
    expect(keys).not.toContain('bank-reconciliation');
    expect(keys).not.toContain('accounts');
    expect(keys).not.toContain('accounting-periods');
    expect(keys).not.toContain('export');
    expect(keys).not.toContain('field-activity');
    expect(keys).not.toContain('my-payslips');
  });

  it('shows employees only their portal pages plus logout', () => {
    const keys = allKeys([PAYROLL_SELF, PAYROLL_STATEMENT, MEDIA_WRITE]);
    expect(keys).toEqual(expect.arrayContaining(['my-payslips', 'my-statement', 'media-library', 'logout']));
    expect(keys).not.toContain('dashboard');
    expect(keys).not.toContain('projects');
    expect(keys).not.toContain('expenses');
    expect(keys).not.toContain('journal');
  });

  it('shows the expenses page to users with an expense token', () => {
    const keys = allKeys([CEO_EXPENSES_CREATE]);
    expect(keys).toContain('expenses');
    expect(keys).not.toContain('dashboard');
  });
});

describe('getMobileBottomNav', () => {
  it('picks the admin quick tabs (NAV_CONFIG order)', () => {
    const keys = getMobileBottomNav(ADMIN).map((item) => item.key);
    expect(keys).toEqual(['dashboard', 'journal', 'invoicing', 'payroll']);
  });

  it('picks the CEO quick tabs (NAV_CONFIG order)', () => {
    const keys = getMobileBottomNav(CEO_USER).map((item) => item.key);
    expect(keys).toEqual(['dashboard', 'projects', 'invoicing', 'bills']);
  });

  it('picks PM tabs in priority order', () => {
    const keys = getMobileBottomNav([DASHBOARD_OPS, PAYROLL_SELF, PAYROLL_STATEMENT, PROJECTS_VIEW]).map((item) => item.key);
    expect(keys).toEqual(['pm-dashboard', 'my-payslips', 'projects']);
  });

  it('drops tabs the employee cannot access', () => {
    const keys = getMobileBottomNav([MEDIA_WRITE, PAYROLL_SELF]).map((item) => item.key);
    expect(keys).toEqual(['media-library', 'my-payslips']);
  });
});

describe('getMobileMoreItems', () => {
  it('always includes logout', () => {
    const keys = getMobileMoreItems(ADMIN).map((item) => item.key);
    expect(keys).toContain('logout');
  });

  it('excludes items already in the bottom bar for admins', () => {
    const keys = getMobileMoreItems(ADMIN).map((item) => item.key);
    expect(keys).not.toContain('invoicing');
    expect(keys).not.toContain('journal');
    expect(keys).not.toContain('dashboard');
    expect(keys).not.toContain('payroll');
  });
});
