import React, { useState, useEffect, useMemo } from "react";
import { Plus, Trash2, Printer, Banknote } from "lucide-react";
import { INK, GREEN, ALERT, MUTED } from "../theme/tokens";
import Card from "../components/ui/Card";
import SectionTitle from "../components/ui/SectionTitle";
import TableScroll from "../components/ui/TableScroll";
import Th from "../components/ui/Th";
import Td from "../components/ui/Td";
import Button from "../components/ui/Button";
import Modal from "../components/ui/Modal";
import { inputStyle } from "../components/ui/styles";
import { fmt } from "../utils/format";
import { mergePendingRows } from "../lib/data";
import { db, getInvoiceSummaries, voidInvoiceRpc, loadLedgerState } from "../supabaseClient";
import { canViewFinancialReports } from "../lib/permissions";
import { confirmAsync } from "../components/ui/Notifications";
import { computeInvoiceTotals, getInvoiceBalance, getInvoicePaidAmount, getInvoiceGrandTotalGHS } from "../utils/invoiceUtils";
import NewInvoiceForm from "./NewInvoiceForm";
import RecordPaymentForm from "./RecordPaymentForm";
import InvoiceDocument from "../documents/InvoiceDocument";
import ReceiptDocument from "../documents/ReceiptDocument";
import type { InvoicingPanelProps, Invoice, InvoiceStatus } from "../types";

