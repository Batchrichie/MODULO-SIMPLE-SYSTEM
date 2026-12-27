# MODULO DEMO test plan — payroll effective-date clamp & future-dated journal-entry guard

- Migration under test: `supabase/migrations/20261226120000_payroll_entry_date_clamp_and_future_date_guard.sql` (REVIEW DRAFT)
- Status: **REVIEW DRAFT — execute nothing until the release owner approves the reviewed migration**
- Owner constraints honored here: (a) no payroll execution against actual DEMO employee records unless fully isolated and rolled back, disposable environment preferred; (b) existing journal entries and payroll records remain unchanged; (c) the migration-history repair (Kit #2 Section A) is a separate activity and must be completed first via the CLI route; the SQL fallback runs only if the CLI route is unavailable and all its stated preconditions are verified.
- Purpose of this document: define exactly what is run, where, in what order, what result is expected, and what evidence is pasted into the review record.

---

## 1. Test environments

| Env | What it is | When to use |
| --- | --- | --- |
| **E-D (preferred)** | Disposable environment restored from a DEMO backup: dump DEMO (schema + data) and restore into a scratch project or a local `supabase start` stack, then apply **only** this migration there. Destroy it after the run. | All functional tests (T1–T8). Because the dump contains the **real drifted schema** (loans, allowances, pension, `payroll_lines.loan_deduction`) and the **real live `run_payroll`**, the runtime-capture patch and every probe run against the true live shape. Nothing done here can touch DEMO. |
| **E-T (fallback)** | MODULO DEMO itself, inside **one explicit transaction** (`BEGIN; … ROLLBACK;`) in a single session. Permitted by the owner's constraint ("fully isolated and rolled back"), used only where E-D is unavailable. | Baseline capture, structural checks, and observation probes that need no committed writes. If the live function refuses a duplicate payroll run for a period, that probe is skipped here — E-D remains authoritative. |
| E-P | Production | **Prohibited for testing.** Production deployment is a separate decision after DEMO evidence is recorded. |

Dump/restore (any faithful logical backup is fine; flags vary by CLI version):

```bash
# roles + full dump of DEMO
supabase db dump --db-url "$DEMO_DB_URL" -f roles.sql --role-only
supabase db dump --db-url "$DEMO_DB_URL" -f demo-full.sql
# restore into the scratch project / local stack
psql "$SCRATCH_DB_URL" -f roles.sql
psql "$SCRATCH_DB_URL" -f demo-full.sql
```

### Date-branch coverage (important — read before scheduling)

The clamp is `least((p_period||'-28')::date, current_date)`. The Supabase server date cannot be advanced, so the two branches are covered on any single day by choosing the period:

- **"Before the 28th" branch**: run payroll for the **current** month while today < 28 (e.g., 2026-12 on Dec 26) → effective date = **today**.
- **"On or after the 28th" branch**: run payroll for a **prior, re-opened** month (e.g., 2026-11 on Dec 26) → effective date = **that month's 28th** (2026-11-28), because the 28th is earlier than today.
- Optional literal confirmation: on/after Dec 28, re-run the current month in E-D → effective date = the 28th.

A late rerun of an open prior month also proves P&L attribution is unchanged (the posting stays dated inside the payroll month).

---

## 2. Step 0 — prerequisites, inventory, baseline

Run in order; paste every output into the evidence record.

**0.1 Migration-history repair is already done (separate workstream).** `supabase migration list` shows `20261224150000` applied and `20261226075113` reverted; `supabase db push --dry-run` reports no drift beyond this new migration. Do not mix this into the payroll migration.

**0.2 B0 snapshot saved (mandatory rollback baseline for Part 1 of the migration):**

```sql
\o run_payroll_before_20261226.sql
select pg_get_functiondef('public.run_payroll(text)'::regprocedure);
\o
```

**0.3 Object inventory (drift documentation; fills every placeholder below):**

```sql
-- drifted/live-only objects the tests will touch
select table_name, column_name, data_type
from information_schema.columns
where table_schema = 'public'
  and (table_name ilike '%loan%' or table_name ilike '%payroll%'
       or table_name ilike '%employee%' or table_name ilike '%period%')
order by table_name, ordinal_position;

select p.proname, pg_get_function_identity_arguments(p.oid) as args
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and (p.proname ilike '%loan%' or p.proname ilike '%payroll%'
       or p.proname ilike '%allowance%' or p.proname ilike '%pension%' or p.proname ilike '%tax%')
order by 1;

-- the exact live definition (compare its md5 against DEMO's B0 in E-D to prove fidelity)
select md5(pg_get_functiondef('public.run_payroll(text)'::regprocedure)) as live_fn_md5;
```

**0.4 Baseline capture (Test 9 evidence, part A) — run BEFORE applying the migration:**

```sql
select 'journal_entries' as t, count(*) from public.journal_entries
union all select 'journal_lines', count(*) from public.journal_lines
union all select 'payroll_runs', count(*) from public.payroll_runs
union all select 'payroll_lines', count(*) from public.payroll_lines
union all select 'employees', count(*) from public.employees
union all select 'loans', count(*) from public.loans;

-- per-table checksums (repeat the block for each table; t = table name)
select 'journal_entries' as t,
       md5(string_agg(row_text, '' order by row_text)) as checksum
from (select to_jsonb(je)::text as row_text from public.journal_entries je) s;
```

**0.5 Incident rows captured verbatim (Test 9 evidence, part B):**

```sql
select to_jsonb(je) from public.journal_entries je where je.entry_number = 'JE-PAY-2026-12';
select to_jsonb(jl) from public.journal_lines jl
where jl.entry_id = (select id from public.journal_entries where entry_number = 'JE-PAY-2026-12')
order by jl.id;
select to_jsonb(pr) from public.payroll_runs pr where pr.period = '2026-12';
```

---

## 3. Test matrix

### T1 — Payroll run before the 28th (clamp posts today)

- **Where**: E-D (authoritative). E-T only as a rolled-back observation if the live function permits it.
- **Setup (E-D only, after baseline)**: remove the incident run rows so the period can post again — allowed here because E-D is disposable and the baseline evidence is already captured:

```sql
delete from public.journal_lines  where entry_id in (select id from public.journal_entries where entry_number = 'JE-PAY-2026-12');
delete from public.payroll_lines  where run_id   in (select id from public.payroll_runs    where period = '2026-12');
delete from public.payroll_runs   where period = '2026-12';
delete from public.journal_entries where entry_number = 'JE-PAY-2026-12';
update public.accounting_periods set status = 'OPEN' where period_code = '2026-12';
```

- **Run**: `select public.run_payroll('2026-12');`
- **Expected**: succeeds; the new entry's `date` = **current_date** (e.g., 2026-12-26), **not** 2026-12-28; `period_id`/`period` set exactly as the live function always set them.
- **Evidence SQL**:

```sql
select entry_number, date, period, period_id, description
from public.journal_entries where entry_number = 'JE-PAY-2026-12';
```

### T2 — Payroll run on or after the 28th (the 28th wins)

- **Where**: E-D.
- **Run** (prior month, re-opened — exercises the 28th-earlier-than-today branch):

```sql
update public.accounting_periods set status = 'OPEN' where period_code = '2026-11';
select public.run_payroll('2026-11');
select entry_number, date, period, period_id from public.journal_entries
where entry_number = 'JE-PAY-2026-11';
```

- **Expected**: `date` = **2026-11-28** (the payroll month's 28th), proving the clamp keeps the posting inside the payroll month for late runs (P&L attribution preserved).
- **Optional literal confirmation (E-D, on/after Dec 28)**: re-run the current month → `date` = the 28th.

### T3 — Rejection of a future payroll period

- **Where**: E-D and E-T (no writes occur; safe in both).
- **Run**:

```sql
select public.run_payroll('2027-01');
```

- **Expected**: exception — `Payroll period 2027-01 has not started yet. Payroll cannot be run for a period that begins in the future.`
- **Stronger variant (E-D)**: force the future period OPEN first, then run — the guard must still fire (it precedes `assert_period_open_by_code`):

```sql
update public.accounting_periods set status = 'OPEN' where period_code = '2027-01';
select public.run_payroll('2027-01');   -- must still raise the not-started error
```

### T4 — Loan deductions and loan balances

- **Where**: E-D. Insert (or reuse) one synthetic employee with an active loan whose status/repayment values mirror an existing approved loan row (from the Step 0.3 inventory):

```sql
insert into public.employees (id, name, base_salary, active, exempt_ssnit, exempt_paye)
values ('EMP-TEST-LOAN', 'ZZ Test Loan Employee', 3000, true, false, false);
insert into public.loans (employee_id, amount, purpose, status, repayment_type, installment_amount, balance_remaining)
values ('EMP-TEST-LOAN', 1200, 'migration test loan', '<approved-status-from-inventory>', '<auto-repayment-value-from-inventory>', 100, 1200);
select public.run_payroll('2026-12');  -- the T1 posting
```

- **Expected & evidence**: the employee's pay line carries a loan deduction of 100; the loan balance drops from 1200 to 1100; a repayment is recorded for the run/period (table name from inventory, e.g. `loan_repayments`):

```sql
select to_jsonb(pl) from public.payroll_lines pl where pl.employee_id = 'EMP-TEST-LOAN';
select balance_remaining from public.loans where employee_id = 'EMP-TEST-LOAN';
select to_jsonb(lr) from public.loan_repayments lr order by lr.id desc limit 3;
```

### T5 — Allowance payroll

- **Where**: E-D. Insert one synthetic employee with the live allowance representation (column/location from inventory — e.g. an `allowance` column on `employees` or a separate table):

```sql
insert into public.employees (id, name, base_salary, active, exempt_ssnit, exempt_paye /* , allowance */)
values ('EMP-TEST-ALLOW', 'ZZ Test Allowance Employee', 2000, true, false, false /* , 300 */);
```

- **Expected & evidence**: the pay line includes the allowance amount and net reflects it; capture the full line JSON and the employee's inputs:

```sql
select to_jsonb(pl) from public.payroll_lines pl where pl.employee_id = 'EMP-TEST-ALLOW';
```

### T6 — Pension and PAYE calculations

- **Where**: E-D, on the T1 posting.
- **Method**: the live formulas live in the B0 snapshot (tier 1 / tier 2 / employer SSNIT / PAYE brackets). Compute the expected values for the two synthetic employees (and one real-pattern employee) from the snapshot's formulas, then compare:

```sql
-- rate configuration actually used (names from inventory)
select to_jsonb(r) from public.app_tax_rates r;       -- tier1 / tier2 / employer rates
select to_jsonb(b) from public.paye_brackets b order by 1;

select employee_id, gross, employee_ssnit_tier1, employee_tier2, ssnit_employer, paye, net
from public.payroll_lines
where run_id in (select id from public.payroll_runs where period = '2026-12')
order by employee_id;
```

- **Expected**: each line matches the hand-computed expectation; `ssnit_employer` and tiers reflect the current pension configuration; PAYE follows the bracket table.

### T7 — Balanced journal posting

- **Where**: E-D and E-T (read-only).
- **Run**:

```sql
select sum(debit) as total_debit, sum(credit) as total_credit,
       sum(debit) - sum(credit) as diff
from public.journal_lines
where entry_id = (select id from public.journal_entries where entry_number = 'JE-PAY-2026-12');

select account_code, sum(debit) debit, sum(credit) credit
from public.journal_lines
where entry_id = (select id from public.journal_entries where entry_number = 'JE-PAY-2026-12')
group by account_code order by account_code;
```

- **Expected**: `diff` = **0.00** for the new posting (as it was for the incident entry — GHS 8,900 balanced).

### T8 — Rejection of future-dated journal entries through other write paths

- **Where**: 8a/8b/8d in E-D or E-T (single transaction, rolled back); 8c in E-D (PostgREST with the service key).
- **8a Direct SQL insert, future date inside the open period** (period_id must match the date's period so the period trigger passes and the new invariant is the one that fires):

```sql
insert into public.journal_entries (id, entry_number, date, description, period, period_id)
values ('TEST-FUTURE-1', 'TEST-FUTURE-1', current_date + 1, 'trigger probe', to_char(current_date, 'YYYY-MM'),
        (select id from public.accounting_periods where period_code = to_char(current_date, 'YYYY-MM')));
```

- **Expected**: rejected with errcode `23514` and message starting `Future-dated journal entry rejected:`. (If today is the month's last day, `current_date + 1` falls in the next period — use that period's id/code instead, or run the probe on another day.)
- **8b Re-dating an existing entry into the future** (E-D; in E-T roll back):

```sql
update public.journal_entries set date = current_date + 1 where entry_number = 'JE-PAY-2026-12';
```

- **Expected**: same rejection.
- **8c Application/PostgREST path**: POST the same insert payload to the scratch project's REST endpoint with the service key. Expected: HTTP 400 carrying the same Postgres error — row triggers cannot be bypassed via PostgREST (bypassing requires `session_replication_role = replica`, a superuser-only setting that neither service_role nor PostgREST has).
- **8d Existing period control still fires first (order evidence)**: insert a row dated inside a FUTURE-status period with that period's id:

```sql
insert into public.journal_entries (id, entry_number, date, description, period, period_id)
values ('TEST-FUTURE-2', 'TEST-FUTURE-2', '2027-02-10', 'order probe', '2027-02',
        (select id from public.accounting_periods where period_code = '2027-02'));
```

- **Expected**: rejected by `z_enforce_journal_entry_period` (period not open) — the error mentions the period, **not** the future-date message. This confirms the documented name-order (`z_enforce…` before `z_reject…`).

### T9 — Existing journal entries and payroll records remain unchanged

- **T9-A (authoritative, E-D and DEMO if E-T used)**: immediately after applying the migration and **before any test mutation**, re-run the Step 0.4 count/checksum queries and the Step 0.5 incident-row captures. Expected: **byte-identical** to the pre-migration baseline — the migration changes only the function definition and adds a trigger; it writes no rows.
- **T9-B (E-T)**: after all rolled-back probes, open a fresh session and re-run the checksums. Expected: identical to baseline (the transaction was rolled back).
- **T9-C**: `to_jsonb` of `JE-PAY-2026-12` and the `2026-12` payroll run captured at Step 0.5 re-captured after everything — identical.
- Note: in E-D, T1's setup deletes the incident rows **after** T9-A is captured; that is a disposable-environment test action, not a migration effect. DEMO itself never has rows deleted.

---

## 4. Evidence summary table (paste into the review record)

| Test | Env | Step/command | Expected | Actual (paste) | Result | Executor | Timestamp (UTC) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| T1 | E-D | run_payroll('2026-12') | entry date = today (before 28th) | | | | |
| T2a | E-D | run_payroll('2026-11') | entry date = 2026-11-28 | | | | |
| T2b (optional) | E-D | run_payroll(current month) on/after 28th | entry date = 28th | | | | |
| T3 | E-D + E-T | run_payroll('2027-01') | "has not started yet" exception | | | | |
| T3-strong | E-D | 2027-01 forced OPEN first | still rejected | | | | |
| T4 | E-D | synthetic loan employee | deduction 100, balance 1200→1100, repayment row | | | | |
| T5 | E-D | synthetic allowance employee | allowance on line, net reflects it | | | | |
| T6 | E-D | rate dump + line dump | matches B0 formulas | | | | |
| T7 | E-D + E-T | debit−credit on new entry | 0.00 | | | | |
| T8a | E-D/E-T | future INSERT | 23514 "Future-dated journal entry rejected" | | | | |
| T8b | E-D/E-T | future UPDATE | same rejection | | | | |
| T8c | E-D | PostgREST insert | HTTP 400 same error | | | | |
| T8d | E-D/E-T | FUTURE-period insert | period error fires first | | | | |
| T9-A | E-D (+DEMO) | checksums after apply | identical to baseline | | | | |
| T9-B | E-T | checksums after rollback | identical to baseline | | | | |
| T9-C | E-D/E-T | incident rows to_jsonb | identical | | | | |

Execution log header (fill in): environment/project ref, backup/dump id used, migration file sha256, `live_fn_md5` from Step 0.3, executor, date range, E-D destroyed (yes/no).

---

## Appendix R — AI insight RPC regression smoke (after the migration, in E-D)

The four read-only RPCs must behave exactly as validated by PR #17 (75/75 local + DEMO smoke kit): `ai_financial_summary`, `ai_project_performance`, `ai_payroll_summary`, `ai_anomalies` return successfully for an authorized account and the December anomaly scan still surfaces `future_dated_entries: 1` until decision C5 changes the incident entry. Re-run the Kit #1 smoke list (sections 1a–1c) from the AI insights smoke kit if any output shape looks different.
