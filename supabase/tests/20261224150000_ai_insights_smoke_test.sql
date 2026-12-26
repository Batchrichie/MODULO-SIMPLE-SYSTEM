-- ============================================================================
-- MODULO DEMO smoke tests — AI insight RPCs
-- Migration: supabase/migrations/20261224150000_modulo_ai_insights.sql
--
-- RUN ORDER: apply the migration FIRST (Supabase SQL editor), then run this
-- file section by section, top to bottom. Every section is independent and
-- re-runnable. Results appear as result rows ('PASS' / 'FAIL: ...') and
-- notices for the authorization tests.
--
-- BEFORE RUNNING, replace BOTH placeholders:
--   * REPLACE_WITH_TEST_ADMIN_AUTH_USER_UUID
--       -> auth.users.id of a test account whose position permissions include
--          'all' or 'ceo:access' (an accountant/CEO login on DEMO).
--   * REPLACE_WITH_PORTAL_PAYROLL_SELF_UUID
--       -> auth.users.id of a test account whose position permissions are
--          'payroll:self' (an ordinary portal employee login on DEMO).
-- An unreplaced placeholder makes auth.uid() casting fail loudly — checks
-- can never silently pass with a wrong identity.
--
-- NOTE ON THE KNOWN BALANCE-SHEET DISCREPANCY: DEMO currently shows a
-- reconciliation gap (assets minus liabilities minus equity incl. period
-- profit = GHS 8,900.00). The T-FS-05 check REPORTS the gap; it is expected
-- to be non-zero. Do NOT reconcile it by editing ledger data — report the
-- underlying figures to management. The AI Accountant must surface them
-- exactly as stored.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- SECTION 1 — install & security shape (run as-is; no impersonation needed)
-- ---------------------------------------------------------------------------
-- 1a. All four RPCs installed, SECURITY DEFINER, pinned search_path.
select p.proname                                  as function_name,
       p.prosecdef                                as is_security_definer,
       coalesce((select c from unnest(p.proconfig) c where c like 'search_path%'), 'MISSING') as search_path,
       case when p.prosecdef
             and coalesce((select c from unnest(p.proconfig) c where c like 'search_path%'), '')
                 like '%public%pg_temp%'
            then 'PASS' else 'FAIL' end           as check
from pg_proc p
where p.pronamespace = 'public'::regnamespace
  and p.proname in ('ai_financial_summary', 'ai_project_performance',
                    'ai_payroll_summary', 'ai_anomalies')
order by p.proname;
-- Expected: exactly 4 rows, all PASS.

-- 1b. EXECUTE privileges: revoked from anon, granted to authenticated.
with sigs(s) as (values
  ('public.ai_financial_summary(date,date)'::text),
  ('public.ai_project_performance(date,date)'),
  ('public.ai_payroll_summary(int)'),
  ('public.ai_anomalies(date,date)'))
select bool_and(not has_function_privilege('anon',          s::regprocedure, 'EXECUTE')) as anon_revoked,
       bool_and(has_function_privilege('authenticated',     s::regprocedure, 'EXECUTE')) as authenticated_granted,
       case when bool_and(not has_function_privilege('anon', s::regprocedure, 'EXECUTE'))
                 and bool_and(has_function_privilege('authenticated', s::regprocedure, 'EXECUTE'))
            then 'PASS' else 'FAIL' end as check
from sigs;

-- ---------------------------------------------------------------------------
-- SECTION 2 — functional checks as the admin/CEO test account
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims',
  json_build_object('sub', 'REPLACE_WITH_TEST_ADMIN_AUTH_USER_UUID', 'role', 'authenticated')::text,
  true) as impersonate_admin;
set role authenticated;

