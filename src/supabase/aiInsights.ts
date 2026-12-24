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
  pnl: {
    income_total: number;
    expense_total: number;
    net_profit: number;
    income_lines: AiLine[];
    expense_lines: AiLine[];
  };
  balance_sheet: {
    total_assets: number;
    total_liabilities: number;
    total_equity: number;
    account_count: number;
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

/** Aggregated, anonymized payroll figures — no employee names or ids. */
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
  gross_min: number | null;
  gross_max: number | null;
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
  return callInsightRpc<AiPayrollSummary>('ai_payroll_summary', { p_year: year });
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
