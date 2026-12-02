import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import { Banknote, Loader2 } from 'lucide-react';
import Card from '../components/ui/Card';
import Button from '../components/ui/Button';
import SectionTitle from '../components/ui/SectionTitle';
import { inputStyle, labelStyle } from '../components/ui/styles';
import {
  createEmployeeLoan,
  loadActiveEmployees,
  loadAllLoans,
  loadLoanRepayments,
  loadPayrollRunReferences,
  recordLoanRepayment,
  type ActiveEmployee,
  type Loan,
  type LoanRepayment,
  type PayrollRunReference,
} from '../supabase/loans';
import { callRpc } from '../lib/rpc/accountant';
import { INK, MUTED, ALERT, GOLD, FONT_BODY, FONT_DISPLAY, FONT_MONO } from '../theme/tokens';
import type { UserProfile } from '../supabase/profile';

type RepaymentType = 'auto' | 'manual';

const money = (value: number | null | undefined) => `GHS ${Number(value ?? 0).toFixed(2)}`;
const PAGE_SIZE = 10;
const loanInputStyle = inputStyle as CSSProperties;
const isActiveLoan = (loan: Loan) => loan.status === 'Active' || loan.status === 'Approved';
const isPaidOffLoan = (loan: Loan) => loan.status === 'Paid Off' || loan.status === 'Settled';