-- 2a. Financial summary — period P&L equals the Financials panel surface
--     (get_profit_and_loss 3-arg), period figures labeled scope='period'.
with fs as (select ai_financial_summary(date '2026-01-01', date '2026-12-31') r)
select
  case when (fs.r -> 'pnl' ->> 'scope') = 'period' then 'PASS' else 'FAIL: pnl.scope' end
    as pnl_scope_is_period,
  case when abs((fs.r -> 'pnl' ->> 'income_total')::numeric
      - coalesce((select sum(amount) from get_profit_and_loss(date '2026-01-01', date '2026-12-31', null::text)
                  where type = 'Income'), 0)) < 0.005
       and abs((fs.r -> 'pnl' ->> 'expense_total')::numeric
      - coalesce((select sum(amount) from get_profit_and_loss(date '2026-01-01', date '2026-12-31', null::text)
                  where type = 'Expense'), 0)) < 0.005
    then 'PASS' else 'FAIL: pnl totals differ from Financials panel' end
    as pnl_matches_financials_panel,
  case when abs((fs.r -> 'pnl' ->> 'net_profit')::numeric
      - ((fs.r -> 'pnl' ->> 'income_total')::numeric - (fs.r -> 'pnl' ->> 'expense_total')::numeric)) < 0.005
    then 'PASS' else 'FAIL: net_profit arithmetic' end
    as net_profit_consistent
from fs;

-- 2b. Balance sheet — CURRENT figures labeled scope='current' with as_of +
--     basis_note, and equal to the vw_balance_sheet surface the panel renders.
--     total_equity_incl_period_profit = equity accounts + PERIOD net profit
--     (the Financials panel reconciliation).
with fs as (select ai_financial_summary(date '2026-01-01', date '2026-12-31') r),
bs as (
  select
    coalesce(sum(case when type in ('Asset', 'Contra-Asset') then amount end), 0) assets,
    coalesce(sum(case when type = 'Liability' then amount end), 0)  liabilities,
    coalesce(sum(case when type = 'Equity'    then amount end), 0)  equity
  from vw_balance_sheet
)
select
  case when fs.r -> 'balance_sheet' ->> 'scope' = 'current'
        and (fs.r -> 'balance_sheet' ->> 'as_of') = to_char(current_date, 'YYYY-MM-DD')
        and (fs.r -> 'balance_sheet' ->> 'basis_note') like '%NOT scoped%'
    then 'PASS' else 'FAIL: current/period labeling' end
    as balance_sheet_labeling,
  case when abs((fs.r -> 'balance_sheet' ->> 'total_assets')::numeric      - bs.assets)      < 0.005
       and abs((fs.r -> 'balance_sheet' ->> 'total_liabilities')::numeric  - bs.liabilities) < 0.005
       and abs((fs.r -> 'balance_sheet' ->> 'total_equity_accounts')::numeric - bs.equity)  < 0.005
    then 'PASS' else 'FAIL: balance sheet totals differ from vw_balance_sheet' end
    as balance_sheet_matches_view,
  case when abs((fs.r -> 'balance_sheet' ->> 'total_equity_incl_period_profit')::numeric
      - (bs.equity + (fs.r -> 'pnl' ->> 'net_profit')::numeric)) < 0.005
    then 'PASS' else 'FAIL: equity incl. period profit' end
    as equity_incl_period_profit
from fs, bs;

