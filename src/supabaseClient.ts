import { createClient, Session } from '@supabase/supabase-js';
import { normalizeTaxRate } from './utils/invoiceUtils';
import { canViewFinancialReports } from './lib/permissions';
import type {
  Account,
  Project,
  Employee,
  JournalEntry,
  JournalLine,
  Invoice,
  InvoiceItem,
  Payment,
  PayrollRun,
  PayrollLine,
  PayslipDetails,
  RecordInvoicePaymentResult,
  TaxConfig,
  TaxRates,
  PayeBracket,
  AppData,
  AppSettingsData,
  Db,
  Bill,
  BillPayment,
  BankReconciliation,
  BankReconciliationItem,
  ProjectPoc,
  AccountingPeriod,
} from './types';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

if (!supabaseUrl || !supabaseKey) {
  throw new Error(
    'Missing Supabase environment variables. Ensure VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY are set in your .env file.'
  );
}

// This frontend is intentionally single-tab oriented. Supabase Auth's default
// browser lock can leave an orphaned Web Lock behind after a tab crash/reload,
// which can block getSession(), sign-in, and other Auth operations indefinitely.
// Bypass that cross-tab coordination so Auth calls cannot deadlock on navigator.locks.
const noOpLock = async <T>(
  _name: string,
  _acquireTimeout: number,
  fn: () => Promise<T>
): Promise<T> => fn();

export const supabase = createClient(supabaseUrl, supabaseKey, {
  auth: {
    lock: noOpLock,
  },
});

export const FINANCIAL_REPORT_ACCESS_DENIED =
  'Access denied. You do not have permission to view financial reports.';

export async function requireFinancialReportAccess(permissions: string[]): Promise<void> {
  const { data: { session }, error } = await supabase.auth.getSession();
  if (error) throw error;
  if (!session || !canViewFinancialReports(permissions)) {
    throw new Error(FINANCIAL_REPORT_ACCESS_DENIED);
  }
}

function financialReportError(error: unknown): Error {
  const errorRecord = typeof error === 'object' && error !== null ? error : null;
  const errorMessage = error instanceof Error
    ? error.message
    : errorRecord && 'message' in errorRecord && typeof errorRecord.message === 'string'
      ? errorRecord.message
      : '';
  if (/permission denied|not authorized|unauthorized|insufficient privilege/i.test(errorMessage)) {
    return new Error(FINANCIAL_REPORT_ACCESS_DENIED);
  }
  if (errorRecord && 'code' in errorRecord && errorRecord.code === '42501') {
    return new Error(FINANCIAL_REPORT_ACCESS_DENIED);
  }
  return error instanceof Error ? error : new Error(errorMessage || String(error ?? 'Financial report request failed.'));
}

/* ------------------------------------------------------------------ */
/*  Row mappers (snake_case ↔ camelCase)                                */
/* ------------------------------------------------------------------ */

interface AccountRow {
  code: string;
  name: string;
  type: string;
  reporting_group?: string | null;
  normal?: string | null;
  is_payment_account?: boolean | null;
  is_default?: boolean | null;
  role?: string | null;
}

function accountFromRow(r: AccountRow): Account {
  return {
    code: r.code,
    name: r.name,
    type: r.type,
    reportingGroup: r.reporting_group,
    normal: r.normal,
    isPaymentAccount: r.is_payment_account ?? false,
    isDefault: r.is_default ?? false,
    role: r.role ?? null,
  };
}

function accountToRow(a: Account): AccountRow {
  return {
    code: a.code,
    name: a.name,
    type: a.type,
    reporting_group: a.reportingGroup ?? null,
    normal: a.normal ?? null,
    is_payment_account: a.isPaymentAccount ?? false,
    is_default: a.isDefault ?? false,
    role: a.role ?? null,
  };
}

/**
 * Helper to find an account by its functional role.
 * Returns the first matching account or undefined if not found.
 */
export function findAccountByRole(accounts: Account[], role: string): Account | undefined {
  return accounts.find(a => a.role === role);
}

/**
 * Helper to find multiple accounts by a list of roles.
 * Returns all matching accounts.
 */
export function findAccountsByRole(accounts: Account[], roles: string[]): Account[] {
  return accounts.filter(a => a.role && roles.includes(a.role));
}

/**
 * Helper to find all current asset accounts (for balance sheet grouping).
 * The database role is the source of truth; do not silently guess from code ranges.
 */
export function getCurrentAssets(accounts: Account[]): Account[] {
  const byRole = accounts.filter(a => a.role === 'current-asset');
  if (byRole.length === 0) {
    throw new Error('Current asset accounts are not configured. Please contact your admin.');
  }
  return byRole;
}

/**
 * Helper to find the default payment account.
 * Combines two predicates: is_payment_account = true AND is_default = true.
 * Falls back to the first is_payment_account if no explicit default is set.
 *
 * NOTE: `is_default` is shared across ALL account categories (AP, AR, revenue, etc).
 * This helper only scopes to WHERE is_payment_account = true, so 2100 AP / 1130 AR / 4100 revenue
 * defaults are intentionally LEFT UNTOUCHED by callers who use this helper.
 */
export function findDefaultPaymentAccount(accounts: Account[]): Account | undefined {
  const paymentAccounts = accounts.filter(a => a.isPaymentAccount);
  if (paymentAccounts.length === 0) return undefined;
  const explicit = paymentAccounts.find(a => a.isDefault);
  return explicit ?? paymentAccounts[0];
}

interface ProjectRow {
  id: string;
  name: string;
  status?: string | null;
  project_type?: string | null;
  recognition_method?: string | null;
  contract_value?: number | null;
  estimated_cost?: number | null;
}

function normalizeRecognitionMethod(value: string | null | undefined): string {
  if (!value) return "POINT_IN_TIME";
  const normalized = value.toLowerCase().replace(/[^a-z0-9]/g, "_");
  if (normalized === "poc" || normalized === "percentage_of_completion") return "POC";
  if (normalized === "point_in_time") return "POINT_IN_TIME";
  return "POINT_IN_TIME";
}

function projectFromRow(r: ProjectRow): Project {
  return {
    id: r.id,
    name: r.name,
    status: r.status,
    projectType: r.project_type,
    recognitionMethod: normalizeRecognitionMethod(r.recognition_method),
    contractValue: r.contract_value,
    estimatedCost: r.estimated_cost,
  };
}

function projectToRow(p: Project): ProjectRow {
  return {
    id: p.id,
    name: p.name,
    status: p.status ?? null,
    project_type: p.projectType ?? null,
    recognition_method: p.recognitionMethod ?? null,
  };
}

interface EmployeeRow {
  id: string;
  name: string;
  base_salary?: number | null;
  active?: boolean | null;
  ssnit_no?: string | null;
  nia_card?: string | null;
  designation?: string | null;
  exempt_paye?: boolean | null;
  exempt_ssnit?: boolean | null;
  position_id?: string | null;
  portal_access?: boolean | null;
  email?: string | null;
  phone?: string | null;
  auth_user_id?: string | null;
  onboarding_status?: Employee['onboardingStatus'] | null;
  invited_at?: string | null;
}

function employeeFromRow(r: EmployeeRow): Employee {
  return {
    id: r.id,
    name: r.name,
    baseSalary: r.base_salary ?? 0,
    active: r.active ?? true,
    ssnitNo: r.ssnit_no,
    niaCard: r.nia_card,
    designation: r.designation,
    exemptPaye: r.exempt_paye ?? false,
    exemptSsnit: r.exempt_ssnit ?? false,
    positionId: r.position_id ?? null,
    portalAccess: r.portal_access ?? false,
      email: r.email ?? null,
      phone: r.phone ?? null,
      authUserId: r.auth_user_id ?? null,
      onboardingStatus: r.onboarding_status ?? 'not_invited',
      invitedAt: r.invited_at ?? null,
  };
}

function employeeToRow(e: Employee): EmployeeRow {
  return {
    id: e.id,
    name: e.name,
    base_salary: e.baseSalary ?? null,
    active: e.active ?? true,
    ssnit_no: e.ssnitNo ?? null,
    nia_card: e.niaCard ?? null,
    designation: e.designation ?? null,
    position_id: e.positionId ?? null,
    portal_access: e.portalAccess ?? false,
    exempt_paye: e.exemptPaye ?? false,
    exempt_ssnit: e.exemptSsnit ?? false,
    email: e.email ?? null,
    phone: e.phone ?? null,
      // Intentionally omitted: auth_user_id, onboarding_status, invited_at.
      // Those are only ever written by inviteEmployee() / the self-service password
      // flow — never by the generic "save employee" form — so we don't risk
      // clobbering onboarding state on an unrelated edit.
  };
}

interface JournalLineRow {
  account_code: string;
  debit: number;
  credit: number;
}

function journalLineFromRow(r: JournalLineRow): JournalLine {
  return {
    account: r.account_code,
    debit: Number(r.debit) || 0,
    credit: Number(r.credit) || 0,
  };
}

function journalLineToRow(l: JournalLine, entryId: string): JournalLineRow & { entry_id: string } {
  return { entry_id: entryId, account_code: l.account, debit: l.debit ?? 0, credit: l.credit ?? 0 };
}

