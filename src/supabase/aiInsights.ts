/**
 * MODULO AI Accountant — Increment 1 data layer.
 *
 * Typed, per-domain module (same pattern as src/supabase/loans.ts) for the
 * read-only insight RPCs installed by
 * supabase/migrations/20261224150000_modulo_ai_insights.sql.
 *
 * Trust boundary: every figure comes from Postgres (the RPCs reuse
 * get_profit_and_loss / vw_balance_sheet / get_journal_summary /
 * get_project_poc — no accounting math is re-implemented client-side).
 * The AI model never produces numbers; it only narrates the JSON these
 * loaders return (see supabase/functions/ai-summary).
 */
import { isAdmin, isCeo, canWrite, ALL, CEO, CEO_PAYROLL_WRITE } from '../lib/permissions';

/**
 * The Supabase client (and the rest of supabaseClient.ts) is loaded lazily:
 * aiInsights stays importable in pure-logic tests (node env has no Vite env
 * vars, and supabaseClient fails fast by design at import time).
 */
type SupabaseClientInstance = typeof import('../supabaseClient')['supabase'];

async function rpcClient(): Promise<SupabaseClientInstance> {
  const { supabase } = await import('../supabaseClient');
  return supabase;
}

/** Same contract as lib/rpc/accountant.callRpc, via the lazy client. */
async function callInsightRpc<T>(
  functionName: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const supabase = await rpcClient();
  const { data, error } = await supabase.rpc(functionName, args);
  if (error) throw error;
  return data as T;
}

/* ------------------------------------------------------------------ */
/*  Types — mirror the jsonb shapes returned by the ai_* RPCs          */
/* ------------------------------------------------------------------ */

export interface AiPeriod {
  start: string;
  end: string;
}

export interface AiLine {
  code: string;
  name: string;
  amount: number;
}

export interface AiFinancialSummary {
  period: AiPeriod;
  /** PERIOD figures — scoped to the requested date range. */
  pnl: {
    scope?: string;
    income_total: number;
    expense_total: number;
    net_profit: number;
    income_lines: AiLine[];
    expense_lines: AiLine[];
  };
  /**
   * CURRENT ledger position (vw_balance_sheet has no date filter) — NOT a
   * period figure. `total_equity_incl_period_profit` adds the period net
   * profit above to the equity accounts total, mirroring the Financials
   * panel reconciliation (equity + netProfit).
   */
  balance_sheet: {
    scope: string;
    as_of: string;
    total_assets: number;
    total_liabilities: number;
    total_equity_accounts: number;
    total_equity_incl_period_profit: number;
    account_count: number;
    basis_note: string;
  };
  journal: {
    entry_count: number;
    total_debit: number;
    total_credit: number;
  };
  generated_at: string;
}

export interface AiProjectPerformanceRow {
  project_id: string;
  project_name: string;
  status: string | null;
  contract_value: number | null;
  estimated_cost: number | null;
  revenue: number | null;
  expenses: number | null;
  margin: number | null;
  poc_computable: boolean | null;
  poc_percent: number | null;
  projected_margin: number | null;
  revenue_recognized: number | null;
  gross_profit_recognized: number | null;
  actual_cost: number | null;
  notes: string | null;
}

/**
 * Aggregated, anonymized payroll figures — no employee names or ids, and no
 * salary ranges: gross_min/gross_max were removed in review round 1 because a
 * min/max pair narrows the lowest- and highest-paid employee, which the
 * totals alone do not. `sanitizePayrollSummary` strips those keys defensively
 * in case an older RPC build is still deployed.
 */
export interface AiPayrollSummary {
  year: number;
  runs: number;
  headcount: number;
  payslip_lines: number;
  gross_total: number;
  paye_total: number;
  ssnit_employee_total: number;
  ssnit_employer_total: number;
  loan_deduction_total: number;
  net_total: number;
  anomalies: {
    loan_deduction_exceeds_gross_lines: number;
    negative_net_lines: number;
  };
}

export interface AiAnomalyEntry {
  date?: string;
  description?: string;
  total_amount?: number;
  entry_count?: number;
  entry_numbers?: string[];
  entry_number?: string;
}

