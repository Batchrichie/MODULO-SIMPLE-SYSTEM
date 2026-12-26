-- ===========================================================================
-- TEST-ONLY local validation environment for 20261224150000_modulo_ai_insights.sql
-- (roles/auth stub + live-shape base schema + live-only reporting surface stubs + seed).
-- NEVER APPLY THIS FILE TO MODULO DEMO OR PRODUCTION. See ../README.md.
-- Generated from the four harness sections validated on PGlite (real PostgreSQL).
-- ===========================================================================

-- ####### section: harness/00_roles_and_auth.sql #######
-- ===========================================================================
-- TEST-ONLY environment bootstrap (never deployed).
-- Emulates the Supabase bits a bare PostgreSQL lacks: the anon/authenticated
-- roles and auth.uid(). auth.uid() is replaced by a stub reading the session
-- GUC app.test_auth_uid so the driver can impersonate test accounts.
-- On MODULO DEMO/production the REAL auth.uid() and roles exist already.
-- ===========================================================================

create role anon nologin;
create role authenticated nologin;
grant usage on schema public to anon, authenticated;

create schema if not exists auth;

create or replace function auth.uid() returns uuid
language sql stable
as $$
  select nullif(current_setting('app.test_auth_uid', true), '')::uuid
$$;

comment on function auth.uid() is 'TEST-ONLY stub: reads app.test_auth_uid GUC. Supabase provides the real one.';