interface InvoiceItemRow {
  id: string;
  line_type?: string | null;
  description?: string | null;
  unit?: string | null;
  qty?: number | null;
  rate?: number | null;
}

function invoiceItemFromRow(r: InvoiceItemRow): InvoiceItem {
  return {
    id: r.id,
    lineType: (r.line_type as InvoiceItem['lineType']) ?? 'item',
    description: r.description ?? '',
    unit: r.unit,
    qty: r.qty ?? 0,
    rate: r.rate ?? 0,
  };
}

function invoiceItemToRow(it: InvoiceItem, invoiceId: string): InvoiceItemRow & { invoice_id: string } {
  return {
    id: it.id,
    invoice_id: invoiceId,
    line_type: it.lineType ?? null,
    description: it.description ?? null,
    unit: it.unit ?? null,
    qty: it.qty ?? null,
    rate: it.rate ?? null,
  };
}

interface PaymentRow {
  id: string;
  date: string;
  amount_ghs?: number | null;
  method?: string | null;
  reference?: string | null;
}

function paymentFromRow(r: PaymentRow): Payment {
  return {
    id: r.id,
    date: r.date,
    amountGHS: r.amount_ghs ?? 0,
    method: r.method ?? '',
    reference: r.reference,
  };
}

function paymentToRow(p: Payment, invoiceId: string): PaymentRow & { invoice_id: string } {
  return {
    id: p.id,
    invoice_id: invoiceId,
    date: p.date,
    amount_ghs: p.amountGHS ?? null,
    method: p.method ?? null,
    reference: p.reference ?? null,
  };
}

interface InvoiceRow {
  id: string;
  invoice_number: string;
  date: string;
  due_date?: string | null;
  bill_to?: string | null;
  client_phone?: string | null;
  for_text?: string | null;
  location?: string | null;
  project?: string | null;
  project_label?: string | null;
  currency?: string | null;
  exchange_rate?: number | null;
  discount_pct?: number | null;
  revenue_account?: string | null;
  status?: string | null;
  totals?: Invoice['totals'] | null;
  journal_entry_id?: string | null;
  reversal_entry_id?: string | null;
}

function invoiceFromRow(r: InvoiceRow): Invoice {
  return {
    id: r.id,
    invoiceNumber: r.invoice_number,
    date: r.date,
    dueDate: r.due_date,
    billTo: r.bill_to ?? '',
    clientPhone: r.client_phone ?? null,
    forText: r.for_text,
    location: r.location,
    project: r.project,
    projectLabel: r.project_label,
    currency: (r.currency as import('./types').Currency) ?? 'GHS',
    exchangeRate: r.exchange_rate ?? 1,
    discountPct: r.discount_pct ?? 0,
    revenueAccount: r.revenue_account,
    status: (r.status as import('./types').InvoiceStatus) ?? 'Sent',
    totals: r.totals ?? ({} as Invoice['totals']),
    journalEntryId: r.journal_entry_id ?? null,
    reversalJournalEntryId: r.reversal_entry_id ?? null,
  };
}

function invoiceToRow(inv: Invoice): InvoiceRow {
  return {
    id: inv.id,
    invoice_number: inv.invoiceNumber,
    date: inv.date,
    due_date: inv.dueDate ?? null,
    bill_to: inv.billTo ?? null,
    client_phone: inv.clientPhone ?? null,
    for_text: inv.forText ?? null,
    location: inv.location ?? null,
    project: inv.project ?? null,
    project_label: inv.projectLabel ?? null,
    currency: inv.currency ?? null,
    exchange_rate: inv.exchangeRate ?? null,
    discount_pct: inv.discountPct ?? null,
    revenue_account: inv.revenueAccount ?? null,
    status: inv.status ?? null,
    totals: inv.totals ?? null,
    journal_entry_id: inv.journalEntryId ?? null,
    reversal_entry_id: inv.reversalJournalEntryId ?? null,
  };
}

interface PayrollLineRow {
  employee_id: string;
  name?: string | null;
  gross?: number | null;
  ssnit_employee?: number | null;
  employee_ssnit_tier1?: number | null;
  employee_tier2?: number | null;
  ssnit_employer?: number | null;
  paye?: number | null;
  loan_deduction?: number | null;
  net?: number | null;
}

function payrollLineFromRow(r: PayrollLineRow): PayrollLine {
  return {
    employeeId: r.employee_id,
    name: r.name ?? '',
    gross: r.gross ?? 0,
    ssnitEmployee: r.ssnit_employee ?? 0,
    ssnitTier1: r.employee_ssnit_tier1 ?? null,
    ssnitTier2: r.employee_tier2 ?? null,
    ssnitEmployer: r.ssnit_employer ?? 0,
    paye: r.paye ?? 0,
    loanDeduction: r.loan_deduction ?? 0,
    net: r.net ?? 0,
  };
}

function payrollLineToRow(l: PayrollLine, runId: string): PayrollLineRow & { run_id: string } {
  return {
    run_id: runId,
    employee_id: l.employeeId,
    name: l.name ?? null,
    gross: l.gross ?? null,
    ssnit_employee: l.ssnitEmployee ?? null,
    employee_ssnit_tier1: l.ssnitTier1 ?? null,
    employee_tier2: l.ssnitTier2 ?? null,
    ssnit_employer: l.ssnitEmployer ?? null,
    paye: l.paye ?? null,
    loan_deduction: l.loanDeduction ?? null,
    net: l.net ?? null,
  };
}

/* ------------------------------------------------------------------ */
/*  Bill mappers                                                        */
/* ------------------------------------------------------------------ */

interface BillRow {
  id: string;
  bill_number: string;
  date: string;
  due_date?: string | null;
  vendor: string;
  description?: string | null;
  project?: string | null;
  amount?: number | null;
  status?: string | null;
  paid_amount?: number | null;
  outstanding_amount?: number | null;
  register_status?: string | null;
}

interface BillPaymentRow {
  id: string;
  bill_id: string;
  date: string;
  amount?: number | null;
  method?: string | null;
  reference?: string | null;
  reversed_at?: string | null;
}

function billFromRow(r: BillRow): Bill {
  return {
    id: r.id,
    billNumber: r.bill_number,
    date: r.date,
    dueDate: r.due_date,
    vendor: r.vendor,
    description: r.description,
    project: r.project,
    amount: r.amount ?? 0,
    paidAmount: Number(r.paid_amount ?? 0),
    outstandingAmount: Number(r.outstanding_amount ?? r.amount ?? 0),
    status: (r.register_status as Bill['status']) ?? (r.status as Bill['status']) ?? 'Unpaid',
    payments: [],
  };
}

function billToRow(b: Bill): BillRow {
  return {
    id: b.id,
    bill_number: b.billNumber,
    date: b.date,
    due_date: b.dueDate ?? null,
    vendor: b.vendor,
    description: b.description ?? null,
    project: b.project ?? null,
    amount: b.amount ?? null,
    status: b.status ?? null,
  };
}

function billPaymentFromRow(r: BillPaymentRow): BillPayment {
  return {
    id: r.id,
    date: r.date,
    amount: r.amount ?? 0,
    method: r.method ?? '',
    reference: r.reference,
  };
}

function normalizeBillPaymentDescription(description: string | null | undefined, bills: BillRow[] = []): string | null {
  if (!description) return description ?? null;

  const billMatch = description.match(/on bill\s+([A-Z0-9-]+)/i);
  if (!billMatch) return description;

  const billNumber = billMatch[1];
  const vendor = bills.find((bill) => bill.bill_number === billNumber)?.vendor?.trim();
  if (!vendor) return description;

  const prefixMatch = description.match(/^(.*?on bill\s+[A-Z0-9-]+)/i);
  const prefix = prefixMatch ? prefixMatch[1] : 'Payment';

  return `${prefix} — ${vendor}`;
}

function billPaymentToRow(p: BillPayment, billId: string): BillPaymentRow {
  return {
    id: p.id,
    bill_id: billId,
    date: p.date,
    amount: p.amount ?? null,
    method: p.method ?? null,
    reference: p.reference ?? null,
  };
}
/* ------------------------------------------------------------------ */
/* Bank Reconciliation mappers                                         */
/* ------------------------------------------------------------------ */

interface BankReconciliationRow {
  id: string;
  account_code: string;
  statement_date: string;
  statement_balance: number;
  status: string;
}

function bankReconciliationFromRow(r: BankReconciliationRow): BankReconciliation {
  return {
    id: r.id,
    accountCode: r.account_code,
    statementDate: r.statement_date,
    statementBalance: r.statement_balance ?? 0,
    status: (r.status as BankReconciliation['status']) ?? 'Draft',
    items: [],
  };
}

function bankReconciliationToRow(r: BankReconciliation): BankReconciliationRow {
  return {
    id: r.id,
    account_code: r.accountCode,
    statement_date: r.statementDate,
    statement_balance: r.statementBalance,
    status: r.status,
  };
}

interface BankReconciliationItemRow {
  id: string;
  reconciliation_id: string;
  journal_entry_id: string;
  account_code: string;
  amount: number;
}