export default function InvoicingPanel({ data, permissions, mutate, setPrintContent }: InvoicingPanelProps & { permissions: string[] }) {
  const [showNew, setShowNew] = useState(false);
  const [payingInv, setPayingInv] = useState<Invoice | null>(null);
  const [cloneSource, setCloneSource] = useState<Invoice | null>(null);
  const [showVoided, setShowVoided] = useState(false);
  const [voidingInvoiceId, setVoidingInvoiceId] = useState<string | null>(null);
  const [isCompact, setIsCompact] = useState(() => typeof window !== 'undefined' ? window.innerWidth < 768 : false);

  useEffect(() => {
    const handleResize = () => setIsCompact(window.innerWidth < 768);
    handleResize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  async function handleVoidInvoice(inv: Invoice) {
    if (voidingInvoiceId) return;
    setVoidingInvoiceId(inv.id);
    const confirmed = await confirmAsync(`Void invoice ${inv.invoiceNumber}? This will reverse the ledger posting.`);
    if (!confirmed) {
      setVoidingInvoiceId(null);
      return;
    }

    const invoiceId = inv.id;

    // Update local state optimistically — mark invoice as void
    mutate((d) => ({
      ...d,
      invoices: d.invoices.map((i) => 
        i.id === inv.id ? { ...i, status: "Void" as InvoiceStatus, __pendingRefresh: true } : i
      ),
    }));

    let rpcReversalEntryId: string | null = null;
    try {
      // Call void_invoice RPC — handles reversal JE creation, original entry's reversed flag,
      // invoice status, voided_at/voided_by, and audit trail all in one transaction
      const rpcResult = await voidInvoiceRpc(invoiceId);
      if (typeof rpcResult === "string" && rpcResult.trim()) {
        rpcReversalEntryId = rpcResult.trim();
      }
      mutate((d) => ({
        ...d,
        invoices: d.invoices.map((item) => item.id === invoiceId
          ? { ...item, __pendingRefresh: false }
          : item),
      }));
    } catch (err: any) {
      console.error("Failed to void invoice:", err);
      const errorMsg = err?.message || err?.toString?.() || "Unknown error occurred";
      window.alert(`Failed to void invoice: ${errorMsg}`);
      
      // Rollback optimistic update on error
      mutate((d) => ({
        ...d,
        invoices: d.invoices.map((i) => 
          i.id === inv.id ? inv : i  // Restore original invoice
        ),
      }));
      setVoidingInvoiceId(null);
      return;
    }

    try {
      const refreshed = await loadLedgerState();
      const refreshedInvoice = refreshed?.invoices.find((invoice) => invoice.id === invoiceId);
      const persistedReversalEntryId = refreshedInvoice?.reversalJournalEntryId;
      const reversalEntryId = persistedReversalEntryId || rpcReversalEntryId;
      const reversalEntry = reversalEntryId
        ? refreshed?.journal.find((entry) => entry.id === reversalEntryId)
        : undefined;
      const responseMatchesPersistedId = !rpcReversalEntryId || !persistedReversalEntryId || rpcReversalEntryId === persistedReversalEntryId;

      if (refreshed && refreshedInvoice?.status === "Void" && reversalEntry && responseMatchesPersistedId) {
        mutate((d) => ({
          ...d,
          invoices: mergePendingRows(refreshed.invoices, d.invoices),
          journal: mergePendingRows(refreshed.journal, d.journal),
        }));
      }

      if (refreshedInvoice?.status !== "Void" || !reversalEntry || !responseMatchesPersistedId) {
        window.alert("The invoice void was confirmed, but the refreshed data does not yet include its reversal journal entry. Refresh the page before relying on the displayed ledger.");
      }
    } catch (refreshError) {
      console.error("Failed to refresh invoice void data:", refreshError);
      window.alert("The invoice void was confirmed, but refreshed invoice and journal data could not be loaded. Refresh the page before relying on the displayed ledger.");
    } finally {
      setVoidingInvoiceId(null);
    }
  }

  const visibleInvoices = useMemo(
    () => showVoided ? data.invoices : data.invoices.filter((inv) => inv.status !== "Void"),
    [data.invoices, showVoided]
  );

  const [summaries, setSummaries] = useState<Record<string, any>>({});
  const [summaryLoading, setSummaryLoading] = useState(true);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  useEffect(() => {
    const ids = visibleInvoices.map((i) => i.id);
    let cancelled = false;
    setSummaryLoading(true);
    setSummaryError(null);
    getInvoiceSummaries(ids, permissions).then((rows) => {
      if (cancelled) return;
      const map: Record<string, any> = {};
      rows.forEach((r) => (map[r.id] = r));
      setSummaries(map);
    }).catch((error: unknown) => {
      if (cancelled) return;
      setSummaries({});
      setSummaryError(error instanceof Error ? error.message : "Failed to load invoice summaries.");
    }).finally(() => {
      if (!cancelled) setSummaryLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [visibleInvoices, permissions]);

  function doPrint(target) {
    const inv = data.invoices.find((i) => i.id === target.invId);
    if (!inv) return;
    let title = "Document";
    let content = null;

    if (target.type === "invoice") {
      title = `Invoice_${inv.invoiceNumber}_${(inv.billTo || "Client").replace(/\s+/g, "_")}`;
      content = <InvoiceDocument data={data} inv={inv} />;
    } else {
      const payment = inv.payments.find((p) => p.id === target.paymentId);
      if (!payment) return;
      const receiptNo = `PYT${String(
        data.invoices.findIndex((i) => i.id === inv.id) * 10 +
          inv.payments.findIndex((p) => p.id === payment.id) +
          1
      ).padStart(3, "0")}`;
      title = `Receipt_${receiptNo}_${(inv.billTo || "Client").replace(/\s+/g, "_")}`;
      content = (
        <ReceiptDocument
          data={data}
          inv={inv}
          payment={payment}
          receiptNo={receiptNo}
        />
      );
    }

    document.title = title;
    setPrintContent(content);
  }

  const renderInvoiceActions = (inv: Invoice, balance: number) => (
    <div
      style={{
        display: "flex",
        gap: 6,
        justifyContent: isCompact ? "flex-start" : "flex-end",
        flexWrap: "wrap",
      }}
    >
      <Button
        variant="ghost"
        icon={Printer}
        onClick={() => doPrint({ type: "invoice", invId: inv.id })}
      >
        Print
      </Button>
      {mutate && (
        <>
          <Button
            variant="ghost"
            icon={Plus}
            onClick={() => {
              setCloneSource(inv);
              setShowNew(true);
            }}
          >
            Clone
          </Button>
          {inv.status !== "Void" && (
            <Button
              variant="ghost"
              icon={Trash2}
              onClick={() => handleVoidInvoice(inv)}
              disabled={voidingInvoiceId === inv.id}
            >
              {voidingInvoiceId === inv.id ? "Voiding..." : "Void"}
            </Button>
          )}
          {balance > 0.01 && inv.status !== "Void" && (
            <Button
              variant="ghost"
              icon={Banknote}
              onClick={() => setPayingInv(inv)}
            >
              Payment
            </Button>
          )}
        </>
      )}
      {inv.payments.length > 0 && (
        <select
          style={{
            ...inputStyle,
            width: "auto",
            fontSize: 12,
            padding: "4px 8px",
          }}
          value=""
          onChange={(e) => {
            if (e.target.value)
              doPrint({
                type: "receipt",
                invId: inv.id,
                paymentId: e.target.value,
              });
          }}
        >
          <option value="">Reprint Receipt…</option>
          {inv.payments.map((p, i) => (
            <option key={p.id} value={p.id}>
              Receipt {i + 1} — GHS {fmt(p.amountGHS)}
            </option>
          ))}
        </select>
      )}
    </div>
  );

  if (!canViewFinancialReports(permissions)) {
    return <Card><p role="alert" style={{ color: ALERT, margin: 0 }}>Access denied. You do not have permission to view financial reports.</p></Card>;
  }
  if (summaryLoading) {
    return <Card><p role="status" style={{ margin: 0 }}>Loading invoice summaries…</p></Card>;
  }
  if (summaryError) {
    return <Card><p role="alert" style={{ color: ALERT, margin: 0 }}>{summaryError}</p></Card>;
  }

  return (
    <div>
      <SectionTitle
        sub="Create client invoices with your letterhead, VAT/NHIL/GETFund auto-calculated, and post straight to the ledger."
        action={
          mutate ? (
            <Button onClick={() => setShowNew(true)} icon={Plus}>
              New invoice
            </Button>
          ) : undefined
        }
      >
        Invoicing
      </SectionTitle>
      <Card>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap", marginBottom: 12 }}>
          <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: INK, cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={showVoided}
              onChange={(e) => setShowVoided(e.target.checked)}
              style={{ width: 16, height: 16, cursor: "pointer" }}
            />
            Show voided invoices
          </label>
        </div>
        <TableScroll>
          <table
            className="table-card"
            style={{ width: "100%", borderCollapse: "collapse" }}
          >
            <thead>
              <tr>
                <Th>Invoice #</Th>
                <Th>Bill To</Th>
                <Th>Project</Th>
                <Th right>Grand Total</Th>
                <Th right>Paid</Th>
                <Th right>Balance</Th>
                <Th>Status</Th>
                <Th right>&nbsp;</Th>
              </tr>
            </thead>
            <tbody>
              {visibleInvoices.map((inv) => {
                const chargeNhil = inv.totals?.chargeNhil ?? false;
                const chargeVat = inv.totals?.chargeVat ?? false;
                const summary = summaries[inv.id];
                const rt = computeInvoiceTotals(
                  inv.items,
                  inv.discountPct ?? 0,
                  data.nhilGetfundRate ?? 0.025,
                  data.vatRate ?? 0.15,
                  chargeNhil,
                  chargeVat
                );
                const grandTotalGHS = summary?.total_ghs ?? getInvoiceGrandTotalGHS(inv, data) ?? rt.grandTotal;
                const paid = summary?.paid ?? getInvoicePaidAmount(inv);
                const balance = summary?.balance_ghs ?? summary?.balance ?? Math.max((summary?.total_ghs ?? grandTotalGHS) - paid, 0);
                const displayTotal = Number(summary?.grand_total ?? inv.totals?.total ?? inv.totals?.grandTotal ?? grandTotalGHS ?? 0);
                const displayCurrency = summary?.currency ?? inv.currency ?? "GHS";
                if (isCompact) {
                  return (
                    <React.Fragment key={inv.id}>
                      <tr className="row-hover">
                        <Td mono label="Invoice #">
                          {inv.invoiceNumber}
                        </Td>
                        <Td label="Bill To">{inv.billTo}</Td>
                        <Td label="Project">{inv.projectLabel}</Td>
                        <Td right mono label="Grand Total">
                          {displayCurrency} {fmt(displayTotal)}
                        </Td>
                        <Td right mono label="Paid">
                          GHS {fmt(paid)}
                        </Td>
                        <Td
                          right
                          mono
                          bold
                          label="Balance"
                          style={{ color: balance > 0.01 ? ALERT : GREEN }}
                        >
                          GHS {fmt(balance)}
                        </Td>
                        <Td label="Status">{inv.status}</Td>
                        <Td right label="Actions">&nbsp;</Td>
                      </tr>
                      <tr>
                        <td colSpan={8} style={{ padding: "0 12px 14px" }}>
                          {renderInvoiceActions(inv, balance)}
                        </td>
                      </tr>
                    </React.Fragment>
                  );
                }

                return (
                  <tr key={inv.id} className="row-hover">
                    <Td mono label="Invoice #">
                      {inv.invoiceNumber}
                    </Td>
                    <Td label="Bill To">{inv.billTo}</Td>
                    <Td label="Project">{inv.projectLabel}</Td>
                    <Td right mono label="Grand Total">
                      {displayCurrency} {fmt(displayTotal)}
                    </Td>
                    <Td right mono label="Paid">
                      GHS {fmt(paid)}
                    </Td>
                    <Td
                      right
                      mono
                      bold
                      label="Balance"
                      style={{ color: balance > 0.01 ? ALERT : GREEN }}
                    >
                      GHS {fmt(balance)}
                    </Td>
                    <Td label="Status">{inv.status}</Td>
                    <Td right label="Actions">
                      {renderInvoiceActions(inv, balance)}
                    </Td>
                  </tr>
                );
              })}
              {data.invoices.length === 0 && (
                <tr>
                  <td colSpan={8} style={{ color: MUTED, padding: 10 }}>
                    No invoices yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </TableScroll>
      </Card>

      {showNew && (
        <Modal
          title="New invoice"
          sub="VAT, NHIL & GETFund calculate automatically from your line items."
          onClose={() => setShowNew(false)}
          wide
        >
          <NewInvoiceForm
            data={data}
            mutate={mutate}
            onDone={() => {
              setShowNew(false);
              setCloneSource(null);
            }}
            cloneSource={cloneSource}
          />
        </Modal>
      )}
      {payingInv && (
        <Modal
          title={`Record payment — ${payingInv.invoiceNumber}`}
          onClose={() => setPayingInv(null)}
        >
          <RecordPaymentForm
            data={data}
            mutate={mutate}
            inv={payingInv}
            setPrintContent={setPrintContent}
            onDone={() => setPayingInv(null)}
          />
        </Modal>
      )}
    </div>
  );
}