-- ####### section: harness/01_base_schema.sql #######
-- ===========================================================================
-- TEST-ONLY base schema mirroring the LIVE MODULO database shape.
-- These tables pre-exist live (created outside this repo's migrations/).
-- Column shapes follow: run_payroll (20260819_*), get_profit_and_loss,
-- get_journal_summary, src/types.ts (JournalEntry: reversed / reversal_of /
-- project), project_assignments.project_id uuid (portal baseline), and the
-- payroll_lines.loan_deduction column the frontend payroll panels read.
-- ===========================================================================

create table public.positions (
  id          uuid primary key,
  name        text not null,
  permissions text[] not null default '{}'
);

create table public.employees (
  id               uuid primary key,
  name             text not null,
  base_salary      numeric not null default 0,
  active           boolean not null default true,
  exempt_paye      boolean not null default false,
  exempt_ssnit     boolean not null default false,
  position_id      uuid references public.positions(id),
  auth_user_id     uuid,
  portal_access    boolean default false,
  onboarding_status text default 'not_invited'
);

create table public.accounts (
  code            text primary key,
  name            text not null,
  type            text not null,   -- Asset | Contra-Asset | Liability | Equity | Income | Expense
  reporting_group text,
  normal          text,            -- 'Debit' | 'Credit'
  is_cash         boolean default false
);

create table public.journal_entries (
  id           text primary key,
  entry_number text not null,
  date         date not null,
  description  text,
  period       text,
  project      text,               -- live: text column holding the project uuid
  reversed     boolean not null default false,
  reversal_of  text
);

create table public.journal_lines (
  id           bigserial primary key,
  entry_id     text not null references public.journal_entries(id),
  account_code text not null references public.accounts(code),
  debit        numeric not null default 0,
  credit       numeric not null default 0
);

create table public.payroll_runs (
  id           text primary key,
  period       text not null,      -- 'YYYY-MM' (enforced by run_payroll live)
  entry_number text,
  posted_at    timestamptz default now()
);

create table public.payroll_lines (
  run_id               text references public.payroll_runs(id),
  employee_id          uuid not null,
  name                 text,       -- exists live; the AI RPC must NOT select it
  gross                numeric not null default 0,
  ssnit_employee       numeric not null default 0,
  ssnit_employer       numeric not null default 0,
  employee_ssnit_tier1 numeric not null default 0,
  employee_tier2       numeric not null default 0,
  paye                 numeric not null default 0,
  loan_deduction       numeric not null default 0,  -- live-only column (frontend PayrollLine.loanDeduction)
  net                  numeric not null default 0
);

create table public.projects (
  id                uuid primary key,
  name              text not null,
  status            text,
  recognition_method text,
  contract_value    numeric,
  estimated_cost    numeric
);

-- ####### section: harness/02_reporting_surface.sql #######
-- ===========================================================================
-- Reporting surface used by the AI insight RPCs.
--
--  * my_permissions() / my_employee_id(): VERBATIM definitions from
--    supabase/migrations/20261224000000_portal_field_ops_baseline.sql and
--    20261224120000_portal_payroll_employee_isolation.sql (created
--    "only when absent" there; present live on MODULO).
--  * vw_balance_sheet: live-only view. Stub mirrors the repo's own
--    get_balance_sheet() definition (20260819_gl_reports...) which the
--    FinancialsPanel/TrialBalanceRow contract (code, name, type, amount)
--    matches.
--  * get_project_poc(p_project text): live-only function. Stub returns the
--    ProjectPoc columns consumed by src/supabaseClient.ts / src/types.ts.
--    Parameter is TEXT, consistent with get_profit_and_loss(3-arg) which
--    filters `e.project = p_project` on the text journal column.
-- ===========================================================================

-- ---- verbatim from 20261224000000_portal_field_ops_baseline.sql -----------
create function public.my_permissions() returns jsonb
language sql stable security definer
set search_path to 'public', 'pg_temp'
as $body$
  select coalesce(
    (
      select to_jsonb(p.permissions)
      from public.employees e
      join public.positions p on p.id = e.position_id
      where e.auth_user_id = auth.uid()
      limit 1
    ),
    '[]'::jsonb
  );
$body$;

-- ---- verbatim from 20261224120000_portal_payroll_employee_isolation.sql ---
create function public.my_employee_id() returns uuid
language sql stable security definer
set search_path to 'public', 'pg_temp'
as $body$
  select e.id
  from public.employees e
  where e.auth_user_id = auth.uid()
  limit 1
$body$;

grant execute on function public.my_permissions() to authenticated;
grant execute on function public.my_employee_id() to authenticated;

-- ---- live-only: balance-sheet view consumed by the Financials panel --------
create view public.vw_balance_sheet as
  select a.code::text, a.name::text, a.type::text, a.reporting_group::text,
         case when a.normal = 'Debit'
              then coalesce(sum(l.debit), 0) - coalesce(sum(l.credit), 0)
              else coalesce(sum(l.credit), 0) - coalesce(sum(l.debit), 0)
         end as amount
  from public.accounts a
  left join public.journal_lines l on a.code = l.account_code
  where a.type in ('Asset', 'Contra-Asset', 'Liability', 'Equity')
  group by a.code, a.name, a.type, a.reporting_group, a.normal
  having coalesce(sum(l.debit), 0) <> 0 or coalesce(sum(l.credit), 0) <> 0;

-- ---- live-only: Percentage-of-Completion RPC consumed by Projects/Financials
create or replace function public.get_project_poc(p_project text)
returns table(
  project_id              text,
  project_name            text,
  recognition_method      text,
  poc_computable          boolean,
  poc_percent             numeric,
  contract_value          numeric,
  estimated_cost          numeric,
  actual_cost             numeric,
  remaining_cost          numeric,
  projected_margin        numeric,
  revenue_billed          numeric,
  revenue_recognized      numeric,
  gross_profit_recognized numeric,
  not_configured_reason   text
)
language plpgsql stable
set search_path to 'public', 'pg_temp'
as $fn$
declare
  v_pr public.projects%rowtype;
  v_cost numeric;
  v_billed numeric;
begin
  select * into v_pr from public.projects where id::text = p_project;
  if not found then
    raise exception 'Project % not found.', p_project;
  end if;

  select coalesce(sum(l.debit), 0)
    into v_cost
  from public.journal_lines l
  join public.journal_entries e on e.id = l.entry_id
  join public.accounts a on a.code = l.account_code
  where e.project = p_project and a.type = 'Expense';

  select coalesce(sum(l.credit), 0) - coalesce(sum(l.debit), 0)
    into v_billed
  from public.journal_lines l
  join public.journal_entries e on e.id = l.entry_id
  join public.accounts a on a.code = l.account_code
  where e.project = p_project and a.type = 'Income';

  return query select
    v_pr.id::text,
    v_pr.name,
    v_pr.recognition_method,
    (v_pr.contract_value is not null and v_pr.estimated_cost is not null and v_pr.estimated_cost <> 0),
    case when v_pr.contract_value is not null
          and v_pr.estimated_cost is not null
          and v_pr.estimated_cost <> 0
         then least(v_cost / v_pr.estimated_cost * 100, 100) end,
    v_pr.contract_value,
    v_pr.estimated_cost,
    v_cost,
    case when v_pr.estimated_cost is not null then v_pr.estimated_cost - v_cost end,
    case when v_pr.contract_value is not null and v_pr.estimated_cost is not null
         then v_pr.contract_value - v_pr.estimated_cost end,
    v_billed,
    case when v_pr.contract_value is not null
          and v_pr.estimated_cost is not null and v_pr.estimated_cost <> 0
         then v_pr.contract_value * least(v_cost / v_pr.estimated_cost, 1) end,
    case when v_pr.contract_value is not null
          and v_pr.estimated_cost is not null and v_pr.estimated_cost <> 0
         then v_pr.contract_value * least(v_cost / v_pr.estimated_cost, 1) - v_cost end,
    case when v_pr.contract_value is null or v_pr.estimated_cost is null
         then 'Contract value or estimated cost not configured.' end;
end;
$fn$;

grant execute on function public.get_project_poc(text) to authenticated;

-- ####### section: harness/03_seed.sql #######
-- ===========================================================================
-- TEST-ONLY seed. Engineered so every review requirement is observable:
--
--  * 151 journal entries in 2026 (110 fillers + 12 large round + 18 small
--    round + 2 duplicates + 1 reversed + 6 project + 2 opening) and 3 in 2025
--    -> period scoping + full-population coverage (>= 100 entries).
--  * 18 round-amount entries of exactly GHS 1,000 dated late 2026: they rank
--    BELOW the largest 100 entries by amount, so a count computed over a
--    "largest 100" cut would miss them. The fixed RPC must count 30.
--  * One deliberately UNBALANCED entry of GHS 8,900 (mirrors the live DEMO
--    balance-sheet discrepancy) -> the RPC must report raw figures, never
--    force balance.
--  * Payroll for 2025 + 2026 incl. one loan_deduction > gross line and one
--    negative-net line, plus employee names/ids that must NEVER appear in
--    the payroll AI payload.
--  * 3 projects (2 with POC inputs, 1 without) to exercise the 3-arg P&L
--    overload and get_project_poc passthrough.
-- ===========================================================================

-- ---- chart of accounts ----------------------------------------------------
insert into public.accounts (code, name, type, reporting_group, normal, is_cash) values
  ('1100', 'Bank',                    'Asset',        'Current Assets',      'Debit',  true),
  ('1250', 'Accumulated depreciation','Contra-Asset', 'Current Assets',      'Credit', false),
  ('2100', 'Payables',                'Liability',    'Current Liabilities', 'Credit', false),
  ('2130', 'Net salaries payable',    'Liability',    'Current Liabilities', 'Credit', false),
  ('2230', 'PAYE payable',            'Liability',    'Current Liabilities', 'Credit', false),
  ('3000', 'Share capital',           'Equity',       'Capital',             'Credit', false),
  ('3100', 'Retained earnings',       'Equity',       'Capital',             'Credit', false),
  ('4000', 'Sales',                   'Income',       'Revenue',             'Credit', false),
  ('4005', 'Other income',            'Income',       'Revenue',             'Credit', false),
  ('6100', 'Salaries expense',        'Expense',      'Operating Costs',     'Debit',  false),
  ('6200', 'Materials',               'Expense',      'Direct Costs',        'Debit',  false),
  ('6300', 'Admin expense',           'Expense',      'Operating Costs',     'Debit',  false);

-- ---- positions / employees / auth identity ---------------------------------
insert into public.positions (id, name, permissions) values
  ('aaaa1111-0000-4000-8000-000000000001', 'Admin',         '{all}'),
  ('aaaa1111-0000-4000-8000-000000000002', 'CEO',           '{ceo:access, ceo:payroll:write}'),
  ('aaaa1111-0000-4000-8000-000000000003', 'Field worker',  '{payroll:self}');

insert into public.employees (id, name, base_salary, active, position_id, auth_user_id) values
  ('bbbb1111-0000-4000-8000-000000000001', 'Admin Person',  8000,  true,
   'aaaa1111-0000-4000-8000-000000000001', 'aaaa2222-0000-4000-8000-000000000001'),
  ('bbbb1111-0000-4000-8000-000000000002', 'Chief Officer', 12000, true,
   'aaaa1111-0000-4000-8000-000000000002', 'aaaa2222-0000-4000-8000-000000000002'),
  ('bbbb1111-0000-4000-8000-000000000003', 'Portal User',   3000,  true,
   'aaaa1111-0000-4000-8000-000000000003', 'aaaa2222-0000-4000-8000-000000000003'),
  ('bbbb1111-0000-4000-8000-000000000004', 'Ex Employee',   5000,  false, null, null);

-- ---- projects ---------------------------------------------------------------
insert into public.projects (id, name, status, recognition_method, contract_value, estimated_cost) values
  ('11111111-1111-4111-8111-111111111111', 'Road A',   'Active', 'poc', 100000, 70000),
  ('22222222-2222-4222-8222-222222222222', 'Bridge B', 'Active', 'poc',  50000, 40000),
  ('33333333-3333-4333-8333-333333333333', 'School C', 'Planned', null,  null,  null);

-- ---- opening balances (balanced) --------------------------------------------
insert into public.journal_entries (id, entry_number, date, description) values
  ('JE-OPEN-2026', 'JE-OPEN-2026', date '2026-01-01', 'Opening balances 2026');
insert into public.journal_lines (entry_id, account_code, debit, credit) values
  ('JE-OPEN-2026', '1100', 61600, 0),
  ('JE-OPEN-2026', '3100', 0, 50000),
  ('JE-OPEN-2026', '3000', 0, 11100),
  ('JE-OPEN-2026', '1250', 0, 500);

-- ---- deliberately unbalanced legacy entry: the DEMO-style discrepancy -------
insert into public.journal_entries (id, entry_number, date, description) values
  ('JE-MIG-8900', 'JE-MIG-8900', date '2026-01-05', 'Legacy migration difference (unbalanced)');
insert into public.journal_lines (entry_id, account_code, debit, credit) values
  ('JE-MIG-8900', '1100', 8900, 0);

-- ---- 110 filler entries (non-round amounts 2007..2777) ----------------------
insert into public.journal_entries (id, entry_number, date, description)
select 'JE-F-' || lpad(g::text, 4, '0'),
       'JE-F-' || lpad(g::text, 4, '0'),
       make_date(2026, ((g - 1) % 12) + 1, ((g - 1) / 12) + 1),
       case when g % 2 = 0 then 'Filler revenue ' || g else 'Filler cost ' || g end
from generate_series(1, 110) g;

insert into public.journal_lines (entry_id, account_code, debit, credit)
select 'JE-F-' || lpad(g::text, 4, '0'), '1100', 2000 + 7 * g, 0
from generate_series(1, 110) g where g % 2 = 0;
insert into public.journal_lines (entry_id, account_code, debit, credit)
select 'JE-F-' || lpad(g::text, 4, '0'), '4000', 0, 2000 + 7 * g
from generate_series(1, 110) g where g % 2 = 0;
insert into public.journal_lines (entry_id, account_code, debit, credit)
select 'JE-F-' || lpad(g::text, 4, '0'), '6200', 2000 + 7 * g, 0
from generate_series(1, 110) g where g % 2 = 1;
insert into public.journal_lines (entry_id, account_code, debit, credit)
select 'JE-F-' || lpad(g::text, 4, '0'), '2100', 0, 2000 + 7 * g
from generate_series(1, 110) g where g % 2 = 1;

-- ---- 12 LARGE round amounts (31000..42000), Jan..Jun ------------------------
insert into public.journal_entries (id, entry_number, date, description)
select 'JE-R-L-' || lpad(k::text, 2, '0'),
       'JE-R-L-' || lpad(k::text, 2, '0'),
       make_date(2026, k, 20),
       'Large round purchase ' || k
from generate_series(1, 12) k;
insert into public.journal_lines (entry_id, account_code, debit, credit)
select 'JE-R-L-' || lpad(k::text, 2, '0'), '6300', 30000 + 1000 * k, 0
from generate_series(1, 12) k;
insert into public.journal_lines (entry_id, account_code, debit, credit)
select 'JE-R-L-' || lpad(k::text, 2, '0'), '1100', 0, 30000 + 1000 * k
from generate_series(1, 12) k;

-- ---- 18 SMALL round amounts (exactly 1000), Jul..Dec: outside any top-100 cut
insert into public.journal_entries (id, entry_number, date, description)
select 'JE-R-S-' || lpad(j::text, 2, '0'),
       'JE-R-S-' || lpad(j::text, 2, '0'),
       make_date(2026, 7 + ((j - 1) % 6), ((j - 1) / 6) + 1),
       'Small round purchase ' || j
from generate_series(1, 18) j;
insert into public.journal_lines (entry_id, account_code, debit, credit)
select 'JE-R-S-' || lpad(j::text, 2, '0'), '6300', 1000, 0
from generate_series(1, 18) j;
insert into public.journal_lines (entry_id, account_code, debit, credit)
select 'JE-R-S-' || lpad(j::text, 2, '0'), '1100', 0, 1000
from generate_series(1, 18) j;

-- ---- duplicate pair ----------------------------------------------------------
insert into public.journal_entries (id, entry_number, date, description) values
  ('JE-DUP-A', 'JE-DUP-A', date '2026-06-10', 'Bulk cement delivery'),
  ('JE-DUP-B', 'JE-DUP-B', date '2026-06-10', 'Bulk cement delivery');
insert into public.journal_lines (entry_id, account_code, debit, credit) values
  ('JE-DUP-A', '6200', 5500, 0), ('JE-DUP-A', '2100', 0, 5500),
  ('JE-DUP-B', '6200', 5500, 0), ('JE-DUP-B', '2100', 0, 5500);

-- ---- reversed entry -----------------------------------------------------------
insert into public.journal_entries (id, entry_number, date, description, reversed) values
  ('JE-REV-001', 'JE-REV-001', date '2026-03-15', 'Staff advance correction', true);
insert into public.journal_lines (entry_id, account_code, debit, credit) values
  ('JE-REV-001', '6300', 12345, 0), ('JE-REV-001', '1100', 0, 12345);

-- ---- project-tagged entries (uuid stored as text, matching live) --------------
insert into public.journal_entries (id, entry_number, date, description, project) values
  ('JE-P1-REV',   'JE-P1-REV',   date '2026-02-10', 'Road A progress billing', '11111111-1111-4111-8111-111111111111'),
  ('JE-P1-COST',  'JE-P1-COST',  date '2026-02-11', 'Road A materials',        '11111111-1111-4111-8111-111111111111'),
  ('JE-P1-ADMIN', 'JE-P1-ADMIN', date '2026-03-05', 'Road A site admin',       '11111111-1111-4111-8111-111111111111'),
  ('JE-P2-REV',   'JE-P2-REV',   date '2026-04-10', 'Bridge B progress billing', '22222222-2222-4222-8222-222222222222'),
  ('JE-P2-COST',  'JE-P2-COST',  date '2026-04-11', 'Bridge B materials',        '22222222-2222-4222-8222-222222222222'),
  ('JE-P3-COST',  'JE-P3-COST',  date '2026-05-10', 'School C materials',        '33333333-3333-4333-8333-333333333333');
insert into public.journal_lines (entry_id, account_code, debit, credit) values
  ('JE-P1-REV',   '1100', 60001, 0), ('JE-P1-REV',   '4000', 0, 60001),
  ('JE-P1-COST',  '6200', 45002, 0), ('JE-P1-COST',  '2100', 0, 45002),
  ('JE-P1-ADMIN', '6300', 1234,  0), ('JE-P1-ADMIN', '1100', 0, 1234),
  ('JE-P2-REV',   '1100', 20001, 0), ('JE-P2-REV',   '4000', 0, 20001),
  ('JE-P2-COST',  '6200', 15002, 0), ('JE-P2-COST',  '2100', 0, 15002),
  ('JE-P3-COST',  '6200', 50003, 0), ('JE-P3-COST',  '2100', 0, 50003);

-- ---- prior-year entries: must NOT leak into 2026 scans -------------------------
insert into public.journal_entries (id, entry_number, date, description) values
  ('JE-2025-A', 'JE-2025-A', date '2025-06-10', 'Prior year cost'),
  ('JE-2025-B', 'JE-2025-B', date '2025-07-10', 'Prior year revenue'),
  ('JE-2025-C', 'JE-2025-C', date '2025-08-10', 'Prior year admin');
insert into public.journal_lines (entry_id, account_code, debit, credit) values
  ('JE-2025-A', '6200', 3333, 0), ('JE-2025-A', '2100', 0, 3333),
  ('JE-2025-B', '1100', 4444, 0), ('JE-2025-B', '4000', 0, 4444),
  ('JE-2025-C', '6300', 5555, 0), ('JE-2025-C', '2100', 0, 5555);

-- ---- payroll runs --------------------------------------------------------------
insert into public.payroll_runs (id, period, entry_number) values
  ('RUN-2025-12', '2025-12', 'JE-PAY-2025-12'),
  ('RUN-2026-01', '2026-01', 'JE-PAY-2026-01'),
  ('RUN-2026-02', '2026-02', 'JE-PAY-2026-02');

insert into public.payroll_lines
  (run_id, employee_id, name, gross, ssnit_employee, ssnit_employer,
   employee_ssnit_tier1, employee_tier2, paye, loan_deduction, net) values
  ('RUN-2025-12', 'bbbb1111-0000-4000-8000-000000000003', 'Portal User',  3000, 165, 390, 15, 150, 200, 0,    2635),
  ('RUN-2025-12', 'bbbb1111-0000-4000-8000-000000000004', 'Ex Employee',  5000, 275, 650, 25, 250, 400, 0,    4325),
  ('RUN-2026-01', 'bbbb1111-0000-4000-8000-000000000001', 'Admin Person', 8000, 440, 1040, 40, 400, 800,  0,    6760),
  ('RUN-2026-01', 'bbbb1111-0000-4000-8000-000000000002', 'Chief Officer',12000, 660, 1560, 60, 600, 1500, 0,   9840),
  ('RUN-2026-01', 'bbbb1111-0000-4000-8000-000000000003', 'Portal User',  3000, 165, 390, 15, 150, 200, 4000, 2635),
  ('RUN-2026-02', 'bbbb1111-0000-4000-8000-000000000001', 'Admin Person', 8000, 440, 1040, 40, 400, 800,  0,    6760),
  ('RUN-2026-02', 'bbbb1111-0000-4000-8000-000000000002', 'Chief Officer',12000, 660, 1560, 60, 600, 1500, 0,   9840),
  ('RUN-2026-02', 'bbbb1111-0000-4000-8000-000000000003', 'Portal User',  3000, 165, 390, 15, 150, 200, 0,     -50);
