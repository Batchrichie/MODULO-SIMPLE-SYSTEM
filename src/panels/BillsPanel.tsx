import React, { useState, useRef } from "react";
import { Plus, Banknote, Check, AlertTriangle } from "lucide-react";
import { INK, GREEN, ALERT, MUTED, FONT_BODY } from "../theme/tokens";
import Card from "../components/ui/Card";
import SectionTitle from "../components/ui/SectionTitle";
import TableScroll from "../components/ui/TableScroll";
import Th from "../components/ui/Th";
import Td from "../components/ui/Td";
import Button from "../components/ui/Button";
import Modal from "../components/ui/Modal";
import { inputStyle, labelStyle } from "../components/ui/styles";
import ProjectSelect from "../components/ui/ProjectSelect";
import AccountSelect from "../components/ui/AccountSelect";
import { fmt, projectName } from "../utils/format";
import { mergePendingRows } from "../lib/data";
import { findDefaultPaymentAccount, postBill, postBillPayment, findPeriodByDate, loadLedgerState } from "../supabaseClient";
import type { PanelProps, Bill, BillPayment } from "../types";

export default function BillsPanel({ data, mutate }: PanelProps) {
  const [showNew, setShowNew] = useState(false);
  const [payingBill, setPayingBill] = useState<Bill | null>(null);
  const [vendor, setVendor] = useState("");
  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [dueDate, setDueDate] = useState("");
  const [project, setProject] = useState("GEN");
  const [expenseAccount, setExpenseAccount] = useState("");
  const [apAccount, setApAccount] = useState("");
  const [paymentAccount, setPaymentAccount] = useState("");
  const [postingBill, setPostingBill] = useState(false);
  const [postingPayment, setPostingPayment] = useState(false);
  const billSubmissionLock = useRef(false);
  const paymentSubmissionLock = useRef(false);

  const expenseAccounts = data.accounts.filter((a) => a.type === "Expense");
  const apAccounts = data.accounts.filter((a) => a.role === "ap");
  const paymentAccounts = data.accounts.filter((a) => a.isPaymentAccount);

  const closedBillDatePeriod = findPeriodByDate(data.accountingPeriods, date);
  const showBillDateClosedWarn = closedBillDatePeriod?.status === "closed";
  const closedBillDueDatePeriod = dueDate ? findPeriodByDate(data.accountingPeriods, dueDate) : null;
  const showBillDueDateClosedWarn = closedBillDueDatePeriod?.status === "closed";

  async function createBill() {
    if (billSubmissionLock.current) return;
    const amt = parseFloat(amount);
    if (!amt || amt <= 0) return window.alert("Please enter a valid amount.");
    if (!vendor.trim()) return window.alert("Please enter a vendor name.");
    if (!expenseAccount) return window.alert("Please select an expense account.");
    if (!apAccount) return window.alert("Please select an Accounts Payable account.");

    billSubmissionLock.current = true;
    setPostingBill(true);
    const pendingBillId = `PENDING-BILL-${Date.now()}`;
    const bill: Bill & { __pendingRefresh?: boolean } = {
      id: pendingBillId,
      billNumber: "Pending assignment",
      date,
      dueDate: dueDate || date,
      vendor: vendor.trim(),
      description: description.trim() || null,
      project: project === "GEN" ? null : project,
      amount: amt,
      status: "Unpaid",
      payments: [],
      __pendingRefresh: true,
    };

    mutate((d) => ({ ...d, bills: [bill, ...d.bills] }));
    let refreshedPostedBill = false;
    try {
      const posted = await postBill({
        bill_number: "",
        date: bill.date,
        due_date: bill.dueDate ?? null,
        vendor: bill.vendor,
        description: bill.description ?? null,
        project: bill.project ?? null,
        amount: bill.amount,
        expense_account_code: expenseAccount,
        ap_account_code: apAccount,
      });

      if (!posted.bill_id || !posted.bill_number || !posted.journal_entry_id) {
        throw new Error("The bill posting did not return its confirmed bill and journal identities.");
      }

      mutate((d) => ({
        ...d,
        bills: d.bills.map((item) => item.id === pendingBillId
          ? { ...item, id: posted.bill_id, billNumber: posted.bill_number, status: (posted.status as Bill["status"]) || item.status, __pendingRefresh: false }
          : item),
      }));
      try {
        const refreshed = await loadLedgerState();
        const hasBill = refreshed?.bills.some((item) => item.id === posted.bill_id);
        const hasJournal = refreshed?.journal.some((entry) => entry.id === posted.journal_entry_id);
        if (refreshed && hasBill && hasJournal) {
          mutate((d) => ({
            ...d,
            bills: mergePendingRows(refreshed.bills, d.bills),
            journal: mergePendingRows(refreshed.journal, d.journal),
          }));
          refreshedPostedBill = true;
        }
      } catch (refreshError) {
        console.error("Failed to refresh bill and journal after posting:", refreshError);
      }
      if (refreshedPostedBill) {
        window.alert(`Bill ${posted.bill_number} posted successfully.`);
      } else {
        window.alert(`Bill ${posted.bill_number} posted successfully, but refreshed bill or journal data is not available yet. The confirmed bill remains shown; refresh before relying on other financial views.`);
      }
    } catch (err: any) {
      mutate((d) => ({ ...d, bills: d.bills.filter((item) => item.id !== pendingBillId) }));
      const errorMsg = err?.message || err?.toString?.() || "Unknown error occurred";
      window.alert(`Failed to save bill: ${errorMsg}`);
      return;
    } finally {
      billSubmissionLock.current = false;
      setPostingBill(false);
    }

    setVendor(""); setDescription(""); setAmount(""); setDueDate(""); setExpenseAccount(""); setApAccount(""); setShowNew(false);
  }

  async function recordPayment(bill: Bill) {
    if (paymentSubmissionLock.current) return;
    if (!payingBill) return;
    const amt = parseFloat(amount);
    if (!amt || amt <= 0) return window.alert("Please enter a valid payment amount.");
    if (!paymentAccount) return window.alert("Please select a payment account.");

    const resolvedCashAccount = data.accounts.find((a) => a.code === paymentAccount && a.isPaymentAccount);
    if (!resolvedCashAccount) return window.alert("The selected payment account is invalid.");

    const tempPaymentId = `BPT-${Date.now()}`;
    const payment: BillPayment = { id: tempPaymentId, date, amount: amt, method: "Bank", reference: "" };
    paymentSubmissionLock.current = true;
    setPostingPayment(true);
    try {
      const posted = await postBillPayment({
        bill_id: bill.id,
        date,
        amount: amt,
        method: payment.method,
        reference: payment.reference ?? null,
        payment_account_code: resolvedCashAccount.code,
      });
      // Older deployed RPC versions return payment_id; newer versions also
      // return bill_payment_id. Accept either key during the rollout.
      const confirmedPaymentId = posted.bill_payment_id || posted.payment_id;
      if (!confirmedPaymentId || !posted.journal_entry_id || !posted.bill_status || !Number.isFinite(Number(posted.bill_outstanding))) {
        throw new Error("The payment response is missing its confirmed payment or journal identity. Check the bill register before retrying.");
      }
      const confirmedPayment = { ...payment, id: confirmedPaymentId };
      const finalizedBill: Bill & { __pendingRefresh?: boolean } = {
        ...bill,
        payments: [...bill.payments, confirmedPayment],
        status: posted.bill_status as Bill["status"],
        paidAmount: bill.amount - Number(posted.bill_outstanding),
        outstandingAmount: Number(posted.bill_outstanding),
        __pendingRefresh: false,
      };
      let refreshedBill: Bill | undefined;
      let refreshedPayment = false;
      try {
        const refreshed = await loadLedgerState();
        refreshedBill = refreshed?.bills.find((item) =>
          item.id === bill.id && item.payments.some((itemPayment) => itemPayment.id === confirmedPaymentId)
        );
        const hasJournal = refreshed?.journal.some((entry) => entry.id === posted.journal_entry_id);
        if (refreshed && refreshedBill && hasJournal) {
          mutate((d) => ({
            ...d,
            bills: mergePendingRows(refreshed!.bills, d.bills),
            journal: mergePendingRows(refreshed!.journal, d.journal),
          }));
          refreshedPayment = true;
        }
      } catch (refreshError) {
        console.error("Failed to refresh bill payment data:", refreshError);
      }
      if (!refreshedPayment) {
        mutate((d) => ({
          ...d,
          bills: d.bills.map((currentBill) => currentBill.id === bill.id ? finalizedBill : currentBill),
        }));
        window.alert("Payment was accepted by the backend, but its refreshed record was not available yet. The confirmed payment is shown; refresh the page before recording another payment.");
      }
    } catch (err: any) {
      const errorMsg = err?.message || err?.toString?.() || "Unknown error occurred";
      window.alert(`Failed to record payment: ${errorMsg}`);
      return;
    } finally {
      paymentSubmissionLock.current = false;
      setPostingPayment(false);
    }
    setPayingBill(null); setAmount("");
  }

  return (
    <div>
      <SectionTitle
        sub="Record vendor bills and track what you owe. Payments post automatically to the ledger."
        action={mutate ? <Button onClick={() => setShowNew(true)} icon={Plus}>New bill</Button> : undefined}
      >
        Bills & Payables
      </SectionTitle>

      <Card>
        <TableScroll>
          <table className="table-card" style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>
              <Th>Project</Th>
              <Th>Vendor</Th>
              <Th>Due Date</Th>
              <Th right>Amount</Th>
              <Th right>Paid</Th>
              <Th right>Balance</Th>
              <Th>Status</Th>
              <Th right>&nbsp;</Th>
            </tr></thead>
            <tbody>
              {data.bills.map((bill) => {
                const paid = bill.paidAmount ?? 0;
                const balance = bill.outstandingAmount ?? bill.amount;
                return <tr key={bill.id} className="row-hover">
                  <Td label="Project">{projectName(data.projects, bill.project)}</Td>
                  <Td label="Vendor">{bill.vendor}</Td>
                  <Td label="Due Date">{bill.dueDate || "—"}</Td>
                  <Td right mono label="Amount">GHS {fmt(bill.amount)}</Td>
                  <Td right mono label="Paid">GHS {fmt(paid)}</Td>
                  <Td right mono bold label="Balance" style={{ color: balance > 0.01 ? ALERT : GREEN }}>GHS {fmt(balance)}</Td>
                  <Td label="Status">{bill.status}</Td>
                  <Td right label="Action">{mutate && balance > 0.01 && <Button variant="ghost" icon={Banknote} onClick={() => { setPayingBill(bill); setDate(new Date().toISOString().slice(0, 10)); setPaymentAccount(findDefaultPaymentAccount(data.accounts)?.code || ""); }}>Pay</Button>}</Td>
                </tr>;
              })}
              {data.bills.length === 0 && <tr><td colSpan={8} style={{ color: MUTED, padding: 10 }}>No bills recorded yet.</td></tr>}
            </tbody>
          </table>
        </TableScroll>
      </Card>

      {showNew && <Modal title="New Vendor Bill" sub="Record what you owe a vendor." onClose={() => setShowNew(false)}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
          <div style={{ flex: "1 1 150px" }}><label style={labelStyle}>Vendor</label><input style={inputStyle} value={vendor} onChange={(e) => setVendor(e.target.value)} placeholder="e.g. Shell Ghana" /></div>
          <div style={{ flex: "2 1 200px" }}><label style={labelStyle}>Description</label><input style={inputStyle} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="e.g. Diesel for generators" /></div>
          <div style={{ flex: "1 1 120px" }}><label style={labelStyle}>Amount (GHS)</label><input style={inputStyle} value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))} placeholder="0.00" /></div>
          <div style={{ flex: "1 1 120px" }}>
            <label style={labelStyle}>Date</label>
            <input type="date" style={inputStyle} value={date} onChange={(e) => setDate(e.target.value)} />
            {showBillDateClosedWarn && (
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 6, padding: "8px 12px", borderRadius: 8, background: "var(--alert-bg)", border: `1px dashed ${ALERT}`, color: ALERT, fontSize: 12, fontFamily: FONT_BODY }}>
                <AlertTriangle size={14} />
                <span><b>{closedBillDatePeriod!.name}</b> is closed. Transactions cannot be posted to this period.</span>
              </div>
            )}
          </div>
          <div style={{ flex: "1 1 120px" }}>
            <label style={labelStyle}>Due Date</label>
            <input type="date" style={inputStyle} value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
            {showBillDueDateClosedWarn && (
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 6, padding: "8px 12px", borderRadius: 8, background: "var(--alert-bg)", border: `1px dashed ${ALERT}`, color: ALERT, fontSize: 12, fontFamily: FONT_BODY }}>
                <AlertTriangle size={14} />
                <span><b>{closedBillDueDatePeriod!.name}</b> is closed. Transactions cannot be posted to this period.</span>
              </div>
            )}
          </div>
          <div style={{ flex: "1 1 150px" }}><label style={labelStyle}>Expense Account *</label><AccountSelect value={expenseAccount} onChange={setExpenseAccount} accounts={expenseAccounts} placeholder="Search expense account…" /></div>
          <div style={{ flex: "1 1 150px" }}><label style={labelStyle}>AP Account *</label><AccountSelect value={apAccount} onChange={setApAccount} accounts={apAccounts} placeholder="Search AP account…" /></div>
          <div style={{ flex: "1 1 150px" }}><label style={labelStyle}>Project</label><ProjectSelect value={project} onChange={setProject} projects={data.projects} /></div>
          <Button onClick={createBill} icon={Plus} fullWidth disabled={postingBill}>{postingBill ? "Posting bill..." : "Post bill"}</Button>
        </div>
      </Modal>}

      {payingBill && <Modal title={`Pay bill — ${payingBill.billNumber}`} onClose={() => setPayingBill(null)}>
        <div style={{ display: "grid", gap: 12 }}>
          <div style={{ fontFamily: FONT_BODY, fontSize: 13, color: MUTED }}>Outstanding: <b style={{ color: INK }}>GHS {fmt(payingBill.outstandingAmount ?? payingBill.amount)}</b></div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
            <div style={{ flex: "1 1 150px" }}>
              <label style={labelStyle}>Payment Date</label>
              <input type="date" style={inputStyle} value={date} onChange={(e) => setDate(e.target.value)} />
              {showBillDateClosedWarn && (
                <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 6, padding: "8px 12px", borderRadius: 8, background: "var(--alert-bg)", border: `1px dashed ${ALERT}`, color: ALERT, fontSize: 12, fontFamily: FONT_BODY }}>
                  <AlertTriangle size={14} />
                  <span><b>{closedBillDatePeriod!.name}</b> is closed. Transactions cannot be posted to this period.</span>
                </div>
              )}
            </div>
            <div style={{ flex: "1 1 150px" }}><label style={labelStyle}>Amount (GHS)</label><input style={inputStyle} value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))} placeholder="0.00" /></div>
            <div style={{ flex: "1 1 200px" }}><label style={labelStyle}>Paid from *</label><AccountSelect value={paymentAccount} onChange={setPaymentAccount} accounts={paymentAccounts} placeholder="Search payment account…" /></div>
          </div>
          <Button onClick={() => recordPayment(payingBill)} icon={Check} fullWidth disabled={postingPayment}>{postingPayment ? "Recording payment..." : "Record payment"}</Button>
        </div>
      </Modal>}
    </div>
  );
}

/* App-level overrides — layout is handled inline in App.tsx */
