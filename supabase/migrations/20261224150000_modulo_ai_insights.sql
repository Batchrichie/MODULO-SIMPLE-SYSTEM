-- ===========================================================================
-- MODULO AI Accountant — Increment 1: read-only insight RPCs
-- ===========================================================================
--
-- The AI layer's trust boundary: these functions are the ONLY database entry
-- points the AI features use. Every number an AI model can ever see passes
-- through one of these RPCs, which:
--
--   1. Reuse the existing reporting surface (get_profit_and_loss,
--      vw_balance_sheet, get_journal_summary, get_project_poc) — no accounting
--      math is re-implemented here. The AI engine interprets figures the
--      financial statements already produce.
--   2. Are read-only aggregates. Nothing here writes, and no function returns
--      employee names, ids or per-employee payroll rows.
--   3. Enforce authorization with my_permissions() up front:
--        ai_financial_summary / ai_project_performance / ai_anomalies
--            -> 'all' or 'ceo:access'  (same gate as the Financials panel)
--        ai_payroll_summary
--            -> 'all' or 'ceo:access' or 'ceo:payroll:write'
--           and returns YEAR-LEVEL AGGREGATES ONLY (headcount counts, totals,
--           gross min/max). It never selects employees.name / auth rows.
--   4. Follow the repo RPC conventions: SECURITY DEFINER + STABLE +
--      `set search_path to 'public','pg_temp'`, REVOKE from PUBLIC/anon,
--      GRANT to authenticated — safe to re-run (CREATE OR REPLACE only).
--
-- Do NOT apply to MODULO DEMO or production until the migration and security
-- review are approved. Apply afterwards with the Supabase SQL editor.
-- Smoke tests:
--   - accountant (all): SELECT ai_financial_summary('2026-01-01','2026-12-31');
--     totals must reconcile with the Financials panel for the same period.
--   - a portal user (payroll:self): each call must raise 42501.
--   - ai_payroll_summary: verify output contains no employee name/id columns.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. Financial summary — P&L totals + balance-sheet totals + journal volume
--    for a period, sourced from the same functions/views the Financials
--    panel renders. Returns a single jsonb object.
-- ---------------------------------------------------------------------------
create or replace function public.ai_financial_summary(
  p_start_date date,
  p_end_date date
)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $fn$
declare
  v_income_lines  jsonb;
  v_expense_lines jsonb;
  v_income        numeric;
  v_expense       numeric;
  v_bs            jsonb;
  v_journal       record;