export interface AiAnomalies {
  period: AiPeriod;
  duplicate_pairs: AiAnomalyEntry[];
  duplicate_entry_count: number;
  reversed_entries: number;
  round_amount_entries: number;
  round_amount_sample: AiAnomalyEntry[];
  /**
   * Journal entries covered by the scan. The counts cover EVERY entry in the
   * period; only the displayed lists (samples above) are capped.
   */
  entries_scanned?: number;
  largest_monthly_debit_swing: {
    month: string | null;
    pct_vs_previous: number | null;
  };
  note: string;
}

/* ------------------------------------------------------------------ */
/*  Client-side access guards (the database enforces them again)       */
/* ------------------------------------------------------------------ */

export const AI_ACCESS_DENIED = 'AI insights are restricted to the accountant and CEO.';
export const AI_PAYROLL_DENIED =
  'AI payroll summary requires the admin, CEO or payroll token.';

/** Mirror of the RPC guard: 'all' or 'ceo:access'. */
export function requireAiInsightAccess(permissions: string[]): void {
  if (!canViewAiInsights(permissions)) throw new Error(AI_ACCESS_DENIED);
}

export function canViewAiInsights(permissions: string[]): boolean {
  return isAdmin(permissions) || isCeo(permissions);
}

/** Mirror of the ai_payroll_summary guard: 'all' | 'ceo:access' | 'ceo:payroll:write'. */
export function canViewAiPayrollSummary(permissions: string[]): boolean {
  return (
    permissions.includes(ALL) ||
    permissions.includes(CEO) ||
    canWrite(permissions, CEO_PAYROLL_WRITE)
  );
}

export function requireAiPayrollAccess(permissions: string[]): void {
  if (!canViewAiPayrollSummary(permissions)) throw new Error(AI_PAYROLL_DENIED);
}

/* ------------------------------------------------------------------ */
/*  Loaders                                                            */
/* ------------------------------------------------------------------ */

export async function loadAiFinancialSummary(
  period: AiPeriod,
  permissions: string[]
): Promise<AiFinancialSummary> {
  requireAiInsightAccess(permissions);
  return callInsightRpc<AiFinancialSummary>('ai_financial_summary', {
    p_start_date: period.start,
    p_end_date: period.end,
  });
}

export async function loadAiProjectPerformance(
  period: AiPeriod,
  permissions: string[]
): Promise<AiProjectPerformanceRow[]> {
  requireAiInsightAccess(permissions);
  return callInsightRpc<AiProjectPerformanceRow[]>('ai_project_performance', {
    p_start_date: period.start,
    p_end_date: period.end,
  });
}

export async function loadAiPayrollSummary(
  year: number,
  permissions: string[]
): Promise<AiPayrollSummary> {
  requireAiPayrollAccess(permissions);
  const raw = await callInsightRpc<unknown>('ai_payroll_summary', { p_year: year });
  // Privacy defense-in-depth: strip any salary-range keys before they can
  // reach component state, in case an older RPC build is still deployed.
  return sanitizePayrollSummary(raw);
}

export async function loadAiAnomalies(
  period: AiPeriod,
  permissions: string[]
): Promise<AiAnomalies> {
  requireAiInsightAccess(permissions);
  return callInsightRpc<AiAnomalies>('ai_anomalies', {
    p_start_date: period.start,
    p_end_date: period.end,
  });
}

/* ------------------------------------------------------------------ */
/*  AI narrative (optional layer on top of the engine figures)         */
/* ------------------------------------------------------------------ */

export type AiNarrativeKind = 'financial' | 'payroll' | 'anomalies';

/**
 * Ask the ai-summary Edge Function to narrate engine output.
 * The function re-verifies the caller's permission tokens, calls the same
 * ai_* RPCs and instructs the model to use ONLY the returned JSON figures.
 * Fails closed: without a deployed function or a configured provider key
 * the engine data on the panel remains fully usable.
 */
