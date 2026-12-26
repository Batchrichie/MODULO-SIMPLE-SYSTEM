import React, { useState, useEffect, useMemo, useCallback } from "react";
import { Sparkles } from "lucide-react";
import { INK, GREEN, ALERT, MUTED, FONT_MONO } from "../theme/tokens";
import Card from "../components/ui/Card";
import SectionTitle from "../components/ui/SectionTitle";
import TableScroll from "../components/ui/TableScroll";
import Th from "../components/ui/Th";
import Td from "../components/ui/Td";
import Button from "../components/ui/Button";
import { inputStyle, labelStyle } from "../components/ui/styles";
import { fmt } from "../utils/format";
import type { AppData } from "../types";

import {
  yearPeriod,
  pctLabel,
  swingLabel,
  balanceSheetAsOfLabel,
  canViewAiPayrollSummary,
  loadAiFinancialSummary,
  loadAiProjectPerformance,
  loadAiPayrollSummary,
  loadAiAnomalies,
  requestAiNarrative,
  AI_ACCESS_DENIED,
} from "../supabase/aiInsights";
import type {
  AiPeriod,
  AiFinancialSummary,
  AiProjectPerformanceRow,
  AiPayrollSummary,
  AiAnomalies,
} from "../supabase/aiInsights";

type Props = { data: AppData; permissions: string[] };

const kpiGrid: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
  gap: 16,
};

const kpiLabel: React.CSSProperties = { color: MUTED, fontSize: 11, marginBottom: 4 };

const kpiValue: React.CSSProperties = {
  fontFamily: FONT_MONO,
  fontSize: 17,
  fontWeight: 700,
  color: INK,
};

const noteStyle: React.CSSProperties = { color: MUTED, fontSize: 12, marginTop: 10 };

function money(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  return n < 0 ? `(${fmt(Math.abs(n))})` : fmt(n);
}