function bankRecItemFromRow(r: BankReconciliationItemRow): BankReconciliationItem {
  return {
    id: r.id,
    reconciliationId: r.reconciliation_id,
    journalEntryId: r.journal_entry_id,
    accountCode: r.account_code,
    amount: r.amount ?? 0,
  };
}

function bankRecItemToRow(i: BankReconciliationItem): BankReconciliationItemRow {
  return {
    id: i.id,
    reconciliation_id: i.reconciliationId,
    journal_entry_id: i.journalEntryId,
    account_code: i.accountCode,
    amount: i.amount,
  };
}
/* ------------------------------------------------------------------ */
/*  Auth                                                                */
/* ------------------------------------------------------------------ */

export async function signIn(email: string, password: string): Promise<NonNullable<Session>> {
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw error;
  if (!data.session) throw new Error('No session returned after sign-in');
  return data.session;
}

export async function signUp(email: string, password: string): Promise<void> {
  const { error } = await supabase.auth.signUp({ email, password });
  if (error) throw error;
}

export async function signOut(): Promise<void> {
  const { error } = await supabase.auth.signOut();
  if (error) throw error;
}

export async function getSession(): Promise<Session | null> {
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  return data.session;
}

export async function postJournalEntry(
  date: string,
  description: string | null,
  project: string | null,
  lines: { account: string; debit: number; credit: number }[]
): Promise<string> {
  const { data: newEntryId, error } = await supabase.rpc('post_journal_entry', {
    p_date: date,
    p_description: description,
    p_project: project,
    p_lines: lines,
  });
  if (error) throw error;
  return newEntryId as string;
}

export interface CreateExpenseDraftInput {
  date: string;
  vendor: string;
  description: string;
  amount: number;
  project: string | null;
}

export interface ExpenseAccountRow {
  code: string;
  name: string;
  kind: 'expense' | 'payment';
  reporting_group: string;
}

export interface ExpenseSuggestion {
  tier: 'vendor_and_description' | 'vendor';
  reason: string;
  match_count: number;
  expense_account_code: string;
  payment_account_code: string;
}

export interface CreateExpenseDraftResult {
  expense_id: string;
  expense_number: string;
  status: 'Draft';
  suggestion: ExpenseSuggestion | null;
}

export interface ExpenseRow {
  id: string;
  expense_number: string;
  vendor_payee: string;
  description: string;
  amount: number;
  transaction_date: string;
  project: string | null;
  status: 'Draft' | 'Posted' | 'Cancelled';
  expense_account_code: string | null;
  payment_account_code: string | null;
  suggested_expense_account_code: string | null;
  suggested_payment_account_code: string | null;
  suggestion_reason: string | null;
  suggestion_match_count: number | null;
  posted_journal_entry_id: string | null;
  posted_by: string | null;
  posted_at: string | null;
}

export interface PostExpenseTransactionResult {
  expense_id: string;
  status: 'Posted';
  journal_entry_id: string;
  entry_number: string;
  expense_account_code: string;
  payment_account_code: string;
  already_posted: boolean;
}

export interface CancelExpenseResult {
  expense_id: string;
  status: 'Cancelled';
  already_cancelled: boolean;
}

export async function listExpenseAccounts(): Promise<ExpenseAccountRow[]> {
  const { data, error } = await supabase.rpc('list_expense_accounts');
  if (error) throw error;
  return (data ?? []) as ExpenseAccountRow[];
}

export async function listExpenses(): Promise<ExpenseRow[]> {
  const { data, error } = await supabase.from('expenses').select(
    'id, expense_number, vendor_payee, description, amount, transaction_date, project, status, expense_account_code, payment_account_code, suggested_expense_account_code, suggested_payment_account_code, suggestion_reason, suggestion_match_count, posted_journal_entry_id, posted_by, posted_at'
  );
  if (error) throw error;
  return (data ?? []) as ExpenseRow[];
}

export interface ExpenseReportFilters {
  startDate?: string;
  endDate?: string;
  project?: string;
  expenseAccount?: string;
  paymentAccount?: string;
  vendor?: string;
  status?: ExpenseRow['status'] | '';
  sortBy: 'date' | 'expense_number' | 'vendor' | 'amount' | 'status';
  sortDirection: 'asc' | 'desc';
}

export interface ExpenseRegisterReportRow {
  expense_id: string;
  expense_number: string;
  transaction_date: string;
  vendor_payee: string;
  description: string;
  project: string | null;
  expense_account_code: string | null;
  expense_account_name: string | null;
  payment_account_code: string | null;
  payment_account_name: string | null;
  amount: number;
  posted_amount: number | null;
  posted_amount_matches: boolean | null;
  status: ExpenseRow['status'];
  journal_entry_id: string | null;
  journal_entry_number: string | null;
  journal_date: string | null;
  posted_at: string | null;
  total_count: number;
  total_posted_amount: number;
}

export interface ExpenseReportPage {
  rows: ExpenseRegisterReportRow[];
  totalPostedAmount: number;
  hasMore: boolean;
}

export async function getExpenseReportPage(
  filters: ExpenseReportFilters,
  offset: number,
  limit: number
): Promise<ExpenseReportPage> {
  const { data, error } = await supabase.rpc('rpt_expense_register', {
    p_start_date: filters.startDate ?? null,
    p_end_date: filters.endDate ?? null,
    p_project: filters.project ?? null,
    p_expense_account: filters.expenseAccount ?? null,
    p_payment_account: filters.paymentAccount ?? null,
    p_vendor: filters.vendor?.trim() || null,
    p_status: filters.status || null,
    p_sort_by: filters.sortBy,
    p_sort_dir: filters.sortDirection,
    p_limit: limit,
    p_offset: offset,
  });
  if (error) throw error;

  const rows = (data ?? []) as ExpenseRegisterReportRow[];
  const totalCount = Number(rows[0]?.total_count ?? 0);

  return {
    rows,
    totalPostedAmount: Number(rows[0]?.total_posted_amount ?? 0),
    hasMore: offset + rows.length < totalCount,
  };
}

export async function createExpenseDraft(params: CreateExpenseDraftInput): Promise<CreateExpenseDraftResult> {
  const { data, error } = await supabase.rpc('create_expense', {
    p_transaction_date: params.date,
    p_vendor_payee: params.vendor,
    p_description: params.description,
    p_amount: params.amount,
    p_project: params.project ?? null,
  });
  if (error) throw error;
  return data as CreateExpenseDraftResult;
}

export async function postExpenseTransaction(
  expenseId: string,
  expenseAccountCode: string,
  paymentAccountCode: string
): Promise<PostExpenseTransactionResult> {
  const { data, error } = await supabase.rpc('post_expense_transaction', {
    p_expense_id: expenseId,
    p_expense_account_code: expenseAccountCode,
    p_payment_account_code: paymentAccountCode,
  });
  if (error) throw error;
  return data as PostExpenseTransactionResult;
}

export async function cancelExpense(expenseId: string): Promise<CancelExpenseResult> {
  const { data, error } = await supabase.rpc('cancel_expense', {
    p_expense_id: expenseId,
  });
  if (error) throw error;
  return data as CancelExpenseResult;
}

export async function voidInvoiceRpc(invoiceId: string, reason?: string): Promise<unknown> {
  const { data: employeeId, error: empErr } = await supabase.rpc('my_employee_id');
  if (empErr) throw empErr;
  if (!employeeId) throw new Error('Could not resolve your employee record — contact an administrator.');

  const { data: reversalEntryId, error } = await supabase.rpc('void_invoice', {
    p_invoice_id: invoiceId,
    p_performed_by: employeeId,
    p_reason: reason ?? null,
  });
  if (error) throw error;
  return reversalEntryId;
}

/**
 * Post a vendor bill atomically: inserts the bills row AND creates the matching
 * journal entry (Dr Expense / Cr AP) in a single guarded transaction.
 * Use this instead of direct .from('bills').upsert() which is blocked by
 * lock_bill_payments_writes trigger.
 */
export async function postBill(params: {
  bill_number: string;
  date: string;
  due_date: string | null;
  vendor: string;
  description: string | null;
  project: string | null;
  amount: number;
  expense_account_code: string;
  ap_account_code: string;
}): Promise<{
  bill_id: string;
  bill_number: string;
  journal_entry_id: string;
  ap_account_code: string;
  status: string;
}> {
  const { data, error } = await supabase.rpc('post_bill', {
    p_bill_number: params.bill_number,
    p_date: params.date,
    p_due_date: params.due_date,
    p_vendor: params.vendor,
    p_description: params.description,
    p_project: params.project,
    p_amount: params.amount,
    p_expense_account_code: params.expense_account_code,
    p_ap_account_code: params.ap_account_code,
  });
  if (error) throw error;
  return (data ?? {
    bill_id: '',
    bill_number: '',
    journal_entry_id: '',
    ap_account_code: params.ap_account_code,
    status: 'Unpaid',
  }) as {
    bill_id: string;
    bill_number: string;
    journal_entry_id: string;
    ap_account_code: string;
    status: string;
  };
}

/**
 * Post a bill payment atomically: inserts the bill_payments row AND creates
 * the matching journal entry (Dr AP / Cr Cash/Bank) in a single guarded
 * transaction. Use this instead of direct .from('bill_payments').insert()
 * which is blocked by lock_bill_payments_writes trigger.
 */