export async function requestAiNarrative(
  kind: AiNarrativeKind,
  payload: Record<string, unknown>,
  permissions: string[]
): Promise<string> {
  if (kind === 'payroll') requireAiPayrollAccess(permissions);
  else requireAiInsightAccess(permissions);

  const supabase = await rpcClient();
  const { data, error } = await supabase.functions.invoke('ai-summary', {
    body: { kind, ...payload },
  });
  if (error) throw new Error(error.message || 'AI summary request failed.');
  const parsed = data as { summary?: string } | null;
  if (!parsed || typeof parsed.summary !== 'string' || parsed.summary.length === 0) {
    throw new Error('AI summary returned no content.');
  }
  return parsed.summary;
}

/* ------------------------------------------------------------------ */
/*  Pure helpers (unit-tested, no Supabase dependency)                 */
/* ------------------------------------------------------------------ */

/** Jan 1 – Dec 31 of the given year, as ISO date strings. */
export function yearPeriod(year: number): AiPeriod {
  return { start: `${year}-01-01`, end: `${year}-12-31` };
}

/** "—" for null/undefined, otherwise a percentage with fixed digits. */
export function pctLabel(pct: number | null | undefined, digits = 1): string {
  if (pct === null || pct === undefined || Number.isNaN(pct)) return "—";
  return `${pct.toFixed(digits)}%`;
}

/** Human sentence for the largest month-over-month debit swing. */
export function swingLabel(swing: {
  month: string | null;
  pct_vs_previous: number | null;
}): string {
  if (!swing.month || swing.pct_vs_previous === null || swing.pct_vs_previous === undefined) {
    return 'Not enough months in the period to measure swings.';
  }
  return `${swing.month}: total debits moved ${swing.pct_vs_previous.toFixed(1)}% vs the previous month.`;
}

/**
 * An exact round amount: non-zero and an integer multiple of 1000.
 * Mirrors the ai_anomalies SQL predicate (total <> 0 and total % 1000 = 0).
 */
export function isRoundAmount(total: number | null | undefined): boolean {
  if (total === null || total === undefined || !Number.isFinite(total)) return false;
  const abs = Math.abs(total);
  return abs !== 0 && abs % 1000 === 0;
}

/**
 * Count round-amount entries over the FULL population of entry totals.
 * Regression guard for review round 1: the SQL must never compute this count
 * from a capped subset (it previously ran over only the largest 100 entries).
 * Mirrors ai_anomalies: zero totals are excluded, every other entry counts.
 */
export function countRoundAmounts(totals: Array<number | null | undefined>): number {
  return totals.reduce<number>((n, t) => (isRoundAmount(t) ? n + 1 : n), 0);
}

/**
 * One-line privacy scrub for the payroll payload: removes gross_min/gross_max
 * and any other key that is not part of the approved aggregate shape. The RPC
 * no longer returns them; this keeps an older deployment from leaking them
 * through the client.
 */
export function sanitizePayrollSummary(raw: unknown): AiPayrollSummary {
  const ALLOWED: ReadonlySet<string> = new Set([
    'year', 'runs', 'headcount', 'payslip_lines',
    'gross_total', 'paye_total', 'ssnit_employee_total', 'ssnit_employer_total',
    'loan_deduction_total', 'net_total', 'anomalies',
  ]);
  const source = (raw ?? {}) as Record<string, unknown>;
  const clean: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    if (ALLOWED.has(key)) clean[key] = source[key];
  }
  clean.anomalies = {
    loan_deduction_exceeds_gross_lines: Number(
      (source.anomalies as Record<string, unknown> | undefined)
        ?.loan_deduction_exceeds_gross_lines ?? 0
    ),
    negative_net_lines: Number(
      (source.anomalies as Record<string, unknown> | undefined)
        ?.negative_net_lines ?? 0
    ),
  };
  return clean as unknown as AiPayrollSummary;
}

/**
 * Label for the balance-sheet section: makes explicit that these are CURRENT
 * ledger figures (vw_balance_sheet basis), distinct from the period P&L.
 */
export function balanceSheetAsOfLabel(bs: {
  as_of?: string | null;
}): string {
  const asOf = bs?.as_of;
  return asOf
    ? `Current balances (live ledger as of ${asOf} — not period figures)`
    : 'Current balances (live ledger — not period figures)';
}