export default function AIInsightsPanel({ data, permissions }: Props) {
  const [period, setPeriod] = useState<AiPeriod>(() => yearPeriod(new Date().getFullYear()));
  const [draftStart, setDraftStart] = useState(period.start);
  const [draftEnd, setDraftEnd] = useState(period.end);

  const [summary, setSummary] = useState<AiFinancialSummary | null>(null);
  const [projects, setProjects] = useState<AiProjectPerformanceRow[]>([]);
  const [payroll, setPayroll] = useState<AiPayrollSummary | null>(null);
  const [anomalies, setAnomalies] = useState<AiAnomalies | null>(null);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [narrative, setNarrative] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [narrativeError, setNarrativeError] = useState<string | null>(null);

  const payrollAllowed = useMemo(() => canViewAiPayrollSummary(permissions), [permissions]);
  const payrollYear = Number(period.start.slice(0, 4));

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      // Engine first: all figures come from the read-only ai_* RPCs, which
      // reuse the existing reporting functions. The AI narrative below is a
      // separate, optional layer — the panel must be useful without it.
      const [summaryRes, projectsRes, anomaliesRes, payrollRes] = await Promise.all([
        loadAiFinancialSummary(period, permissions),
        loadAiProjectPerformance(period, permissions),
        loadAiAnomalies(period, permissions),
        payrollAllowed
          ? loadAiPayrollSummary(payrollYear, permissions)
          : Promise.resolve(null),
      ]);
      setSummary(summaryRes);
      setProjects(projectsRes ?? []);
      setAnomalies(anomaliesRes);
      setPayroll(payrollRes);
      // A new period invalidates the previous narrative.
      setNarrative(null);
      setNarrativeError(null);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to load AI insights.";
      setLoadError(message.includes("42501") ? AI_ACCESS_DENIED : message);
    } finally {
      setLoading(false);
    }
  }, [period, permissions, payrollAllowed, payrollYear]);

  useEffect(() => {
    void load();
  }, [load]);

  const applyPeriod = () => {
    if (draftStart && draftEnd && draftStart <= draftEnd) {
      setPeriod({ start: draftStart, end: draftEnd });
    }
  };

  const generateNarrative = async () => {
    setGenerating(true);
    setNarrativeError(null);
    try {
      const text = await requestAiNarrative(
        "financial",
        { p_start_date: period.start, p_end_date: period.end },
        permissions
      );
      setNarrative(text);
    } catch (err) {
      const message = err instanceof Error ? err.message : "AI summary failed.";
      setNarrativeError(
        message.includes("Failed to fetch") || message.includes("not deployed")
          ? "AI narration is not available yet (the ai-summary function is not deployed). The figures above come straight from the reporting RPCs."
          : message
      );
    } finally {
      setGenerating(false);
    }
  };

  const anomalyCount =
    anomalies
      ? anomalies.duplicate_entry_count +
        anomalies.reversed_entries +
        anomalies.round_amount_entries +
        (payroll?.anomalies.loan_deduction_exceeds_gross_lines ?? 0) +
        (payroll?.anomalies.negative_net_lines ?? 0)
      : null;

  if (loading) {
    return (
      <div>
        <SectionTitle sub="Read-only financial analysis. Figures come from the reporting RPCs — the AI layer only narrates them.">
          AI Insights
        </SectionTitle>
        <Card><p style={{ color: MUTED, margin: 0 }}>Analyzing the books…</p></Card>
      </div>
    );
  }

  if (loadError || !summary) {
    return (
      <div>
        <SectionTitle sub="Read-only financial analysis.">AI Insights</SectionTitle>
        <Card>
          <p role="alert" style={{ color: ALERT, margin: 0 }}>{loadError}</p>
          <div style={{ marginTop: 12 }}>
            <Button onClick={() => void load()} icon={Sparkles} variant="ghost" size="sm">
              Try again
            </Button>
          </div>
        </Card>
      </div>
    );
  }

  return (
    <div>
      <SectionTitle
        sub={`Period engine results across ${data.projects?.length ?? 0} registered projects. Read-only: no journals, balances or approvals are touched.`}
        action={
          <Button onClick={() => void load()} icon={Sparkles} variant="ghost" size="sm">
            Refresh
          </Button>
        }
      >
        AI Insights
      </SectionTitle>

      <Card>
        <div style={{ display: "flex", gap: 14, flexWrap: "wrap", alignItems: "flex-end" }}>
          <div>
            <div style={labelStyle}>From</div>
            <input
              type="date"
              value={draftStart}
              max={draftEnd}
              onChange={(e) => setDraftStart(e.target.value)}
              style={inputStyle}
            />
          </div>
          <div>
            <div style={labelStyle}>To</div>
            <input
              type="date"
              value={draftEnd}
              min={draftStart}
              onChange={(e) => setDraftEnd(e.target.value)}
              style={inputStyle}
            />
          </div>
          <Button onClick={applyPeriod} size="sm">Apply period</Button>
          <span style={{ ...noteStyle, marginTop: 0 }}>
            {period.start} → {period.end}
          </span>
        </div>
      </Card>

      <Card>
        <SectionTitle sub={`Period figures for ${period.start} → ${period.end} — computed in Postgres from the same reporting functions the Financials panel uses.`}>
          Period results (P&L and journal volume)
        </SectionTitle>
        <div style={kpiGrid}>
          <div><div style={kpiLabel}>Income</div><div style={{ ...kpiValue, color: GREEN }}>{money(summary.pnl.income_total)}</div></div>
          <div><div style={kpiLabel}>Expenses</div><div style={kpiValue}>{money(summary.pnl.expense_total)}</div></div>
          <div>
            <div style={kpiLabel}>Net profit</div>
            <div style={{ ...kpiValue, color: summary.pnl.net_profit >= 0 ? GREEN : ALERT }}>
              {money(summary.pnl.net_profit)}
            </div>
          </div>
          <div><div style={kpiLabel}>Journal entries</div><div style={kpiValue}>{fmt(summary.journal.entry_count)}</div></div>
          <div><div style={kpiLabel}>Debits = credits</div><div style={kpiValue}>{money(summary.journal.total_debit)}</div></div>
        </div>
        <p style={noteStyle}>Generated {summary.generated_at} (UTC). Every figure in this card is scoped to the selected period.</p>
      </Card>

      <Card>
        <SectionTitle sub={balanceSheetAsOfLabel(summary.balance_sheet)}>
          Current balances (balance sheet)
        </SectionTitle>
        <div style={kpiGrid}>
          <div><div style={kpiLabel}>Total assets</div><div style={kpiValue}>{money(summary.balance_sheet.total_assets)}</div></div>
          <div><div style={kpiLabel}>Liabilities</div><div style={kpiValue}>{money(summary.balance_sheet.total_liabilities)}</div></div>
          <div><div style={kpiLabel}>Equity (accounts)</div><div style={kpiValue}>{money(summary.balance_sheet.total_equity_accounts)}</div></div>
          <div>
            <div style={kpiLabel}>Equity incl. period profit</div>
            <div style={{ ...kpiValue, color: summary.balance_sheet.total_equity_incl_period_profit >= 0 ? GREEN : ALERT }}>
              {money(summary.balance_sheet.total_equity_incl_period_profit)}
            </div>
          </div>
        </div>
        <p style={noteStyle}>
          {summary.balance_sheet.basis_note} {summary.balance_sheet.account_count} accounts on the balance sheet.
        </p>
      </Card>

      <Card>
        <SectionTitle sub="Largest accounts by absolute balance in the period.">
          Top income and expense lines
        </SectionTitle>
        <TableScroll>
          <table>
            <thead>
              <tr>
                <Th>Account</Th><Th>Name</Th><Th right>Income</Th><Th right>Expense</Th>
              </tr>
            </thead>
            <tbody>
              {mergeLines(summary.pnl.income_lines, summary.pnl.expense_lines).map((row) => (
                <tr key={`${row.code}-${row.name}`}>
                  <Td mono>{row.code}</Td>
                  <Td>{row.name}</Td>
                  <Td right mono>{row.income === null ? "" : money(row.income)}</Td>
                  <Td right mono>{row.expense === null ? "" : money(row.expense)}</Td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      </Card>

      <Card>
        <SectionTitle sub="Narration only — the model is instructed to use the figures above and never to compute its own.">
          AI narrative
        </SectionTitle>
        {narrative ? (
          <p style={{ margin: 0, whiteSpace: "pre-wrap", color: INK, fontSize: 14 }}>{narrative}</p>
        ) : (
          <p style={{ color: MUTED, margin: 0 }}>
            Generate a plain-language management summary of this period.
          </p>
        )}
        {narrativeError && (
          <p role="alert" style={{ color: ALERT, marginTop: 10 }}>{narrativeError}</p>
        )}
        <div style={{ marginTop: 12 }}>
          <Button onClick={() => void generateNarrative()} disabled={generating} icon={Sparkles}>
            {generating ? "Generating…" : "Generate AI summary"}
          </Button>
        </div>
      </Card>

      <Card>
        <SectionTitle sub="Per-project results from the existing per-project P&L and Percentage-of-Completion RPCs.">
          Project performance
        </SectionTitle>
        <TableScroll>
          <table>
            <thead>
              <tr>
                <Th>Project</Th><Th>Status</Th><Th right>Revenue</Th><Th right>Expenses</Th>
                <Th right>Margin</Th><Th right>PoC</Th><Th right>Projected margin</Th>
              </tr>
            </thead>
            <tbody>
              {projects.map((p) => (
                <tr key={p.project_id}>
                  <Td bold>{p.project_name}</Td>
                  <Td>{p.status ?? "—"}</Td>
                  <Td right mono>{money(p.revenue)}</Td>
                  <Td right mono>{money(p.expenses)}</Td>
                  <Td right mono>{money(p.margin)}</Td>
                  <Td right mono>{p.poc_computable ? pctLabel(p.poc_percent) : "—"}</Td>
                  <Td right mono>{p.poc_computable ? money(p.projected_margin) : "—"}</Td>
                </tr>
              ))}
              {projects.length === 0 && (
                <tr><Td>No projects registered.</Td></tr>
              )}
            </tbody>
          </table>
        </TableScroll>
      </Card>

      {payroll && (
        <Card>
          <SectionTitle sub="Year-level aggregates only — no employee names, ids or per-employee rows leave the database.">
            Payroll summary (aggregated)
          </SectionTitle>
          <div style={kpiGrid}>
            <div><div style={kpiLabel}>Employees paid</div><div style={kpiValue}>{fmt(payroll.headcount)}</div></div>
            <div><div style={kpiLabel}>Pay runs</div><div style={kpiValue}>{fmt(payroll.runs)}</div></div>
            <div><div style={kpiLabel}>Gross total</div><div style={kpiValue}>{money(payroll.gross_total)}</div></div>
            <div><div style={kpiLabel}>PAYE</div><div style={kpiValue}>{money(payroll.paye_total)}</div></div>
            <div><div style={kpiLabel}>SSNIT (employee)</div><div style={kpiValue}>{money(payroll.ssnit_employee_total)}</div></div>
            <div><div style={kpiLabel}>SSNIT (employer)</div><div style={kpiValue}>{money(payroll.ssnit_employer_total)}</div></div>
            <div><div style={kpiLabel}>Loan deductions</div><div style={kpiValue}>{money(payroll.loan_deduction_total)}</div></div>
            <div><div style={kpiLabel}>Net paid</div><div style={kpiValue}>{money(payroll.net_total)}</div></div>
          </div>
          <p style={noteStyle}>
            {fmt(payroll.anomalies.loan_deduction_exceeds_gross_lines)} line(s) where a loan deduction exceeds gross ·
            {" "}{fmt(payroll.anomalies.negative_net_lines)} line(s) with negative net. Counts only — no salary ranges leave the database.
          </p>
        </Card>
      )}

      {anomalies && (
        <Card>
          <SectionTitle sub="Signals for human review — none of these is a finding on its own.">
            Anomaly signals
          </SectionTitle>
          <div style={kpiGrid}>
            <div><div style={kpiLabel}>Duplicate pairs</div><div style={kpiValue}>{fmt(anomalies.duplicate_entry_count)}</div></div>
            <div><div style={kpiLabel}>Reversed entries</div><div style={kpiValue}>{fmt(anomalies.reversed_entries)}</div></div>
            <div><div style={kpiLabel}>Round-amount entries</div><div style={kpiValue}>{fmt(anomalies.round_amount_entries)}</div></div>
            <div><div style={kpiLabel}>Total signals</div><div style={kpiValue}>{fmt(anomalyCount)}</div></div>
          </div>
          <p style={noteStyle}>{swingLabel(anomalies.largest_monthly_debit_swing)}</p>
          <p style={noteStyle}>
            Scan covered {fmt(anomalies.entries_scanned ?? null)} journal entries in the period; the lists below show only the largest items — the counts above cover every entry.
          </p>
          {anomalies.duplicate_pairs.length > 0 && (
            <>
              <div style={{ height: 14 }} />
              <TableScroll>
                <table>
                  <thead>
                    <tr>
                      <Th>Date</Th><Th>Description</Th><Th right>Amount</Th><Th>Entries</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {anomalies.duplicate_pairs.map((d, i) => (
                      <tr key={i}>
                        <Td mono>{d.date}</Td>
                        <Td>{d.description || "(no description)"}</Td>
                        <Td right mono>{money(d.total_amount)}</Td>
                        <Td mono>{(d.entry_numbers ?? []).join(", ")}</Td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableScroll>
            </>
          )}
          <p style={noteStyle}>{anomalies.note}</p>
        </Card>
      )}
    </div>
  );
}

/** Merge income and expense lines into one table shape, biggest first. */
function mergeLines(
  income: Array<{ code: string; name: string; amount: number }>,
  expenses: Array<{ code: string; name: string; amount: number }>
): Array<{ code: string; name: string; income: number | null; expense: number | null }> {
  const byCode = new Map<string, { code: string; name: string; income: number | null; expense: number | null }>();
  for (const l of income) {
    byCode.set(l.code, { code: l.code, name: l.name, income: l.amount, expense: null });
  }
  for (const l of expenses) {
    const existing = byCode.get(l.code);
    if (existing) existing.expense = l.amount;
    else byCode.set(l.code, { code: l.code, name: l.name, income: null, expense: l.amount });
  }
  return [...byCode.values()].sort(
    (a, b) =>
      Math.abs(b.income ?? b.expense ?? 0) - Math.abs(a.income ?? a.expense ?? 0)
  );
}