-- 2c. DISCREPANCY TRANSPARENCY — report the reconciliation gap as stored.
--     EXPECTED to be non-zero on DEMO (currently GHS 8,900.00, see header).
--     Do NOT "fix" it by editing records.
with fs as (select ai_financial_summary(date '2026-01-01', date '2026-12-31') r)
select
  (fs.r -> 'balance_sheet' ->> 'total_assets')::numeric                   as total_assets_raw,
  (fs.r -> 'balance_sheet' ->> 'total_liabilities')::numeric              as total_liabilities_raw,
  (fs.r -> 'balance_sheet' ->> 'total_equity_accounts')::numeric          as total_equity_accounts_raw,
  (fs.r -> 'pnl' ->> 'net_profit')::numeric                               as period_net_profit_raw,
  (fs.r -> 'balance_sheet' ->> 'total_assets')::numeric
    - (fs.r -> 'balance_sheet' ->> 'total_liabilities')::numeric
    - (fs.r -> 'balance_sheet' ->> 'total_equity_incl_period_profit')::numeric as reconciliation_gap_raw,
  case when (fs.r -> 'balance_sheet' ->> 'total_assets')::numeric
            - (fs.r -> 'balance_sheet' ->> 'total_liabilities')::numeric
            - (fs.r -> 'balance_sheet' ->> 'total_equity_incl_period_profit')::numeric <> 0
       and abs((fs.r -> 'balance_sheet' ->> 'total_assets')::numeric) > 0
    then 'REPORT — gap is surfaced raw; investigate with management, do NOT edit ledger data'
    else 'PASS — no gap on this database' end as check
from fs;

-- 2d. Payroll summary — year-level aggregates only. Verify totals against the
--     payroll tables and confirm privacy: exact key allow-list, no
--     gross_min / gross_max, no employee names or ids anywhere in the payload.
with p as (select ai_payroll_summary(extract(year from current_date)::int) r),
expected as (
  select count(distinct pl.run_id)      runs,
         count(distinct pl.employee_id) headcount,
         count(*)                       lines,
         coalesce(sum(pl.gross), 0)     gross
  from payroll_lines pl join payroll_runs pr on pr.id = pl.run_id
  where left(pr.period, 4) = extract(year from current_date)::text
)
select
  case when (p.r ->> 'runs')::int = expected.runs
       and (p.r ->> 'headcount')::int = expected.headcount
       and (p.r ->> 'payslip_lines')::int = expected.lines
       and abs((p.r ->> 'gross_total')::numeric - expected.gross) < 0.005
    then 'PASS' else 'FAIL: aggregates differ from payroll tables' end
    as payroll_totals_match_tables,
  case when (select count(*) from jsonb_object_keys(p.r) k
            where k not in ('year', 'runs', 'headcount', 'payslip_lines', 'gross_total',
                            'paye_total', 'ssnit_employee_total', 'ssnit_employer_total',
                            'loan_deduction_total', 'net_total', 'anomalies')) = 0
    then 'PASS' else 'FAIL: unexpected keys in payroll payload' end
    as payroll_keys_allow_list_only,
  case when p.r::text not ilike '%gross_min%'
       and p.r::text not ilike '%gross_max%'
       and p.r::text not ilike '%employee_id%'
       and p.r -> 'anomalies' ->> 'loan_deduction_exceeds_gross_lines' is not null
       and p.r -> 'anomalies' ->> 'negative_net_lines' is not null
    then 'PASS' else 'FAIL: privacy scan / anomaly counters' end
    as no_salary_ranges_or_identities
from p, expected;
select ai_payroll_summary(extract(year from current_date)::int) as payload_for_manual_review;

-- 2e. Anomaly scan — counts cover EVERY journal entry in the period.
with a as (select ai_anomalies(date '2026-01-01', date '2026-12-31') r),
manual as (
  select
    (select count(*) from (
       select e.id, coalesce(sum(l.debit), 0) t
       from journal_entries e left join journal_lines l on l.entry_id = e.id
       where e.date between date '2026-01-01' and date '2026-12-31'
       group by e.id) x)                                        entries_scanned,
    (select count(*) from (
       select e.id, coalesce(sum(l.debit), 0) t
       from journal_entries e left join journal_lines l on l.entry_id = e.id
       where e.date between date '2026-01-01' and date '2026-12-31'
       group by e.id) x
     where t <> 0 and t % 1000 = 0)                             round_amounts,
    (select count(*) from journal_entries
     where reversed and date between date '2026-01-01' and date '2026-12-31') reversed
)
select
  case when (a.r ->> 'entries_scanned')::bigint = manual.entries_scanned
    then 'PASS' else 'FAIL: entries_scanned' end                 as entries_scanned_full_period,
  case when (a.r ->> 'round_amount_entries')::int = manual.round_amounts
    then 'PASS' else 'FAIL: round_amount_entries differs from manual full-population count' end
    as round_amount_count_full_population,
  case when (a.r ->> 'reversed_entries')::int = manual.reversed
    then 'PASS' else 'FAIL: reversed_entries' end                as reversed_count,
  case when jsonb_array_length(a.r -> 'round_amount_sample') <= 20
    then 'PASS' else 'FAIL: sample cap' end                      as display_list_capped_at_20
