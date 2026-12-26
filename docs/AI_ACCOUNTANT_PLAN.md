# MODULO AI Accountant — plan and increment 1 status

Decision: **hybrid** — MODULO owns the accounting intelligence (Postgres RPCs that reuse
the existing reporting surface), and an AI model only *narrates* engine output. The AI
layer is optional; every figure on screen must be reproducible without it.

## Non-negotiable rules

1. **Postgres owns the numbers.** All figures come from the existing reporting surface
   (`get_profit_and_loss`, `vw_balance_sheet`, `get_journal_summary`, `get_project_poc`)
   through new read-only `ai_*` RPCs. No accounting math is re-implemented in TypeScript
   or by the model.
2. **The model never computes.** It receives only engine JSON and a system prompt that
   forbids arithmetic or invented figures. Missing figures are reported as unavailable.
3. **Permission parity.** The RPCs enforce the existing token model via
   `my_permissions()`; the Edge Function re-checks the same tokens before calling them
   with the caller's JWT.
4. **Payroll stays anonymized.** `ai_payroll_summary` returns year-level aggregates
   (headcount counts, monetary totals) and never selects employee names, ids,
   per-employee rows or salary ranges — gross min/max was removed in review round 1
   because a min/max pair narrows the lowest- and highest-paid employee, which the
   totals alone do not. Guarded by `all` / `ceo:access` / `ceo:payroll:write`.
5. **Read-only forever (this phase).** The AI cannot post journals, change balances or
   approve anything — the `ai_*` functions contain no writes.

## Increment 1 (this change)

| Piece | File | What it does |
| --- | --- | --- |
| Engine RPCs | `supabase/migrations/20261224150000_modulo_ai_insights.sql` | `ai_financial_summary`, `ai_project_performance`, `ai_payroll_summary`, `ai_anomalies` — read-only, SECURITY DEFINER, `search_path` pinned, REVOKE/GRANT per repo convention |
| Typed data layer | `src/supabase/aiInsights.ts` | types mirroring the JSONB shapes, client-side guards, loaders, `requestAiNarrative`, pure helpers |
| Panel | `src/panels/AIInsightsPanel.tsx` | Overview tab "AI Insights" (admin + CEO): period summary KPIs, top lines, project performance, aggregated payroll summary, anomaly signals, optional AI narrative |
| AI endpoint | `supabase/functions/ai-summary/index.ts` | Deno Edge Function: JWT verify → token check → engine RPC call (caller's JWT) → narration-only model call |
| Docs | this file | scope, security model, deployment prerequisites |

Anomaly signals in increment 1: duplicate entry pairs (same date/description/amount),
reversed entries, exact round-amount entries, largest month-over-month debit swing, and
payroll lines where a loan deduction exceeds gross or net is negative (counts only).
All are labeled "signals for review" in the UI. Every count covers ALL journal entries
in the selected period (`entries_scanned` reports the coverage); only the displayed
lists are capped to the largest 20 items.

Figure basis (review round 1): the panel separates PERIOD figures (P&L totals and
journal volume for the selected date range) from CURRENT figures (balance-sheet
totals — `vw_balance_sheet` has no date filter, so they are the live ledger position).
The engine labels them in the JSON (`pnl.scope = 'period'`, `balance_sheet.scope =
'current'` + `as_of` + `basis_note`), and `balance_sheet.total_equity_incl_period_profit`
adds the period net profit to the equity accounts total, mirroring the Financials
panel's equity reconciliation (equity + netProfit).

## Verification performed (no database was touched)

- Migration parsed with a real Postgres parser (pglast): 12 statements, no syntax errors.
- Reporting-surface cross-check against the repo's migration history and frontend
  contract: `get_profit_and_loss(date, date, text)` exposes `amount`
  (20260920233000 + 20260819_fix…); `get_journal_summary(date, date, text)` defaults
  `p_group_by` to NULL/'none' and returns entry_count/total_debit/total_credit
  (20261212000000); the Financials panel confirms `vw_balance_sheet` exposes
  `type`/`amount` and reconciles equity as equity accounts + net profit; the
  `ProjectPoc` interface confirms the `get_project_poc` columns used. `my_permissions()`
  returns jsonb — the `?` token checks match the RLS policies in 20261224120000.
- Known live-schema caveat: `vw_balance_sheet`, `get_project_poc` and
  `payroll_lines.loan_deduction` are consumed by the frontend but created by no
  migration in this repo (they pre-exist in the live database). The payroll RPC reads
  `loan_deduction` defensively (`to_jsonb(pl) ->> 'loan_deduction'`) so it installs and
  returns 0-based totals even where the column is absent; the smoke tests below verify
  all three on the live database.
- `npm test` (vitest): all existing tests plus the new `src/supabase/aiInsights.test.ts`
  pass (guards, helpers, period helper, full-population round-amount counting,
  payroll payload sanitization, balance-sheet basis labeling).
- `npm run build`: production build succeeds.
- `tsc --noEmit` diff: zero new error sites in the files this change adds/edits
  (`aiInsights.ts`, `aiInsights.test.ts`, `AIInsightsPanel.tsx`, `permissions.ts`,
  `App.tsx`, `panels/index.ts`) — the pre-existing backlog is untouched.
- Reconciliation by construction: `ai_financial_summary` sums exactly what
  `get_profit_and_loss` returns, so panel totals must equal the Financials panel for the
  same period (first smoke test after migration approval).

## Deployment prerequisites (NOT executed in this PR)

1. Apply `20261224150000_modulo_ai_insights.sql` in the Supabase SQL editor after
   migration/security review — safe to re-run (CREATE OR REPLACE + grants only).
2. Smoke tests:
   - admin P&L totals match the Financials panel for the same period;
     `balance_sheet.total_equity_accounts + pnl.net_profit` equals the Financials equity
     line (`total_equity_incl_period_profit`); `balance_sheet.as_of` is today's date.
   - `ai_anomalies.round_amount_entries` equals a manual count over ALL period entries
     (`having sum(l.debit) <> 0 and sum(l.debit) % 1000 = 0`), and `entries_scanned`
     equals the period's journal entry count.
   - a portal user (`payroll:self`) gets 42501 on every `ai_*` call.
   - `ai_payroll_summary` output contains no employee identity columns and NO
     `gross_min`/`gross_max` keys.
   - `ai_project_performance` returns an empty `notes` for at least one configured
     project (confirms the 3-argument P&L overload and `get_project_poc` resolve on the
     live database), and `vw_balance_sheet`/`payroll_lines.loan_deduction` behave as
     assumed in the header comment.
3. Only then, optionally: `supabase functions deploy ai-summary` and
   `supabase secrets set OPENAI_API_KEY=…` (AI_MODEL optional, default `gpt-4o-mini`).
   Without it the panel shows engine figures and a clear "narration unavailable" note.

## Later increments (not started)

- Chatbot Q&A over the same engine JSON (no free SQL).
- Audit Assistant workflow: mark signals as reviewed/false-positive (new tables, writes
  outside the AI boundary).
- Self-hosted model option for narration.
- Revisit `get_profit_and_loss(p_project)` signature assumptions once the migration is
  applied to a staging database (named-notation call, per-project loop isolates failures).
