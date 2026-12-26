# MODULO tests — AI Accountant migration

Tests and validation tooling for `supabase/migrations/20261224150000_modulo_ai_insights.sql`.

## 1. `20261224150000_ai_insights_smoke_test.sql` — MODULO DEMO smoke kit

Run **after** the migration has been applied to **MODULO DEMO** (Supabase SQL
editor, section by section, top to bottom). It verifies:

1. Install & security shape — all four RPCs (`ai_financial_summary`,
   `ai_project_performance`, `ai_payroll_summary`, `ai_anomalies`) are
   installed as `SECURITY DEFINER` with a pinned
   `search_path = public, pg_temp`; `EXECUTE` revoked from `anon`, granted to
   `authenticated`.
2. Functional parity — P&L totals equal the Financials panel surface
   (`get_profit_and_loss(date, date, text)`); balance-sheet totals equal
   `vw_balance_sheet`; period figures are labeled `scope='period'`, current
   figures `scope='current'` with `as_of` + `basis_note`;
   `total_equity_incl_period_profit` = equity accounts + period net profit.
3. Discrepancy transparency — the assets − liabilities − equity-incl-period-
   profit gap is reported raw. On DEMO this gap is currently **GHS 8,900.00**
   and is EXPECTED output. Do not reconcile it by editing ledger records.
4. Payroll privacy — payload keys are exactly the aggregate allow-list; no
   `gross_min`, no `gross_max`, no employee names/ids; totals equal the
   payroll tables; anomaly counters present.
5. Anomaly coverage — `entries_scanned` and `round_amount_entries` equal a
   manual count over **every** journal entry in the period (not a top-N cut);
   display lists stay capped at 20.
6. Authorization — a `payroll:self` portal account gets `42501` on all four
   RPCs; optional `ceo:payroll:write`-only account runs only the payroll
   summary.

Before running, replace the two placeholder auth-user UUIDs flagged in the
file header. An unreplaced placeholder fails loudly; checks can never pass
with a wrong identity.

## 2. `local/` — local PostgreSQL engine validation (TEST-ONLY)

`run_validation.mjs` replays the whole story against a **real PostgreSQL
engine** (PGlite — PostgreSQL compiled to WASM, no server install):

1. Boots a TEST-ONLY environment (`harness_local_env.sql`): Supabase-ish
   roles + an `auth.uid()` stub driven by a session GUC, the live-shape base
   schema (accounts, journal, payroll, projects, employees/positions), the
   live-only reporting objects (`vw_balance_sheet`,
   `get_project_poc(text)`) faithful to the frontend contract, and a seed
   engineered for every check — 151 journal entries in 2026, 18 round-amount
   entries ranked *outside* the largest 100, one deliberately unbalanced
   GHS 8,900 legacy entry (mirroring the live DEMO discrepancy), payroll for
   two years including a loan-deduction-over-gross and a negative-net line,
   employee names/ids that must never leak.
2. Reproduces the MODULO DEMO failure with the pre-fix migration
   (`original_20261224150000_modulo_ai_insights.sql.broken`): **SQLSTATE
   42601, syntax error at or near "FILTER"**.
3. Applies the fixed migration and runs **75 checks** — install/security,
   authorization matrix (admin / payroll:self / payroll-write-only /
   anonymous), reporting-surface parity, payroll privacy, full-population
   anomaly counts, project P&L overload + `get_project_poc` passthrough.
   Result of the last run: **75 passed, 0 failed.**

Run it from the repository root:

```bash
npm install --no-save @electric-sql/pglite
node supabase/tests/local/run_validation.mjs
```

Requires Node.js 20+.

### NEVER deploy these files

- `local/harness_local_env.sql` — contains a fake `auth.uid()` and stub
  reporting objects. Applying it to DEMO or production would corrupt the
  security model.
- `local/original_20261224150000_modulo_ai_insights.sql.broken` — the broken
  pre-fix migration, kept only as the reproduction fixture.
- Nothing in `local/` should ever leave your machine except through code
  review.

## 3. Remaining deployment checklist (MODULO DEMO only)

1. Merge this PR (after review).
2. Apply `supabase/migrations/20261224150000_modulo_ai_insights.sql` to
   **MODULO DEMO** with the Supabase SQL editor (idempotent: CREATE OR
   REPLACE + REVOKE/GRANT only).
3. Run `supabase/tests/20261224150000_ai_insights_smoke_test.sql` and record
   every check result.
4. Run the payroll authorization test with a real `payroll:self` portal
   account (Section 3 of the smoke kit).
5. Report results — including the surfaced balance-sheet discrepancy — to
   the release owner.
6. Production deployment waits for explicit approval after DEMO passes.