export async function postBillPayment(params: {
  bill_id: string;
  date: string;
  amount: number;
  method: string;
  reference: string | null;
  payment_account_code: string;
}): Promise<{ bill_payment_id?: string; payment_id?: string; journal_entry_id: string; bill_status: string; bill_outstanding: number }> {
  const { data, error } = await supabase.rpc('post_bill_payment', {
    p_bill_id: params.bill_id,
    p_date: params.date,
    p_amount: params.amount,
    p_method: params.method,
    p_reference: params.reference,
    p_payment_account_code: params.payment_account_code,
  });
  if (error) throw error;
  return (data ?? {}) as {
    bill_payment_id?: string;
    payment_id?: string;
    journal_entry_id: string;
    bill_status: string;
    bill_outstanding: number;
  };
}

/* ------------------------------------------------------------------ */
/*  Financial views / RPC                                               */
/* ------------------------------------------------------------------ */

export interface TrialBalanceRow {
  code: string;
  name: string;
  type: string;
  total_debit: number;
  total_credit: number;
  balance: number;
}

export async function getTrialBalance(): Promise<TrialBalanceRow[]> {
  const { data, error } = await supabase.from('vw_trial_balance').select('*');
  if (error) {
    console.error('Error fetching Trial Balance:', error);
    return [];
  }
  return (data ?? []) as TrialBalanceRow[];
}

export interface LedgerRow {
  entry_id: string | null;
  entry_number: string | null;
  entry_date: string;
  description: string | null;
  project: string | null;
  reversed: boolean;
  reversal_of: string | null;
  debit: number;
  credit: number;
  running_balance: number;
  is_opening_balance: boolean;
}

export async function getAccountLedger(accountCode: string, startDate?: string | null, endDate?: string | null): Promise<LedgerRow[]> {
  const { data, error } = await supabase.rpc('get_account_ledger', {
    p_account_code: accountCode,
    p_start_date: startDate ?? null,
    p_end_date: endDate ?? null,
  });
  if (error) {
    console.error('Error fetching account ledger:', error);
    throw new Error(error.message);
  }
  return (data ?? []) as LedgerRow[];
}

export type ReportSortDirection = 'asc' | 'desc';

export interface ReportAccountActivityRow {
  row_type: string;
  line_id: string | null;
  entry_id: string | null;
  entry_number: string | null;
  entry_date: string | null;
  description: string | null;
  project: string | null;
  reversal_role: string | null;
  linked_entry_id: string | null;
  linked_entry_number: string | null;
  debit: number | null;
  credit: number | null;
  running_balance: number | null;
  opening_balance: number;
  closing_balance: number;
  total_count: number;
}

export interface AccountActivityFilters {
  accountCode: string;
  startDate?: string;
  endDate?: string;
  project?: string;
  sortBy: 'date' | 'entry_number' | 'debit' | 'credit';
  sortDirection: ReportSortDirection;
}

export interface ReportPage<T> {
  rows: T[];
  totalCount: number;
  hasMore: boolean;
}

export async function getReportAccountActivity(
  filters: AccountActivityFilters,
  offset: number,
  limit: number
): Promise<ReportPage<ReportAccountActivityRow>> {
  const { data, error } = await supabase.rpc('rpt_account_activity', {
    p_account_code: filters.accountCode,
    p_start_date: filters.startDate ?? null,
    p_end_date: filters.endDate ?? null,
    p_project: filters.project ?? null,
    p_sort_by: filters.sortBy,
    p_sort_dir: filters.sortDirection,
    p_limit: limit,
    p_offset: offset,
  });
  if (error) throw error;
  const rows = (data ?? []) as ReportAccountActivityRow[];
  const totalCount = Number(rows[0]?.total_count ?? 0);
  const activityCount = rows.filter((row) => row.line_id !== null).length;
  return { rows, totalCount, hasMore: offset + activityCount < totalCount };
}

export interface ReportProjectTransactionRow {
  line_id: string;
  entry_id: string;
  entry_number: string;
  entry_date: string;
  description: string | null;
  project: string | null;
  account_code: string;
  account_name: string;
  account_type: string;
  reporting_group: string | null;
  debit: number;
  credit: number;
  amount: number;
  reversal_role: string | null;
  linked_entry_id: string | null;
  linked_entry_number: string | null;
  total_count: number;
}

export interface ProjectTransactionFilters {
  project: string | null;
  startDate?: string;
  endDate?: string;
  accountCode?: string;
  sortBy: 'date' | 'account' | 'amount';
  sortDirection: ReportSortDirection;
}

export async function getReportProjectTransactions(
  filters: ProjectTransactionFilters,
  offset: number,
  limit: number,
  permissions: string[]
): Promise<ReportPage<ReportProjectTransactionRow>> {
  await requireFinancialReportAccess(permissions);
  const { data, error } = await supabase.rpc('rpt_project_transactions', {
    p_project: filters.project,
    p_start_date: filters.startDate ?? null,
    p_end_date: filters.endDate ?? null,
    p_account_code: filters.accountCode ?? null,
    p_sort_by: filters.sortBy,
    p_sort_dir: filters.sortDirection,
    p_limit: limit,
    p_offset: offset,
  });
  if (error) throw financialReportError(error);
  const rows = (data ?? []) as ReportProjectTransactionRow[];
  const totalCount = Number(rows[0]?.total_count ?? 0);
  return { rows, totalCount, hasMore: offset + rows.length < totalCount };
}

export interface ReportJournalRow {
  entry_id: string;
  entry_number: string;
  entry_date: string;
  description: string | null;
  project: string | null;
  reversal_role: string | null;
  linked_entry_id: string | null;
  linked_entry_number: string | null;
  line_id: string;
  account_code: string;
  account_name: string;
  debit: number;
  credit: number;
  is_filter_match: boolean;
  entry_total_debit: number;
  entry_total_credit: number;
  total_count: number;
}

export interface JournalTransactionFilters {
  startDate?: string;
  endDate?: string;
  accountCode?: string;
  project?: string;
  reference?: string;
  sortBy: 'date' | 'entry_number';
  sortDirection: ReportSortDirection;
}

export interface ReportJournalPage extends ReportPage<ReportJournalRow> {
  entryCount: number;
}

export async function getReportJournalPage(
  filters: JournalTransactionFilters,
  offset: number,
  limit: number
): Promise<ReportJournalPage> {
  const { data, error } = await supabase.rpc('rpt_journal_transactions', {
    p_start_date: filters.startDate ?? null,
    p_end_date: filters.endDate ?? null,
    p_account_code: filters.accountCode ?? null,
    p_project: filters.project ?? null,
    p_reference: filters.reference?.trim() || null,
    p_sort_by: filters.sortBy,
    p_sort_dir: filters.sortDirection,
    p_limit: limit,
    p_offset: offset,
  });
  if (error) throw error;
  const rows = (data ?? []) as ReportJournalRow[];
  const entryCount = new Set(rows.map((row) => row.entry_id)).size;
  const totalCount = Number(rows[0]?.total_count ?? 0);
  return { rows, entryCount, totalCount, hasMore: offset + entryCount < totalCount };
}

export interface ReportJournalEntryDetails {
  id: string;
  entry_number: string;
  date: string;
  description: string | null;
  project: string | null;
  reversed: boolean;
  reversal_of: string | null;
  lines: Array<{ id: string; account_code: string; debit: number; credit: number }>;
}

export async function getReportJournalEntry(entryId: string): Promise<ReportJournalEntryDetails | null> {
  const { data: entry, error: entryError } = await supabase.from('journal_entries')
    .select('id, entry_number, date, description, project, reversed, reversal_of')
    .eq('id', entryId)
    .maybeSingle();
  if (entryError) throw entryError;
  if (!entry) return null;

  const { data: lines, error: linesError } = await supabase.from('journal_lines')
    .select('id, account_code, debit, credit')
    .eq('entry_id', entryId);
  if (linesError) throw linesError;
  return { ...entry, reversed: Boolean(entry.reversed), lines: lines ?? [] };
}

export interface ReportProfitLossRow {
  code: string;
  name: string;
  type: string;
  reporting_group: string | null;
  total_debit: number;
  total_credit: number;
  amount: number;
}

export async function getReportProfitAndLoss(
  startDate: string,
  endDate: string,
  project: string,
  permissions: string[]
): Promise<ReportProfitLossRow[]> {
  await requireFinancialReportAccess(permissions);
  const { data, error } = await supabase.rpc('get_profit_and_loss', {
    p_start_date: startDate,
    p_end_date: endDate,
    p_project: project,
  });
  if (error) throw financialReportError(error);
  return (data ?? []) as ReportProfitLossRow[];
}

export async function getReportProjectPnl(
  startDate: string,
  endDate: string,
  project: string | null,
  permissions: string[]
): Promise<ReportProfitLossRow[]> {
  await requireFinancialReportAccess(permissions);
  const { data, error } = await supabase.rpc('rpt_project_pnl', {
    p_start_date: startDate,
    p_end_date: endDate,
    p_project: project,
  });
  if (error) throw financialReportError(error);
  return (data ?? []) as ReportProfitLossRow[];
}