from a, manual;

-- 2f. Project performance — 3-arg get_profit_and_loss + get_project_poc must
--     resolve for at least one project (no 'unavailable' notes).
with perf as (
  select jsonb_array_elements(ai_project_performance(date '2026-01-01', date '2026-12-31')) x
)
select
  x ->> 'project_name'                                            as project,
  x ->> 'notes'                                                   as notes,
  case when coalesce(x ->> 'notes', '') = '' then 'PASS'
       else 'FAIL: ' || (x ->> 'notes') end                       as check
from perf
order by 1;
-- Expected: at least one row with PASS. If every project shows a note, the
-- live get_profit_and_loss(date,date,text) / get_project_poc(text) surface
-- differs from the assumed contract — do NOT deploy further; report the notes.

reset role;

-- ---------------------------------------------------------------------------
-- SECTION 3 — payroll authorization: a payroll:self portal account must be
-- denied ALL four RPCs (42501). Replace the placeholder, then run.
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims',
  json_build_object('sub', 'REPLACE_WITH_PORTAL_PAYROLL_SELF_UUID', 'role', 'authenticated')::text,
  true) as impersonate_payroll_self;
set role authenticated;

do $auth$
begin
  begin
    perform public.ai_financial_summary(date '2026-01-01', date '2026-12-31');
    raise notice 'T-AUTH-1 FAIL: ai_financial_summary did NOT raise 42501 for payroll:self';
  exception when insufficient_privilege then
    raise notice 'T-AUTH-1 PASS: ai_financial_summary raises 42501 for payroll:self';
  end;
  begin
    perform public.ai_project_performance(date '2026-01-01', date '2026-12-31');
    raise notice 'T-AUTH-2 FAIL: ai_project_performance did NOT raise 42501 for payroll:self';
  exception when insufficient_privilege then
    raise notice 'T-AUTH-2 PASS: ai_project_performance raises 42501 for payroll:self';
  end;
  begin
    perform public.ai_payroll_summary(extract(year from current_date)::int);
    raise notice 'T-AUTH-3 FAIL: ai_payroll_summary did NOT raise 42501 for payroll:self';
  exception when insufficient_privilege then
    raise notice 'T-AUTH-3 PASS: ai_payroll_summary raises 42501 for payroll:self';
  end;
  begin
    perform public.ai_anomalies(date '2026-01-01', date '2026-12-31');
    raise notice 'T-AUTH-4 FAIL: ai_anomalies did NOT raise 42501 for payroll:self';
  exception when insufficient_privilege then
    raise notice 'T-AUTH-4 PASS: ai_anomalies raises 42501 for payroll:self';
  end;
end
$auth$;

reset role;

-- ---------------------------------------------------------------------------
-- SECTION 4 — optional: a ceo:payroll:write-only account may run the payroll
-- summary but nothing else. Replace the placeholder with a test account whose
-- position permissions contain ONLY 'ceo:payroll:write', then run.
-- ---------------------------------------------------------------------------
-- select set_config('request.jwt.claims',
--   json_build_object('sub', 'REPLACE_WITH_PAYROLL_WRITE_ONLY_UUID', 'role', 'authenticated')::text, true);
-- set role authenticated;
-- select ai_payroll_summary(extract(year from current_date)::int);  -- expected: succeeds
-- select ai_financial_summary(date '2026-01-01', date '2026-12-31'); -- expected: 42501
-- reset role;