export default function LoansPanel({ profile }: { profile: UserProfile }) {
  const [loans, setLoans] = useState<Loan[]>([]);
  const [repayments, setRepayments] = useState<LoanRepayment[]>([]);
  const [payrollRuns, setPayrollRuns] = useState<PayrollRunReference[]>([]);
  const [employees, setEmployees] = useState<ActiveEmployee[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [employeeId, setEmployeeId] = useState('');
  const [amount, setAmount] = useState('');
  const [purpose, setPurpose] = useState('');
  const [repaymentType, setRepaymentType] = useState<RepaymentType>('auto');
  const [installmentAmount, setInstallmentAmount] = useState('');
  const [actionLoan, setActionLoan] = useState<Loan | null>(null);
  const [rejectionReason, setRejectionReason] = useState('');
  const [voidReason, setVoidReason] = useState('');
  const [manualRepaymentLoan, setManualRepaymentLoan] = useState<Loan | null>(null);
  const [manualRepaymentAmount, setManualRepaymentAmount] = useState('');
  const [expandedLoanId, setExpandedLoanId] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState('');
  const [employeeFilter, setEmployeeFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [page, setPage] = useState(1);

  async function refresh() {
    setLoading(true);
    setError('');
    try {
      const [loanRows, repaymentRows, employeeRows] = await Promise.all([
        loadAllLoans(),
        loadLoanRepayments(),
        loadActiveEmployees(),
      ]);
      const payrollRunIds = Array.from(new Set(repaymentRows
        .map((repayment) => repayment.payroll_run_id || repayment.run_id)
        .filter((runId): runId is string => Boolean(runId))));
      const payrollRunRows = await loadPayrollRunReferences(payrollRunIds);
      setLoans(loanRows);
      setRepayments(repaymentRows);
      setEmployees(employeeRows);
      setPayrollRuns(payrollRunRows);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load loans.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void refresh(); }, []);

  const parsedAmount = Number(amount);
  const parsedInstallment = Number(installmentAmount);
  const amountValid = Number.isFinite(parsedAmount) && parsedAmount > 0;
  const installmentValid = repaymentType === 'manual' ||
    (Number.isFinite(parsedInstallment) && parsedInstallment > 0);
  const expectedMonths = repaymentType === 'auto' && installmentValid && amountValid
    ? Math.ceil(parsedAmount / parsedInstallment)
    : null;
  const finalInstallment = expectedMonths && repaymentType === 'auto'
    ? parsedAmount - parsedInstallment * (expectedMonths - 1)
    : null;

  async function submitCreate() {
    if (!employeeId) {
      setActionError('Select an active employee.');
      return;
    }
    if (!amountValid) {
      setActionError('Enter a loan amount greater than zero.');
      return;
    }
    if (!purpose.trim()) {
      setActionError('Enter the purpose or reason for the loan.');
      return;
    }
    if (!installmentValid) {
      setActionError('Enter an agreed monthly installment greater than zero.');
      return;
    }

    setSaving(true);
    setActionError('');
    try {
      await createEmployeeLoan({
        employeeId,
        amount: parsedAmount,
        reason: purpose.trim(),
        repaymentType,
        installmentAmount: repaymentType === 'auto' ? parsedInstallment : null,
      });
      setShowCreate(false);
      setEmployeeId('');
      setAmount('');
      setPurpose('');
      setRepaymentType('auto');
      setInstallmentAmount('');
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to create employee loan.');
    } finally {
      setSaving(false);
    }
  }

  async function approveLoan() {
    if (!actionLoan) return;
    const agreedType = actionLoan.repayment_type ?? repaymentType;
    const agreedInstallment = actionLoan.installment_amount ?? Number(installmentAmount);
    if (agreedType === 'auto' && (!Number.isFinite(agreedInstallment) || agreedInstallment <= 0)) {
      setActionError('Enter an installment amount for automatic repayment.');
      return;
    }
    setSaving(true);
    setActionError('');
    try {
      await callRpc('approve_loan', {
        p_loan_id: actionLoan.id,
        p_repayment_type: agreedType,
        p_installment_amount: agreedType === 'auto' ? agreedInstallment : null,
      });
      setActionLoan(null);
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to approve loan.');
    } finally {
      setSaving(false);
    }
  }

  async function rejectLoan() {
    if (!actionLoan) return;
    setSaving(true);
    setActionError('');
    try {
      await callRpc('reject_loan', { p_loan_id: actionLoan.id, p_reason: rejectionReason.trim() || null });
      setActionLoan(null);
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to reject loan.');
    } finally {
      setSaving(false);
    }
  }

  async function voidLoan() {
    if (!actionLoan) return;
    const reason = voidReason.trim();
    if (!reason) {
      setActionError('A reason is required to void a loan.');
      return;
    }
    setSaving(true);
    setActionError('');
    try {
      await callRpc('void_loan', {
        p_loan_id: actionLoan.id,
        p_performed_by: profile.employeeId,
        p_reason: reason,
      });
      setActionLoan(null);
      setVoidReason('');
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to void loan.');
    } finally {
      setSaving(false);
    }
  }

  async function submitManualRepayment() {
    if (!manualRepaymentLoan) return;
    const repayment = Number(manualRepaymentAmount);
    if (!Number.isFinite(repayment) || repayment <= 0) {
      setActionError('Enter a repayment amount greater than zero.');
      return;
    }
    setSaving(true);
    setActionError('');
    try {
      await recordLoanRepayment(manualRepaymentLoan.id, repayment);
      setManualRepaymentLoan(null);
      setManualRepaymentAmount('');
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to record repayment.');
    } finally {
      setSaving(false);
    }
  }

  function repaymentTotal(loanId: string) {
    return repayments
      .filter((repayment) => repayment.loan_id === loanId)
      .reduce((sum, repayment) => sum + Number(repayment.amount || 0), 0);
  }

  const employeeOptions = Array.from(new Map(loans.map((loan) => [
    loan.employee_id,
    { id: loan.employee_id, name: loan.employee?.name || loan.employee_id },
  ])).values()).sort((left, right) => left.name.localeCompare(right.name));

  const filteredLoans = loans.filter((loan) => {
    const term = search.trim().toLowerCase();
    const matchesSearch = !term || [
      loan.employee?.name,
      loan.employee_id,
      loan.purpose,
      loan.id,
    ].some((value) => String(value ?? '').toLowerCase().includes(term));
    const matchesEmployee = !employeeFilter || loan.employee_id === employeeFilter;
    const matchesStatus = statusFilter === 'all'
      || (statusFilter === 'Active' && isActiveLoan(loan))
      || (statusFilter === 'Paid Off' && isPaidOffLoan(loan))
      || loan.status === statusFilter;
    return matchesSearch && matchesEmployee && matchesStatus;
  });
  const pageCount = Math.max(1, Math.ceil(filteredLoans.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount);
  const pageLoans = filteredLoans.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  function renderLoans(title: string, rows: Loan[]) {
    return <Card style={{ marginBottom: 18 }}>
      <h3 style={{ marginTop: 0, color: INK, fontFamily: FONT_DISPLAY }}>{title} <small style={{ color: MUTED, fontFamily: FONT_BODY }}>({rows.length})</small></h3>
      {rows.length === 0 ? <div style={{ color: MUTED }}>No {title.toLowerCase()}.</div> : rows.map((loan) => {
        const history = repayments.filter((repayment) => repayment.loan_id === loan.id);
        const paid = repaymentTotal(loan.id);
        const balance = Number(loan.balance_remaining ?? Math.max(Number(loan.amount) - paid, 0));
        const historyOpen = expandedLoanId === loan.id;
        const canVoid = isActiveLoan(loan) && balance === Number(loan.amount) && paid === 0;
        const approvalDate = loan.approved_at ? new Date(loan.approved_at).toLocaleDateString('en-GB') : null;
        return <div key={loan.id} style={{ borderTop: '1px solid var(--rule)', padding: '12px 0' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ minWidth: 200, flex: '1 1 240px' }}>
              <strong>{loan.employee?.name || loan.employee_id}</strong>
              <div style={{ color: MUTED, fontSize: 12, marginTop: 4 }}>{loan.purpose || 'No purpose provided'}</div>
              <div style={{ color: MUTED, fontSize: 12, marginTop: 4 }}>
                {loan.repayment_type === 'manual' ? 'Manual repayment' : loan.repayment_type === 'auto' ? 'Automatic salary deduction' : 'Repayment method not set'}
                {loan.installment_amount != null ? ` · ${money(loan.installment_amount)} / month` : ''}
              </div>
              <div style={{ color: MUTED, fontSize: 12, marginTop: 4 }}>
                Approved: {loan.approver?.name || loan.approved_by || 'Not approved'}{approvalDate ? ` · ${approvalDate}` : ''}
              </div>
              <div style={{ color: MUTED, fontSize: 12, marginTop: 4 }}>
                Disbursement: {loan.disbursement_status || (loan.status === 'Pending' || loan.status === 'Rejected' ? 'Not disbursed' : 'Not provided by backend')}
                {loan.disbursed_at ? ` · ${new Date(loan.disbursed_at).toLocaleDateString('en-GB')}` : ''}
                {(loan.disbursement_journal_entry_id || loan.journal_entry_id || loan.disbursement_reference)
                  ? ` · Ref ${loan.disbursement_journal_entry_id || loan.journal_entry_id || loan.disbursement_reference}`
                  : ''}
              </div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(100px, auto))', gap: '6px 16px', textAlign: 'right', fontFamily: FONT_MONO, fontSize: 12 }}>
              <span style={{ color: MUTED }}>Loan</span><span style={{ color: MUTED }}>Repaid</span><span style={{ color: MUTED }}>Balance</span>
              <strong>{money(loan.amount)}</strong><strong>{money(paid)}</strong><strong>{money(balance)}</strong>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
              <strong style={{ color: loan.status === 'Voided' || loan.status === 'Rejected' ? ALERT : isActiveLoan(loan) ? GOLD : INK }}>{loan.status}</strong>
              <Button size="sm" variant="ghost" onClick={() => setExpandedLoanId(historyOpen ? null : loan.id)}>{historyOpen ? 'Hide history' : 'Repayment history'}</Button>
              {loan.status === 'Pending' && <Button size="sm" onClick={() => {
                setActionLoan(loan);
                setActionError('');
                setRepaymentType(loan.repayment_type ?? 'auto');
                setInstallmentAmount(loan.installment_amount == null ? '' : String(loan.installment_amount));
                setRejectionReason('');
              }}>Approve</Button>}
              {loan.status === 'Pending' && <Button size="sm" variant="danger" onClick={() => {
                setActionLoan(loan);
                setActionError('');
                setRejectionReason('');
              }}>Reject</Button>}
              {isActiveLoan(loan) && loan.repayment_type === 'manual' && <Button size="sm" onClick={() => {
                setManualRepaymentLoan(loan);
                setManualRepaymentAmount('');
                setActionError('');
              }}>Record repayment</Button>}
              {canVoid && <Button size="sm" variant="danger" onClick={() => {
                setActionLoan(loan);
                setVoidReason('');
                setActionError('');
              }}>Void</Button>}
            </div>
          </div>
          {historyOpen && <div style={{ marginTop: 12, padding: 12, background: 'var(--paper)', borderRadius: 8 }}>
            <strong style={{ fontSize: 12, color: INK }}>Repayment history</strong>
            {history.length === 0 ? <div style={{ color: MUTED, fontSize: 12, marginTop: 6 }}>No repayments recorded.</div> : history.map((repayment) => {
              const payrollRunId = repayment.payroll_run_id || repayment.run_id;
              const payrollPeriod = repayment.payroll_period || payrollRuns.find((run) => run.id === payrollRunId)?.period;
              const isPayrollRepayment = Boolean(payrollRunId) || repayment.source?.toLowerCase() === 'payroll';
              return <div key={repayment.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, paddingTop: 7, fontSize: 12 }}>
                <span>
                  {new Date(repayment.repayment_date || repayment.created_at).toLocaleDateString('en-GB')}
                  {' · '}{isPayrollRepayment ? 'Payroll' : 'Manual'}
                  {payrollPeriod ? ` · ${payrollPeriod}` : payrollRunId ? ` · Run ${payrollRunId}` : ''}
                  {(repayment.journal_reference || repayment.journal_entry_id) ? ` · Journal ${repayment.journal_reference || repayment.journal_entry_id}` : ''}
                </span>
                <strong style={{ fontFamily: FONT_MONO }}>{money(repayment.amount)}</strong>
              </div>;
            })}
          </div>}
        </div>;
      })}
    </Card>;
  }

  return <div style={{ fontFamily: FONT_BODY }}>
    <SectionTitle
      sub="Create and manage employee loans, repayment agreements, approvals, and repayment history."
      action={<Button onClick={() => { setShowCreate((visible) => !visible); setActionError(''); }}>Create Employee Loan</Button>}
    >Loans</SectionTitle>

    {showCreate && <Card style={{ marginBottom: 18, border: '1px solid var(--green)' }}>
      <h3 style={{ marginTop: 0, color: INK, fontFamily: FONT_DISPLAY }}>Create Employee Loan</h3>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 12 }}>
        <div><label style={labelStyle}>Active employee</label><select style={loanInputStyle} value={employeeId} onChange={(event) => setEmployeeId(event.target.value)}>
          <option value="">Select employee</option>
          {employees.map((employee) => <option key={employee.id} value={employee.id}>{employee.name}</option>)}
        </select></div>
        <div><label style={labelStyle}>Loan amount (GHS)</label><input style={loanInputStyle} type="number" min="0.01" step="0.01" value={amount} onChange={(event) => setAmount(event.target.value)} /></div>
        <div style={{ gridColumn: '1 / -1' }}><label style={labelStyle}>Purpose or reason</label><input style={loanInputStyle} value={purpose} onChange={(event) => setPurpose(event.target.value)} /></div>
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 14 }}>
        <Button size="sm" variant={repaymentType === 'auto' ? 'primary' : 'ghost'} onClick={() => setRepaymentType('auto')}>Automatic salary deduction</Button>
        <Button size="sm" variant={repaymentType === 'manual' ? 'primary' : 'ghost'} onClick={() => setRepaymentType('manual')}>Manual repayment</Button>
      </div>
      {repaymentType === 'auto' && <div style={{ maxWidth: 300, marginTop: 12 }}>
        <label style={labelStyle}>Agreed monthly installment (GHS)</label>
        <input style={loanInputStyle} type="number" min="0.01" step="0.01" value={installmentAmount} onChange={(event) => setInstallmentAmount(event.target.value)} />
      </div>}
      {amountValid && installmentValid && employeeId && <div style={{ marginTop: 14, padding: 12, background: 'var(--paper)', borderRadius: 8, color: INK }}>
        <strong>Review repayment arrangement</strong>
        <div style={{ marginTop: 6, fontSize: 13 }}>
          {employees.find((employee) => employee.id === employeeId)?.name} · {money(parsedAmount)} · {repaymentType === 'auto' ? 'Automatic' : 'Manual'}
          {repaymentType === 'auto' && expectedMonths && <> · {money(parsedInstallment)} monthly · {expectedMonths} month{expectedMonths === 1 ? '' : 's'} · final installment {money(finalInstallment)}</>}
        </div>
        {repaymentType === 'auto' && <div style={{ color: MUTED, fontSize: 12, marginTop: 4 }}>Payroll deductions are capped at the outstanding balance and available net salary.</div>}
      </div>}
      {actionError && <div role="alert" style={{ color: ALERT, fontSize: 12, marginTop: 10 }}>{actionError}</div>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
        <Button variant="ghost" onClick={() => setShowCreate(false)}>Cancel</Button>
        <Button disabled={saving || employees.length === 0} onClick={submitCreate}>{saving ? 'Saving...' : 'Create pending loan'}</Button>
      </div>
    </Card>}

    {actionLoan && <Card style={{ marginBottom: 18, border: '1px solid var(--green)' }}>
      <h3 style={{ marginTop: 0, color: INK, fontFamily: FONT_DISPLAY }}>{actionLoan.status === 'Pending' ? 'Process pending loan' : 'Void active loan'}</h3>
      <div style={{ color: MUTED, fontSize: 13, marginBottom: 12 }}>{actionLoan.employee?.name || actionLoan.employee_id} · {money(actionLoan.amount)}</div>
      {actionLoan.status === 'Pending' && <>
        {actionLoan.repayment_type ? <div style={{ fontSize: 13, color: INK }}>
          Agreement: {actionLoan.repayment_type === 'auto' ? 'Automatic salary deduction' : 'Manual repayment'}
          {actionLoan.installment_amount != null ? ` · ${money(actionLoan.installment_amount)} monthly` : ''}
        </div> : <>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button size="sm" variant={repaymentType === 'auto' ? 'primary' : 'ghost'} onClick={() => setRepaymentType('auto')}>Automatic repayment</Button>
            <Button size="sm" variant={repaymentType === 'manual' ? 'primary' : 'ghost'} onClick={() => setRepaymentType('manual')}>Manual repayment</Button>
          </div>
          {repaymentType === 'auto' && <input style={{ ...loanInputStyle, marginTop: 12 }} type="number" min="0.01" step="0.01" placeholder="Installment amount" value={installmentAmount} onChange={(event) => setInstallmentAmount(event.target.value)} />}
        </>}
        <input style={{ ...loanInputStyle, marginTop: 12 }} placeholder="Rejection reason (optional)" value={rejectionReason} onChange={(event) => setRejectionReason(event.target.value)} />
      </>}
      {isActiveLoan(actionLoan) && <input style={{ ...loanInputStyle, marginTop: 12 }} placeholder="Void reason (required)" value={voidReason} onChange={(event) => setVoidReason(event.target.value)} />}
      {actionError && <div role="alert" style={{ color: ALERT, fontSize: 12, marginTop: 10 }}>{actionError}</div>}
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 14 }}>
        <Button variant="ghost" onClick={() => setActionLoan(null)}>Cancel</Button>
        {actionLoan.status === 'Pending' && <Button disabled={saving} onClick={approveLoan}>{saving ? 'Saving...' : 'Confirm approval'}</Button>}
        {actionLoan.status === 'Pending' && <Button variant="danger" disabled={saving} onClick={rejectLoan}>{saving ? 'Saving...' : 'Confirm rejection'}</Button>}
        {isActiveLoan(actionLoan) && <Button variant="danger" disabled={saving} onClick={voidLoan}>{saving ? 'Saving...' : 'Confirm void'}</Button>}
      </div>
    </Card>}

    {manualRepaymentLoan && <Card style={{ marginBottom: 18 }}>
      <h3 style={{ marginTop: 0, color: INK, fontFamily: FONT_DISPLAY }}>Record manual repayment</h3>
      <div style={{ color: MUTED, fontSize: 13, marginBottom: 10 }}>{manualRepaymentLoan.employee?.name || manualRepaymentLoan.employee_id} · outstanding {money(manualRepaymentLoan.balance_remaining)}</div>
      <input style={loanInputStyle} type="number" min="0.01" step="0.01" placeholder="Repayment amount" value={manualRepaymentAmount} onChange={(event) => setManualRepaymentAmount(event.target.value)} />
      {actionError && <div role="alert" style={{ color: ALERT, fontSize: 12, marginTop: 10 }}>{actionError}</div>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
        <Button variant="ghost" onClick={() => setManualRepaymentLoan(null)}>Cancel</Button>
        <Button disabled={saving} onClick={submitManualRepayment}>{saving ? 'Saving...' : 'Record repayment'}</Button>
      </div>
    </Card>}

    {loading ? <div style={{ color: MUTED, padding: 30 }}><Loader2 size={16} /> Loading loans...</div> : error ? <Card><div role="alert" style={{ color: ALERT }}>Unable to load loan data: {error}</div></Card> : <>
      <Card style={{ marginBottom: 18 }}>
        <h3 style={{ marginTop: 0, color: INK, fontFamily: FONT_DISPLAY }}>Loan register</h3>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }}>
          <input style={loanInputStyle} aria-label="Search loans" placeholder="Search employee, reason, or loan ID" value={search} onChange={(event) => { setSearch(event.target.value); setPage(1); }} />
          <select style={loanInputStyle} aria-label="Filter by employee" value={employeeFilter} onChange={(event) => { setEmployeeFilter(event.target.value); setPage(1); }}>
            <option value="">All employees</option>
            {employeeOptions.map((employee) => <option key={employee.id} value={employee.id}>{employee.name}</option>)}
          </select>
          <select style={loanInputStyle} aria-label="Filter by status" value={statusFilter} onChange={(event) => { setStatusFilter(event.target.value); setPage(1); }}>
            <option value="all">All statuses</option>
            <option value="Pending">Pending</option>
            <option value="Active">Active</option>
            <option value="Paid Off">Paid off</option>
            <option value="Rejected">Rejected</option>
            <option value="Voided">Voided</option>
          </select>
        </div>
      </Card>
      {loans.length === 0 && <Card><div style={{ color: MUTED, textAlign: 'center' }}><Banknote size={24} /><p>No loans found.</p></div></Card>}
      {loans.length > 0 && <>
        {renderLoans(`Loan register · ${filteredLoans.length} result${filteredLoans.length === 1 ? '' : 's'}`, pageLoans)}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 18 }}>
          <span style={{ color: MUTED, fontSize: 12 }}>Page {currentPage} of {pageCount}</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button size="sm" variant="ghost" disabled={currentPage <= 1} onClick={() => setPage(currentPage - 1)}>Previous</Button>
            <Button size="sm" variant="ghost" disabled={currentPage >= pageCount} onClick={() => setPage(currentPage + 1)}>Next</Button>
          </div>
        </div>
      </>}
    </>}
  </div>;
}