export interface ReportAccountSummaryRow {
  account_code: string;
  account_name: string;
  account_type: string;
  normal_balance: string;
  reporting_group: string | null;
  opening_balance: number;
  period_debit: number;
  period_credit: number;
  closing_balance: number;
  total_count: number;
  total_period_debit: number;
  total_period_credit: number;
}

export interface AccountSummaryFilters {
  startDate?: string;
  endDate?: string;
  accountType?: string;
  reportingGroup?: string;
  includeZero: boolean;
  sortBy: 'code' | 'name' | 'type' | 'reporting_group' | 'opening_balance' | 'closing_balance';
  sortDirection: ReportSortDirection;
}

export async function getReportAccountSummary(
  filters: AccountSummaryFilters,
  offset: number,
  limit: number
): Promise<ReportPage<ReportAccountSummaryRow>> {
  const { data, error } = await supabase.rpc('rpt_account_summary', {
    p_start_date: filters.startDate ?? null,
    p_end_date: filters.endDate ?? null,
    p_account_type: filters.accountType ?? null,
    p_reporting_group: filters.reportingGroup ?? null,
    p_include_zero: filters.includeZero,
    p_sort_by: filters.sortBy,
    p_sort_dir: filters.sortDirection,
    p_limit: limit,
    p_offset: offset,
  });
  if (error) throw error;
  const rows = (data ?? []) as ReportAccountSummaryRow[];
  const totalCount = Number(rows[0]?.total_count ?? 0);
  return { rows, totalCount, hasMore: offset + rows.length < totalCount };
}

export async function getBalanceSheet(): Promise<TrialBalanceRow[]> {
  const { data, error } = await supabase.from('vw_balance_sheet').select('*');
  if (error) {
    console.error('Error fetching Balance Sheet:', error);
    return [];
  }
  return (data ?? []) as TrialBalanceRow[];
}

export interface ProfitLossRow {
  code: string;
  name: string;
  type: string;
  total_debit: number;
  total_credit: number;
  balance: number;
}

export interface CashFlowRow {
  entry_id: string;
  entry_number: string;
  date: string;
  description: string | null;
  net: number;
  running: number;
}

export async function getCashFlow(startDate: string, endDate: string): Promise<CashFlowRow[]> {
  const { data, error } = await supabase.rpc('get_cash_flow', {
    p_start_date: startDate,
    p_end_date: endDate,
  });
  if (error) {
    console.error('Error fetching Cash Flow:', error);
    return [];
  }
  return ((data ?? []) as CashFlowRow[]).map((row) => ({
    ...row,
    net: Number(row.net) || 0,
    running: Number(row.running) || 0,
  }));
}

export async function getProfitAndLoss(
  startDate: string,
  endDate: string,
  project: string | null | undefined,
  permissions: string[]
): Promise<ProfitLossRow[]> {
  await requireFinancialReportAccess(permissions);
  const params: Record<string, unknown> = {
    p_start_date: startDate,
    p_end_date: endDate,
  };
  if (project && project !== 'company') {
    params.p_project = project;
  }
  const { data, error } = await supabase.rpc('get_profit_and_loss', params);
  if (error) throw financialReportError(error);
  return (data ?? []) as ProfitLossRow[];
}

/**
 * Fetch Percentage-of-Completion figures for a single project.
 * Returns exactly one row sourced from public.get_project_poc(p_project) / public.vw_project_poc.
 * Figures are NULL when poc_computable is false — the UI must NOT fabricate them.
 */
export async function getProjectPoc(projectId: string, permissions: string[]): Promise<ProjectPoc | null> {
  if (!projectId || projectId === 'company') return null;
  await requireFinancialReportAccess(permissions);
  const { data, error } = await supabase.rpc('get_project_poc', {
    p_project: projectId,
  });
  if (error) throw financialReportError(error);
  const arr = data as ProjectPoc[] | ProjectPoc | null;
  if (!arr) throw new Error(FINANCIAL_REPORT_ACCESS_DENIED);
  const row = Array.isArray(arr) ? arr[0] : arr;
  if (!row) throw new Error(FINANCIAL_REPORT_ACCESS_DENIED);
  return row as ProjectPoc;
}

export interface InvoiceSummaryRow {
  id: string;
  currency: string | null;
  grand_total: number | null;
  total_ghs: number | null;
  paid: number | null;
  balance: number | null;
  balance_ghs: number | null;
}

export async function getInvoiceSummaries(
  invoiceIds: string[],
  permissions: string[]
): Promise<InvoiceSummaryRow[]> {
  await requireFinancialReportAccess(permissions);
  if (invoiceIds.length === 0) return [];

  const { data, error } = await supabase
    .from('vw_invoice_summary')
    .select('id, currency, grand_total, total_ghs, paid, balance, balance_ghs')
    .in('id', invoiceIds);
  if (error) throw financialReportError(error);
  const rows = (data ?? []) as InvoiceSummaryRow[];
  const returnedIds = new Set(rows.map((row) => row.id));
  if (invoiceIds.some((id) => !returnedIds.has(id))) {
    throw new Error(FINANCIAL_REPORT_ACCESS_DENIED);
  }
  return rows;
}

/* ------------------------------------------------------------------ */
/*  Accounting Periods                                                  */
/* ------------------------------------------------------------------ */

export function normalizePeriodRow(raw: Record<string, unknown>): AccountingPeriod {
  const periodCode =
    (raw.period_code as string) ??
    (raw.period as string) ??
    (raw.period_key as string) ??
    (raw.period_month as string) ??
    '';

  const startDate =
    (raw.start_date as string) ??
    (raw.start as string) ??
    (raw.period_start as string) ??
    (raw.from_date as string) ??
    '';

  const derivedYear: number = (() => {
    if (periodCode && /^\d{4}-\d{2}/.test(periodCode)) return parseInt(periodCode.slice(0, 4), 10);
    if (startDate && /^\d{4}-\d{2}-\d{2}/.test(startDate)) return parseInt(startDate.slice(0, 4), 10);
    const rawYear = raw.year ?? raw.calendar_year ?? raw.fy_year;
    if (typeof rawYear === 'number') return rawYear;
    if (typeof rawYear === 'string' && /^\d{4}$/.test(rawYear)) return parseInt(rawYear, 10);
    return 0;
  })();

  const derivedMonth: number = (() => {
    if (periodCode && /^\d{4}-\d{2}/.test(periodCode)) return parseInt(periodCode.slice(5, 7), 10);
    if (startDate && /^\d{4}-\d{2}-\d{2}/.test(startDate)) return parseInt(startDate.slice(5, 7), 10);
    const rawMonth = raw.month ?? raw.calendar_month;
    if (typeof rawMonth === 'number') return rawMonth;
    if (typeof rawMonth === 'string' && /^\d{1,2}$/.test(rawMonth)) return parseInt(rawMonth, 10);
    return 0;
  })();

  const rawStatus =
    (raw.status as string) ??
    (raw.period_status as string) ??
    (raw.state as string) ??
    'NOT_OPEN';
  const status = String(rawStatus).toLowerCase();

  const rawFyId = raw.financial_year_id;
  const rawFy = raw.financial_year ?? raw.fy ?? raw.year;
  const financial_year: number | string =
    typeof rawFy === 'number' ? rawFy :
    typeof rawFy === 'string' && /^\d{4}$/.test(rawFy) ? parseInt(rawFy, 10) :
    derivedYear || (rawFyId as string) || '';

  return {
    ...raw,
    id:
      (raw.id as string) ??
      (raw.period_id as string) ??
      (raw.uuid as string) ??
      (raw.pk as string) ??
      '',
    period: periodCode,
    year: derivedYear,
    month: derivedMonth,
    name:
      (raw.period_name as string) ??
      (raw.name as string) ??
      (raw.display_name as string) ??
      (raw.label as string) ??
      periodCode,
    start_date: startDate,
    end_date:
      (raw.end_date as string) ??
      (raw.end as string) ??
      (raw.period_end as string) ??
      (raw.to_date as string) ??
      '',
    status,
    is_current:
      (raw.is_current as boolean) ??
      (raw.current_period as boolean) ??
      (raw.current as boolean) ??
      false,
    financial_year,
    financial_year_id: (rawFyId as string) ?? null,
    opened_at: (raw.opened_at as string) ?? null,
    opened_by: (raw.opened_by as string) ?? null,
    closed_at: (raw.closed_at as string) ?? null,
    closed_by: (raw.closed_by as string) ?? null,
    reopened_at: (raw.reopened_at as string) ?? null,
    reopened_by: (raw.reopened_by as string) ?? null,
    reopen_reason: (raw.reopen_reason as string) ?? null,
    updated_at: (raw.updated_at as string) ?? null,
    created_at: (raw.created_at as string) ?? null,
  };
}

export async function getAccountingPeriods(): Promise<AccountingPeriod[]> {
  try {
    const { data, error } = await supabase.from('accounting_periods').select('*');
    if (error) {
      console.error('Error fetching accounting_periods:', error);
      return [];
    }
    const rows = ((data ?? []) as Record<string, unknown>[]).map(normalizePeriodRow);
    rows.sort((a, b) => {
      if (a.year !== b.year) return a.year - b.year;
      if (a.month !== b.month) return a.month - b.month;
      return 0;
    });
    return rows;
  } catch (err) {
    console.error('Unexpected error in getAccountingPeriods:', err);
    return [];
  }
}

