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
   (headcount counts, monetary totals, gross min/max) and never selects employee names,
   ids or per-employee rows. Guarded by `all` / `ceo:access` / `ceo:payroll:write`.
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
All are labeled "signals for review" in the UI.

## Verification performed (no database was touched)

- Migration parsed with a real Postgres parser (pglast): 12 statements, no syntax errors.
- `npm test` (vitest): all existing tests plus the new `src/supabase/aiInsights.test.ts`
  pass (guards, helpers, period helper).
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
2. Smoke tests: admin sees totals matching the Financials panel; a portal user
   (`payroll:self`) gets 42501 on every `ai_*` call; `ai_payroll_summary` output contains
   no employee identity columns.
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