begin
  if not (
    my_permissions() ? 'all'
    or my_permissions() ? 'ceo:access'
  ) then
    raise exception using
      errcode = '42501',
      message = 'AI insights: requires the admin or CEO token.';
  end if;

  -- P&L: one materialized pass over the existing reporting function.
  with pl as (
    select * from get_profit_and_loss(
      p_start_date => p_start_date,
      p_end_date   => p_end_date,
      p_project    => null
    )
  )
  select
    coalesce(sum(case when type = 'Income'  then amount end), 0),
    coalesce(sum(case when type = 'Expense' then amount end), 0),
    coalesce(jsonb_agg(jsonb_build_object(
              'code', code, 'name', name, 'amount', amount)
              order by abs(amount) desc), '[]'::jsonb)
      filter (where type = 'Income'),
    coalesce(jsonb_agg(jsonb_build_object(
              'code', code, 'name', name, 'amount', amount)
              order by abs(amount) desc), '[]'::jsonb)
      filter (where type = 'Expense')
  into v_income, v_expense, v_income_lines, v_expense_lines
  from pl;

  -- Balance sheet: totals from the same view the Balance Sheet renders.
  select jsonb_build_object(
    'total_assets',     coalesce(sum(case when type in ('Asset', 'Contra-Asset') then amount end), 0),
    'total_liabilities', coalesce(sum(case when type = 'Liability' then amount end), 0),
    'total_equity',     coalesce(sum(case when type = 'Equity' then amount end), 0),
    'account_count',    count(*)
  )
  into v_bs
  from vw_balance_sheet;

  -- Journal volume via the existing summary RPC (defaults: null, null, 'none').
  select * into v_journal from get_journal_summary(
    p_start_date => p_start_date,
    p_end_date   => p_end_date
  ) limit 1;

  return jsonb_build_object(
    'period', jsonb_build_object('start', p_start_date, 'end', p_end_date),
    'pnl', jsonb_build_object(
      'income_total',  v_income,
      'expense_total', v_expense,
      'net_profit',    v_income - v_expense,
      'income_lines',  v_income_lines,
      'expense_lines', v_expense_lines
    ),
    'balance_sheet', v_bs,
    'journal', jsonb_build_object(
      'entry_count',  coalesce(v_journal.entry_count, 0),
      'total_debit',  coalesce(v_journal.total_debit, 0),
      'total_credit', coalesce(v_journal.total_credit, 0)
    ),
    'generated_at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  );
end;
$fn$;

revoke all on function public.ai_financial_summary(date, date) from public, anon;
grant execute on function public.ai_financial_summary(date, date) to authenticated;

-- ---------------------------------------------------------------------------
-- 2. Project performance — per-project revenue/expense from the existing
--    per-project P&L plus Percentage-of-Completion figures from
--    get_project_poc. A project that fails either lookup is reported with
--    nulls + a note instead of failing the whole summary.
-- ---------------------------------------------------------------------------
create or replace function public.ai_project_performance(
  p_start_date date,
  p_end_date date
)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $fn$
declare
  v_pr     record;
  v_rev    numeric;
  v_exp    numeric;
  v_pl_err text;
  v_poc    record;
  v_poc_err text;
  v_row    jsonb;
  v_out    jsonb := '[]'::jsonb;
begin
  if not (
    my_permissions() ? 'all'
    or my_permissions() ? 'ceo:access'
  ) then
    raise exception using
      errcode = '42501',
      message = 'AI insights: requires the admin or CEO token.';
  end if;

  for v_pr in
    select id, name, status, contract_value, estimated_cost
    from projects
    order by name
  loop
    -- Per-project P&L from the existing reporting function.
    begin
      select coalesce(sum(case when type = 'Income'  then amount end), 0),
             coalesce(sum(case when type = 'Expense' then amount end), 0)
      into v_rev, v_exp
      from get_profit_and_loss(
        p_start_date => p_start_date,
        p_end_date   => p_end_date,
        p_project    => v_pr.id
      );
      v_pl_err := null;
    exception when others then
      v_rev := null; v_exp := null; v_pl_err := sqlerrm;
    end;

    -- POC figures from the existing RPC (nulls when not computable).
    begin
      select poc_computable, poc_percent, projected_margin,
             revenue_recognized, gross_profit_recognized, actual_cost
      into v_poc
      from get_project_poc(p_project => v_pr.id)
      limit 1;
      v_poc_err := null;
    exception when others then
      v_poc := null; v_poc_err := sqlerrm;
    end;

    v_row := jsonb_build_object(
      'project_id',     v_pr.id,
      'project_name',   v_pr.name,
      'status',         v_pr.status,
      'contract_value', v_pr.contract_value,
      'estimated_cost', v_pr.estimated_cost,
      'revenue',        v_rev,
      'expenses',       v_exp,
      'margin',         case when v_rev is not null and v_exp is not null
                             then v_rev - v_exp end,
      'poc_computable',            v_poc.poc_computable,
      'poc_percent',               v_poc.poc_percent,
      'projected_margin',          v_poc.projected_margin,
      'revenue_recognized',        v_poc.revenue_recognized,
      'gross_profit_recognized',   v_poc.gross_profit_recognized,
      'actual_cost',               v_poc.actual_cost,
      'notes', concat_ws('; ',
        case when v_pl_err  is not null then 'p&l unavailable: ' || v_pl_err end,
        case when v_poc_err is not null then 'poc unavailable: ' || v_poc_err end)
    );
    v_out := v_out || to_jsonb(v_row);
  end loop;

  return v_out;
end;
$fn$;

revoke all on function public.ai_project_performance(date, date) from public, anon;
grant execute on function public.ai_project_performance(date, date) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Payroll summary — YEAR-LEVEL AGGREGATES ONLY. Returns headcount counts
--    and monetary totals; never employee names, ids or per-employee rows.
--    Guarded like the payroll data itself (all / ceo:access /
--    ceo:payroll:write) even though the output is anonymized.
-- ---------------------------------------------------------------------------
create or replace function public.ai_payroll_summary(
  p_year int
)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $fn$
declare
  v_out jsonb;
begin
  if not (
    my_permissions() ? 'all'
    or my_permissions() ? 'ceo:access'
    or my_permissions() ? 'ceo:payroll:write'
  ) then
    raise exception using
      errcode = '42501',
      message = 'AI insights: payroll summary requires the admin, CEO or payroll token.';
  end if;

  -- payroll_runs.period is a text period label whose first four characters
  -- are the year (e.g. '2026-01' / '2026'). No employee identity columns
  -- are selected anywhere below.
  select jsonb_build_object(
    'year',            p_year,
    'runs',            count(distinct pl.run_id),
    'headcount',       count(distinct pl.employee_id),
    'payslip_lines',   count(*),
    'gross_total',     coalesce(sum(pl.gross), 0),
    'paye_total',      coalesce(sum(pl.paye), 0),
    'ssnit_employee_total', coalesce(sum(pl.ssnit_employee), 0),
    'ssnit_employer_total', coalesce(sum(pl.ssnit_employer), 0),
    'loan_deduction_total', coalesce(sum(pl.loan_deduction), 0),
    'net_total',       coalesce(sum(pl.net), 0),
    'gross_min',       min(pl.gross),
    'gross_max',       max(pl.gross),
    'anomalies', jsonb_build_object(
      'loan_deduction_exceeds_gross_lines',
        count(*) filter (where coalesce(pl.loan_deduction, 0) > coalesce(pl.gross, 0)),
      'negative_net_lines',
        count(*) filter (where coalesce(pl.net, 0) < 0)
    )
  )
  into v_out
  from payroll_lines pl
  join payroll_runs pr on pr.id = pl.run_id
  where left(pr.period, 4) = p_year::text;

  return v_out;
end;
$fn$;

revoke all on function public.ai_payroll_summary(int) from public, anon;
grant execute on function public.ai_payroll_summary(int) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Anomaly scan — journal-level signals for the Audit Assistant module:
--    duplicate entry pairs (same date, description and amount), reversed
--    entries, exact round-amount entries and the largest month-over-month
--    swing in total debits. Read-only; entry_number/date/description only
--    (business data admins already see in the Journal panel).
-- ---------------------------------------------------------------------------
create or replace function public.ai_anomalies(
  p_start_date date,
  p_end_date date
)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $fn$
declare
  v_duplicates       jsonb;
  v_duplicate_count  int;
  v_reversed         int;
  v_round_count      int;
  v_round_sample     jsonb;
  v_month            record;
  v_prev_total       numeric := null;
  v_max_swing_month  text := null;
  v_max_swing_pct    numeric := null;
begin
  if not (
    my_permissions() ? 'all'
    or my_permissions() ? 'ceo:access'
  ) then
    raise exception using
      errcode = '42501',
      message = 'AI insights: requires the admin or CEO token.';
  end if;

  -- Duplicate pairs: same day, same normalized description, same total
  -- amount, different entries. Excludes intentionally zero-amount entries.
  with entry_totals as (
    select e.id, e.entry_number, e.date, e.description,
           coalesce(sum(l.debit), 0) as total
    from journal_entries e
    left join journal_lines l on l.entry_id = e.id
    where e.date between p_start_date and p_end_date
    group by e.id, e.entry_number, e.date, e.description
  ),
  grouped as (
    select date, lower(trim(coalesce(description, ''))) as descr,
           total, count(*) as n,
           jsonb_agg(entry_number order by entry_number) as entries
    from entry_totals
    where total <> 0
    group by date, lower(trim(coalesce(description, ''))), total
    having count(*) > 1
  )
  select
    coalesce(jsonb_agg(jsonb_build_object(
      'date', date, 'description', descr, 'total_amount', total,
      'entry_count', n, 'entry_numbers', entries)
      order by total desc, date) filter (where n > 1), '[]'::jsonb),
    coalesce(sum(n) filter (where n > 1), 0)
  into v_duplicates, v_duplicate_count
  from (select * from grouped order by total desc, date limit 20) g;

  -- Reversed entries raised in the period.
  select count(*) into v_reversed
  from journal_entries
  where reversed
    and date between p_start_date and p_end_date;

  -- Exact round amounts (multiples of 1000) — worth a human look, not proof.
  with entry_totals as (
    select e.id, e.entry_number, e.date, coalesce(sum(l.debit), 0) as total
    from journal_entries e
    left join journal_lines l on l.entry_id = e.id
    where e.date between p_start_date and p_end_date
    group by e.id, e.entry_number, e.date
  )
  select
    count(*) filter (where total <> 0 and total % 1000 = 0),
    coalesce(jsonb_agg(jsonb_build_object(
      'entry_number', entry_number, 'date', date, 'total_amount', total)
      order by total desc) filter (where total <> 0 and total % 1000 = 0), '[]'::jsonb)
  into v_round_count, v_round_sample
  from (select * from entry_totals order by total desc limit 100) t;

  -- Largest month-over-month swing in total debits (uses the existing
  -- journal summary RPC; percentage vs the previous month).
  for v_month in
    select group_key, total_debit
    from get_journal_summary(
      p_start_date => p_start_date,
      p_end_date   => p_end_date,
      p_group_by   => 'month'
    )
    order by group_key
  loop
    if v_prev_total is not null and v_prev_total > 0 then
      declare
        v_pct numeric := abs(v_month.total_debit - v_prev_total) / v_prev_total * 100;
      begin
        if v_max_swing_pct is null or v_pct > v_max_swing_pct then
          v_max_swing_pct   := v_pct;
          v_max_swing_month := v_month.group_key;
        end if;
      end;
    end if;
    v_prev_total := v_month.total_debit;
  end loop;

  return jsonb_build_object(
    'period', jsonb_build_object('start', p_start_date, 'end', p_end_date),
    'duplicate_pairs', v_duplicates,
    'duplicate_entry_count', v_duplicate_count,
    'reversed_entries', v_reversed,
    'round_amount_entries', v_round_count,
    'round_amount_sample', v_round_sample,
    'largest_monthly_debit_swing', jsonb_build_object(
      'month', v_max_swing_month,
      'pct_vs_previous', v_max_swing_pct
    ),
    'note', 'Signals only — every item above needs human review before any action.'
  );
end;
$fn$;

revoke all on function public.ai_anomalies(date, date) from public, anon;
grant execute on function public.ai_anomalies(date, date) to authenticated;