export async function closeAccountingPeriodRpc(params: {
  periodId: string;
  reason?: string | null;
}): Promise<AccountingPeriod | null> {
  try {
    const { data, error } = await supabase.rpc('close_accounting_period', {
      p_period_id: params.periodId,
      p_reason: params.reason ?? null,
    });
    if (error) throw error;
    if (!data) return null;
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) return null;
    return normalizePeriodRow(row as Record<string, unknown>);
  } catch (err) {
    console.error('closeAccountingPeriodRpc failed:', err);
    throw err;
  }
}

export async function reopenAccountingPeriodRpc(params: {
  periodId: string;
  reason: string;
}): Promise<AccountingPeriod | null> {
  try {
    const { data, error } = await supabase.rpc('reopen_accounting_period', {
      p_period_id: params.periodId,
      p_reason: params.reason,
    });
    if (error) throw error;
    if (!data) return null;
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) return null;
    return normalizePeriodRow(row as Record<string, unknown>);
  } catch (err) {
    console.error('reopenAccountingPeriodRpc failed:', err);
    throw err;
  }
}

export function findPeriodByDate(
  periods: AccountingPeriod[],
  date: string | null | undefined
): AccountingPeriod | null {
  if (!periods || periods.length === 0 || !date) return null;
  const d = date.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  for (const p of periods) {
    if (!p.start_date || !p.end_date) continue;
    const s = p.start_date.slice(0, 10);
    const e = p.end_date.slice(0, 10);
    if (d >= s && d <= e) return p;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/*  Payroll automation                                                  */
/* ------------------------------------------------------------------ */

export async function runPayrollAndFetch(period: string): Promise<{ run: PayrollRun; journalEntry: JournalEntry }> {
  const { error: rpcError } = await supabase.rpc('run_payroll', { p_period: period });
  if (rpcError) {
    console.error('Error running payroll:', rpcError);
    throw rpcError;
  }

  const entryId = `JE-PAY-${period}`;

  const [runResult, entryResult] = await Promise.all([
    supabase.from('payroll_runs').select('*, payroll_lines(*)').eq('period', period).single(),
    supabase.from('journal_entries').select('*, journal_lines(*)').eq('id', entryId).single(),
  ]);

  if (runResult.error) {
    console.error('Error fetching posted payroll run:', runResult.error);
    throw new Error('PAYROLL_RESULTS_UNAVAILABLE');
  }
  if (entryResult.error) {
    console.error('Error fetching posted payroll journal entry:', entryResult.error);
    throw new Error('PAYROLL_RESULTS_UNAVAILABLE');
  }

  const runData = runResult.data as Record<string, unknown> & {
    payroll_lines?: PayrollLineRow[];
  };
  const entryData = entryResult.data as Record<string, unknown> & {
    journal_lines?: JournalLineRow[];
  };

  const run: PayrollRun = {
    id: String(runData.id),
    period: String(runData.period),
    entryNumber: runData.entry_number ? String(runData.entry_number) : null,
    postedAt: runData.posted_at ? String(runData.posted_at) : null,
    rows: (runData.payroll_lines ?? []).map(payrollLineFromRow),
  };

  const journalEntry: JournalEntry = {
    id: String(entryData.id),
    entryNumber: String(entryData.entry_number),
    date: String(entryData.date),
    description: entryData.description ? String(entryData.description) : null,
    period: entryData.period ? String(entryData.period) : null,
    project: entryData.project ? String(entryData.project) : null,
    lines: (entryData.journal_lines ?? []).map(journalLineFromRow),
  };

  if (run.rows.length === 0 || journalEntry.lines.length === 0) {
    throw new Error('PAYROLL_RESULTS_UNAVAILABLE');
  }

  return { run, journalEntry };
}

export async function fetchPayslip(runId: string, employeeId: string): Promise<PayslipDetails | null> {
  const { data, error } = await supabase.rpc('get_payslip', {
    p_run_id: runId,
    p_employee_id: employeeId,
  });
  if (error) throw error;
  return (data as PayslipDetails | null) ?? null;
}

/* ------------------------------------------------------------------ */
/*  Settings & tax config                                               */
/* ------------------------------------------------------------------ */

async function loadAppSettings(): Promise<AppSettingsData> {
  const { data, error } = await supabase.from('app_settings').select('data').eq('id', 1).maybeSingle();
  if (error) {
    console.error('Error loading app settings:', error);
    return {};
  }
  return (data?.data as AppSettingsData) ?? {};
}

async function mergeAppSettings(updates: AppSettingsData): Promise<AppSettingsData> {
  const existing = await loadAppSettings();
  const merged = { ...existing, ...updates };
  const { error } = await supabase.from('app_settings').upsert({ id: 1, data: merged });
  if (error) {
    console.error('Error saving app settings:', error);
    throw error;
  }
  return merged;
}

export async function loadTaxConfig(): Promise<TaxConfig> {
  const settings = await loadAppSettings();
  const hasOwn = (key: string) => Object.prototype.hasOwnProperty.call(settings, key);
  const fallback = {
    ssnitEmployeeRate: 0.055,
    ssnitEmployerRate: 0.135,
    nhilGetfundRate: 0.05,
    vatRate: 0.15,
  };

  return {
    rates: {
      ssnitEmployeeRate: normalizeTaxRate(hasOwn('ssnitEmployeeRate') ? settings.ssnitEmployeeRate : fallback.ssnitEmployeeRate),
      ssnitEmployerRate: normalizeTaxRate(hasOwn('ssnitEmployerRate') ? settings.ssnitEmployerRate : fallback.ssnitEmployerRate),
      nhilGetfundRate: normalizeTaxRate(hasOwn('nhilGetfundRate') ? settings.nhilGetfundRate : fallback.nhilGetfundRate),
      vatRate: normalizeTaxRate(hasOwn('vatRate') ? settings.vatRate : fallback.vatRate),
    },
    brackets: Array.isArray(settings.brackets) ? (settings.brackets as PayeBracket[]) : [],
  };
}

export async function saveTaxRates(rates: TaxRates): Promise<AppSettingsData> {
  return mergeAppSettings(rates);
}

export async function savePayeBrackets(brackets: PayeBracket[]): Promise<AppSettingsData> {
  return mergeAppSettings({ brackets });
}

export interface PayrollTaxConfiguration {
  employeeTier1Rate: number | null;
  employeeTier2Rate: number | null;
  employerSsnitRate: number | null;
  effectiveDate: string | null;
  brackets: Array<{ upto: number; rate: number }>;
}

export async function loadPayrollTaxConfiguration(): Promise<PayrollTaxConfiguration> {
  const [ratesResult, bracketsResult] = await Promise.all([
    supabase.from('app_tax_rates').select('*').limit(1).maybeSingle(),
    supabase.from('paye_brackets').select('upto_amount, rate').order('upto_amount'),
  ]);
  if (ratesResult.error) throw ratesResult.error;
  if (bracketsResult.error) throw bracketsResult.error;

  const rates = (ratesResult.data ?? {}) as Record<string, unknown>;
  const readRate = (key: string): number | null => {
    const value = rates[key];
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  };
  const effectiveValue = rates.effective_date ?? rates.effective_from ?? rates.valid_from;
  const brackets = (bracketsResult.data ?? []).map((row) => ({
    upto: Number(row.upto_amount),
    rate: Number(row.rate),
  })).filter((bracket) => !Number.isNaN(bracket.upto) && Number.isFinite(bracket.rate));

  return {
    employeeTier1Rate: readRate('employee_ssnit_tier1_rate'),
    employeeTier2Rate: readRate('employee_tier2_rate'),
    employerSsnitRate: readRate('ssnit_employer_rate'),
    effectiveDate: effectiveValue ? String(effectiveValue) : null,
    brackets,
  };
}

export function onAuthStateChange(callback: (session: Session | null) => void): () => void {
  const { data: listener } = supabase.auth.onAuthStateChange((_event, session) => {
    callback(session);
  });
  return () => listener.subscription.unsubscribe();
}

/* ------------------------------------------------------------------ */
/*  Load full ledger state                                              */
/* ------------------------------------------------------------------ */

interface JournalEntryRow {
  id: string;
  entry_number: string;
  date: string;
  description?: string | null;
  period?: string | null;
  project?: string | null;
  reversed?: boolean | null;
  reversal_of?: string | null;
}

interface PayrollRunRow {
  id: string;
  period: string;
  entry_number?: string | null;
  posted_at?: string | null;
}

async function currentUserCanViewFinancialReports(): Promise<boolean> {
  const { data: { user }, error: userError } = await supabase.auth.getUser();
  if (userError) throw userError;
  if (!user) return false;

  const { data, error } = await supabase
    .from('employees')
    .select('positions:position_id(permissions)')
    .eq('auth_user_id', user.id)
    .maybeSingle();
  if (error) throw error;

  const profile = data as { positions: { permissions?: string[] } | null } | null;
  return canViewFinancialReports(profile?.positions?.permissions ?? []);
}

export async function loadPortalState(): Promise<AppData | null> {
  try {
    const [
      { data: settingsData, error: settingsErr },
      { data: projects, error: projectsErr },
      { data: employees, error: employeesErr },
      { data: payrollRuns, error: payrollRunsErr },
      { data: payrollLines, error: payrollLinesErr },
    ] = await Promise.all([
      supabase.from('app_settings').select('data').eq('id', 1).maybeSingle(),
      supabase.from('projects')
        .select('id, name, status, project_type, recognition_method'),
      supabase.from('employees').select('*'),
      supabase.from('payroll_runs').select('*').order('period', { ascending: false }),
      supabase.from('payroll_lines').select('*'),
    ]);

    const firstError = settingsErr || projectsErr || employeesErr || payrollRunsErr || payrollLinesErr;
    if (firstError) throw firstError;

    const payrollRunsWithLines: PayrollRun[] = (payrollRuns ?? []).map((run: PayrollRunRow) => ({
      id: run.id,
      period: run.period,
      entryNumber: run.entry_number,
      postedAt: run.posted_at,
      rows: (payrollLines ?? [])
        .filter((line: PayrollLineRow & { run_id: string }) => line.run_id === run.id)
        .map(payrollLineFromRow),
    }));

    const settings = (settingsData?.data ?? {}) as AppSettingsData;
    return {
      ...settings,
      projects: (projects ?? []).map(projectFromRow),
      employees: (employees ?? []).map(employeeFromRow),
      payrollRuns: payrollRunsWithLines,
    } as AppData;
  } catch (err) {
    console.error('Error loading portal data:', err);
    return null;
  }
}

export async function loadLedgerState(): Promise<AppData | null> {
  try {
    if (!(await currentUserCanViewFinancialReports())) {
      return await loadPortalState();
    }
  } catch (err) {
    console.error('Could not verify financial report access; loading restricted portal data:', err);
    return await loadPortalState();
  }

  try {
    const [
      { data: settingsData, error: settingsErr },
      { data: accounts, error: accountsErr },
      { data: projects, error: projectsErr },
      { data: journalEntries, error: journalEntriesErr },
      { data: journalLines, error: journalLinesErr },
      { data: invoices, error: invoicesErr },
      { data: invoiceItems, error: invoiceItemsErr },
      { data: payments, error: paymentsErr },
      { data: employees, error: employeesErr },
      { data: payrollRuns, error: payrollRunsErr },
      { data: payrollLines, error: payrollLinesErr },
      { data: billsData, error: billsErr },
      { data: billPaymentsData, error: billPaymentsErr },
  { data: bankRecsData, error: bankRecsErr },
  { data: bankRecItemsData, error: bankRecItemsErr },
] = await Promise.all([
      supabase.from('app_settings').select('data').eq('id', 1).maybeSingle(),
      supabase.from('accounts').select('*'),
      supabase.from('projects').select('*'),
      supabase.from('journal_entries').select('*').order('date', { ascending: false }),
      supabase.from('journal_lines').select('*'),
      supabase.from('invoices').select('*').order('date', { ascending: false }),
      supabase.from('invoice_items').select('*'),
      supabase.from('payments').select('*'),
      supabase.from('employees').select('*'),
      supabase.from('payroll_runs').select('*').order('period', { ascending: false }),
      supabase.from('payroll_lines').select('*'),
      supabase.from('bill_register').select('*').order('date', { ascending: false }),
      supabase.from('bill_payments').select('*'),
  supabase.from('bank_reconciliations').select('*').order('statement_date', { ascending: false }),
  supabase.from('bank_reconciliation_items').select('*'),
])

    const firstError =
      settingsErr || accountsErr || projectsErr || journalEntriesErr || journalLinesErr ||
      invoicesErr || invoiceItemsErr || paymentsErr || employeesErr || payrollRunsErr || payrollLinesErr ||
      billsErr || billPaymentsErr || bankRecsErr || bankRecItemsErr;
    if (firstError) throw firstError;

    const journal: JournalEntry[] = (journalEntries ?? []).map((e: JournalEntryRow) => ({
      id: e.id,
      entryNumber: e.entry_number,
      date: e.date,
      description: normalizeBillPaymentDescription(e.description, billsData ?? []),
      period: e.period,
      project: e.project,
      lines: (journalLines ?? []).filter((l: JournalLineRow & { entry_id: string }) => l.entry_id === e.id).map(journalLineFromRow),
      reversed: (e as any).reversed ?? false,
      reversalOf: (e as any).reversal_of ?? null,
    }));

    const invoicedInvoices: Invoice[] = (invoices ?? []).map((inv: InvoiceRow) => ({
      ...invoiceFromRow(inv),
      items: (invoiceItems ?? []).filter((it: InvoiceItemRow & { invoice_id: string }) => it.invoice_id === inv.id).map(invoiceItemFromRow),
      payments: (payments ?? []).filter((p: PaymentRow & { invoice_id: string }) => p.invoice_id === inv.id).map(paymentFromRow),
    }));

    const payrollRunsWithLines: PayrollRun[] = (payrollRuns ?? []).map((run: PayrollRunRow) => ({
      id: run.id,
      period: run.period,
      entryNumber: run.entry_number,
      postedAt: run.posted_at,
      rows: (payrollLines ?? []).filter((l: PayrollLineRow & { run_id: string }) => l.run_id === run.id).map(payrollLineFromRow),
    }));

    const billsWithPayments: Bill[] = (billsData ?? []).map((b: BillRow) => ({
      ...billFromRow(b),
      // Reversed payments remain in the audit ledger but must not reduce
      // the bill's outstanding balance or appear as active payments.
      payments: (billPaymentsData ?? [])
        .filter((p: BillPaymentRow & { bill_id: string }) => p.bill_id === b.id && !p.reversed_at)
        .map(billPaymentFromRow),
    }));

    const bankReconciliations: BankReconciliation[] = (bankRecsData ?? []).map((r: BankReconciliationRow) => ({
    ...bankReconciliationFromRow(r),
    items: (bankRecItemsData ?? [])
      .filter((i: BankReconciliationItemRow & { reconciliation_id: string }) => i.reconciliation_id === r.id)
      .map(bankRecItemFromRow),
  }));

  const settings = (settingsData?.data ?? {}) as AppSettingsData;

  return {
    ...settings,
    accounts: (accounts ?? []).map(accountFromRow),
    projects: (projects ?? []).map(projectFromRow),
    journal,
    invoices: invoicedInvoices,
    employees: (employees ?? []).map(employeeFromRow),
    payrollRuns: payrollRunsWithLines,
    bills: billsWithPayments,
    bankReconciliations,
  } as AppData;
  } catch (err) {
    console.error('Error loading relational data:', err);
    return null;
  }
}

/* ------------------------------------------------------------------ */
/*  Save settings                                                       */
/* ------------------------------------------------------------------ */

export async function saveSettings(settingsData: Partial<AppData>): Promise<void> {
  const { accounts, projects, journal, invoices, employees, payrollRuns, bills, ...rest } = settingsData;
  const { error } = await supabase.from('app_settings').upsert({ id: 1, data: rest });
  if (error) {
    console.error('Error saving settings:', error);
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/*  Granular DB operations                                              */
/* ------------------------------------------------------------------ */

async function upsertTable<T>(tableName: string, rows: T[]): Promise<void> {
  if (!rows || rows.length === 0) return;
  const sanitizedRows = rows.map((row) => JSON.parse(JSON.stringify(row, (_k, value) => (value === undefined ? null : value))));
  const { error } = await supabase.from(tableName).upsert(sanitizedRows as Record<string, unknown>[]);
  if (error) {
    console.error(`Error upserting ${tableName}:`, error, sanitizedRows);
    throw error;
  }
}

async function deleteFromTable(tableName: string, column: string, value: string): Promise<void> {
  const { error } = await supabase.from(tableName).delete().eq(column, value);
  if (error) {
    console.error(`Error deleting from ${tableName}:`, error);
    throw error;
  }
}

export const db: Db = {
  saveAccounts: (accounts) => upsertTable('accounts', (accounts ?? []).map(accountToRow)),
  saveProjects: (projects) => upsertTable('projects', (projects ?? []).map(projectToRow)),
  saveEmployees: (employees) => upsertTable('employees', (employees ?? []).map(employeeToRow)),

  saveJournalEntry: async (entry) => {
    try {
      const lines = (entry.lines ?? []).map((l) => ({
        account: String(l.account ?? '').trim(),
        debit: Number(l.debit) || 0,
        credit: Number(l.credit) || 0,
      }));
      
      if (lines.length === 0) {
        throw new Error('Journal entry must have at least one line');
      }
      
      const { data: newEntryId, error } = await supabase.rpc('post_journal_entry', {
        p_date: entry.date,
        p_description: entry.description ?? null,
        p_project: entry.project ?? null,
        p_lines: lines,
      });
      
      if (error) {
        console.error('Error posting journal entry via RPC:', error);
        throw error;
      }
      
      return newEntryId;
    } catch (err) {
      console.error('Failed to save journal entry:', err);
      throw err;
    }
  },

  deleteJournalEntry: async (entryId: string) => {
    if (!entryId) return;
    const { error: delLinesErr } = await supabase.from('journal_lines').delete().eq('entry_id', entryId);
    if (delLinesErr) {
      console.error('Error deleting journal_lines for entry:', delLinesErr);
      throw delLinesErr;
    }
    const { error: delEntryErr } = await supabase.from('journal_entries').delete().eq('id', entryId);
    if (delEntryErr) {
      console.error('Error deleting journal_entry:', delEntryErr);
      throw delEntryErr;
    }
  },

  deleteJournalEntriesByInvoiceNumber: async (invoiceNumber: string) => {
    if (!invoiceNumber) return;
    // Find journal entries whose description mentions the invoice number, but ignore void reversal entries
    const { data: entries, error: selectErr } = await supabase
      .from('journal_entries')
      .select('id, entry_number, description')
      .ilike('description', `%${invoiceNumber}%`)
      .not('entry_number', 'like', 'JE-VOID-%');
    if (selectErr) {
      console.error('Error selecting journal entries for deletion:', selectErr);
      throw selectErr;
    }
    const ids = (entries ?? []).map((e: any) => e.id).filter(Boolean);
    if (ids.length === 0) return;
    // Delete journal_lines for these entries
    const { error: delLinesErr } = await supabase.from('journal_lines').delete().in('entry_id', ids);
    if (delLinesErr) {
      console.error('Error deleting journal_lines for invoice:', delLinesErr);
      throw delLinesErr;
    }
    // Delete the entries themselves
    const { error: delEntriesErr } = await supabase.from('journal_entries').delete().in('id', ids);
    if (delEntriesErr) {
      console.error('Error deleting journal_entries for invoice:', delEntriesErr);
      throw delEntriesErr;
    }
  },

  saveInvoice: async (invoice) => {
    const safeInvoice = {
      ...invoice,
      totals: {
        ...(invoice.totals ?? {}),
        subtotal: Number(invoice.totals?.subtotal ?? 0),
        discount: Number(invoice.totals?.discount ?? 0),
        newSubtotal: Number(invoice.totals?.newSubtotal ?? 0),
        nhilGetfund: Number(invoice.totals?.nhilGetfund ?? 0),
        vat: Number(invoice.totals?.vat ?? 0),
        grandTotal: Number(invoice.totals?.grandTotal ?? 0),
        grandTotalGHS: Number(invoice.totals?.grandTotalGHS ?? invoice.totals?.grandTotal ?? 0),
        newSubtotalGHS: Number(invoice.totals?.newSubtotalGHS ?? invoice.totals?.newSubtotal ?? 0),
        nhilGetfundGHS: Number(invoice.totals?.nhilGetfundGHS ?? invoice.totals?.nhilGetfund ?? 0),
        vatGHS: Number(invoice.totals?.vatGHS ?? invoice.totals?.vat ?? 0),
      },
      items: (invoice.items ?? []).map((it) => ({
        ...it,
        qty: Number(it.qty) || 0,
        rate: Number(it.rate) || 0,
      })),
      payments: (invoice.payments ?? []).map((p) => ({
        ...p,
        amountGHS: Number(p.amountGHS) || 0,
      })),
    };

    const row = invoiceToRow(safeInvoice);
    console.log('[saveInvoice] Upserting invoice row:', JSON.stringify(row, null, 2));
    let step = 'upsert invoices';
    try {
      await upsertTable('invoices', [row]);
    } catch (err) {
      throw new Error(`${step}: ${(err as Error).message}`);
    }
    step = 'delete old invoice_items';
    try {
      await deleteFromTable('invoice_items', 'invoice_id', invoice.id);
    } catch (err) {
      throw new Error(`${step}: ${(err as Error).message}`);
    }
    step = 'delete old payments';
    try {
      await deleteFromTable('payments', 'invoice_id', invoice.id);
    } catch (err) {
      throw new Error(`${step}: ${(err as Error).message}`);
    }
    if (safeInvoice.items && safeInvoice.items.length > 0) {
      step = 'upsert invoice_items';
      const itemRows = safeInvoice.items.map((it) => invoiceItemToRow(it, safeInvoice.id));
      console.log('[saveInvoice] Item rows:', JSON.stringify(itemRows, null, 2));
      try {
        await upsertTable('invoice_items', itemRows);
      } catch (err) {
        throw new Error(`${step}: ${(err as Error).message}`);
      }
    }
    if (safeInvoice.payments && safeInvoice.payments.length > 0) {
      step = 'upsert payments';
      try {
        await upsertTable('payments', safeInvoice.payments.map((p) => paymentToRow(p, safeInvoice.id)));
      } catch (err) {
        throw new Error(`${step}: ${(err as Error).message}`);
      }
    }
  },

  savePayrollRun: async (run) => {
    await upsertTable('payroll_runs', [
      {
        id: run.id,
        period: run.period,
        entry_number: run.entryNumber ?? null,
        posted_at: run.postedAt ?? new Date().toISOString(),
      },
    ]);
    await deleteFromTable('payroll_lines', 'run_id', run.id);
    if (run.rows && run.rows.length > 0) {
      await upsertTable('payroll_lines', run.rows.map((r) => payrollLineToRow(r, run.id)));
    }
  },

  saveBill: async (bill) => {
    await upsertTable('bills', [billToRow(bill)]);
    await deleteFromTable('bill_payments', 'bill_id', bill.id);
    if (bill.payments && bill.payments.length > 0) {
      await upsertTable('bill_payments', bill.payments.map((p) => billPaymentToRow(p, bill.id)));
    }
  },

  deleteAccount: (code) => deleteFromTable('accounts', 'code', code),
  deleteProject: (id) => deleteFromTable('projects', 'id', id),
  deleteEmployee: (id) => deleteFromTable('employees', 'id', id),
  deleteBill: (id) => deleteFromTable('bills', 'id', id),

  saveBankReconciliation: async (rec) => {
    await upsertTable('bank_reconciliations', [bankReconciliationToRow(rec)]);
    await deleteFromTable('bank_reconciliation_items', 'reconciliation_id', rec.id);
    if (rec.items && rec.items.length > 0) {
      await upsertTable('bank_reconciliation_items', rec.items.map(bankRecItemToRow));
    }
  },
  
  inviteEmployee: async (employeeId, email, redirectTo) => {
    const body: Record<string, unknown> = { employeeId };
    if (email) body.email = email;
    if (redirectTo) body.redirectTo = redirectTo;
    const { data, error } = await supabase.functions.invoke('invite-employee', {
      body,
    });
    if (error) {
      let message = error.message || 'Failed to send invite.';
      try {
        const body = await error.context?.json?.();
        if (body?.error) message = body.error;
      } catch {
        // ignore
      }
      throw new Error(message);
    }
    return data as { mode: 'invited' | 'resent'; authUserId: string };
  },

  completeOnboarding: async (employeeId, password) => {
    const { data, error } = await supabase.functions.invoke('complete-onboarding', {
      body: { employeeId, password },
    });
    if (error) {
      let message = error.message || 'Failed to complete onboarding.';
      try {
        const body = await error.context?.json?.();
        if (body?.error) message = body.error;
      } catch {
        // ignore
      }
      throw new Error(message);
    }
    return data;
  },

  deleteBankReconciliation: (id) => deleteFromTable('bank_reconciliations', 'id', id),
};

/* ------------------------------------------------------------------ */
/*  Invoice voiding via guarded RPC                                    */
/* ------------------------------------------------------------------ */

/**
 * Void an invoice atomically, creating a reversal journal entry.
 * Uses void_invoice() RPC which handles reversal JE, original's reversed flag,
 * invoice status, and audit trail in a single transaction.
 */
export async function voidInvoice(invoiceId: string, reason?: string | null): Promise<string> {
  try {
    // Get current user's employee ID for audit trail
    const { data: employeeId, error: empErr } = await supabase.rpc('my_employee_id');
    if (empErr || !employeeId) {
      throw new Error('Could not resolve current employee for void audit trail');
    }

    // Call void_invoice RPC — handles all reversal logic atomically
    const { data: reversalEntryId, error } = await supabase.rpc('void_invoice', {
      p_invoice_id: invoiceId,
      p_performed_by: employeeId,
      p_reason: reason ?? null,
    });

    if (error) {
      console.error('Error voiding invoice via RPC:', error);
      throw error;
    }

    return reversalEntryId;
  } catch (err) {
    console.error('Failed to void invoice:', err);
    throw err;
  }
}

export async function recordInvoicePayment(params: {
  invoiceId: string;
  date: string;
  amount: number;
  paymentAccountCode: string;
  method?: string | null;
  reference?: string | null;
}): Promise<RecordInvoicePaymentResult> {
  const { data, error } = await supabase.rpc('record_invoice_payment', {
    p_invoice_id: params.invoiceId,
    p_date: params.date,
    p_amount: params.amount,
    p_payment_account_code: params.paymentAccountCode,
    p_method: params.method ?? null,
    p_reference: params.reference ?? null,
  });
  if (error) throw error;
  return data as RecordInvoicePaymentResult;
}