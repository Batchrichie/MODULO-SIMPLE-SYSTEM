-- ===========================================================================
-- Portal data isolation: payroll & employee row-level security
-- ===========================================================================
--
-- Follow-up to 20261224000000_portal_field_ops_baseline.sql and the portal
-- audit (docs/PORTAL_AUDIT_2026-12-24.md, "Recommended next steps" #2):
--
--   loadPortalState() ships EVERY employee's payroll lines to every portal
--   user's browser and filters client-side. Anyone with portal access could
--   read all salaries from the network tab. This migration moves that
--   boundary into the database:
--
--     1. employees        — portal users read only their own row; roster-wide
--                           reads go only to the tokens whose UI actually
--                           displays other employees (all, ceo:access,
--                           loans:approve, projects:view); roster writes stay
--                           with admins/CEO.
--     2. payroll_lines    — portal users read only their own pay rows; writes
--                           stay with payroll admins (all / ceo:access /
--                           ceo:payroll:write).
--     3. payroll_runs     — run metadata (period, entry number, posted_at)
--                           is readable by any authenticated user — it is
--                           needed to label payslips and loan repayment
--                           references and contains no amounts; writes stay
--                           admin-only.
--     4. loans/loan_repayments — non-admin approvers (loans:approve,
--                           ceo:loans:write) can read the loan book through
--                           LoansPanel, which the baseline own-only policies
--                           rendered empty. Additive: the baseline own-row
--                           policies stay in place.
--     5. my_employee_id() — called by 20260920230000 (frontend/backend
--                           contract) but defined in no migration; created
--                           only when the live DB lacks it so a fresh
--                           environment can replay the whole folder.
--
-- After this migration, "My Payslips" / "My Statement" receive only the
-- signed-in employee's rows from the server — no client-side filtering is
-- required for privacy, and no token grants access to another employee's
-- pay data.
--
-- Safe to re-run: every policy is created only when no policy of the same
-- name exists, RLS is only ever ENABLED, and nothing existing is dropped.
-- Apply with the Supabase SQL editor or `supabase db push`, then smoke-test:
--   - a portal user (payroll:self) still sees own payslips/statement
--   - a loans:approve non-admin sees the loan book in LoansPanel
--   - admin Employees/Payroll panels still load and save
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. RLS on (no-op when already enabled)
-- ---------------------------------------------------------------------------
alter table public.employees     enable row level security;
alter table public.payroll_runs  enable row level security;
alter table public.payroll_lines enable row level security;

-- ---------------------------------------------------------------------------
-- 2. employees
-- ---------------------------------------------------------------------------
do $$
begin
  -- Admins and CEO manage the full roster (read + write).
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'employees'
      and policyname = 'employees_admin_all'
  ) then
    create policy employees_admin_all on public.employees for all to authenticated
      using (
        my_permissions() ? 'all'
        or my_permissions() ? 'ceo:access'
        or my_permissions() ? 'ceo:employees:write'
      )
      with check (
        my_permissions() ? 'all'
        or my_permissions() ? 'ceo:access'
        or my_permissions() ? 'ceo:employees:write'
      );
    raise notice 'employees_admin_all installed';
  end if;

  -- Every authenticated user may read their own employee row
  -- (profile bootstrap, My Payslips, My Statement).
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'employees'
      and policyname = 'employees_select_own'
  ) then
    create policy employees_select_own on public.employees for select to authenticated
      using (auth_user_id = auth.uid());
    raise notice 'employees_select_own installed';
  end if;

  -- Roster reads for the non-admin tokens whose UI shows other employees:
  -- LoansPanel (loan book with names) and ProjectsPanel (assignments).
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'employees'
      and policyname = 'employees_select_roster'
  ) then
    create policy employees_select_roster on public.employees for select to authenticated
      using (
        my_permissions() ? 'loans:approve'
        or my_permissions() ? 'projects:view'
      );
    raise notice 'employees_select_roster installed';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 3. payroll_runs
-- ---------------------------------------------------------------------------
do $$
begin
  -- Run metadata is non-sensitive (period / entry number / posted_at) and is
  -- required to label own payslips and loan repayment references.
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'payroll_runs'
      and policyname = 'payroll_runs_select_authenticated'
  ) then
    create policy payroll_runs_select_authenticated on public.payroll_runs
      for select to authenticated using (true);
    raise notice 'payroll_runs_select_authenticated installed';
  end if;

  -- Writes: payroll admins only.
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'payroll_runs'
      and policyname = 'payroll_runs_admin_all'
  ) then
    create policy payroll_runs_admin_all on public.payroll_runs for all to authenticated
      using (
        my_permissions() ? 'all'
        or my_permissions() ? 'ceo:access'
        or my_permissions() ? 'ceo:payroll:write'
      )
      with check (
        my_permissions() ? 'all'
        or my_permissions() ? 'ceo:access'
        or my_permissions() ? 'ceo:payroll:write'
      );
    raise notice 'payroll_runs_admin_all installed';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 4. payroll_lines — the actual salary amounts
-- ---------------------------------------------------------------------------
do $$
begin
  -- Writes: payroll admins only.
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'payroll_lines'
      and policyname = 'payroll_lines_admin_all'
  ) then
    create policy payroll_lines_admin_all on public.payroll_lines for all to authenticated
      using (
        my_permissions() ? 'all'
        or my_permissions() ? 'ceo:access'
        or my_permissions() ? 'ceo:payroll:write'
      )
      with check (
        my_permissions() ? 'all'
        or my_permissions() ? 'ceo:access'
        or my_permissions() ? 'ceo:payroll:write'
      );
    raise notice 'payroll_lines_admin_all installed';
  end if;

  -- Reads: only the pay rows that belong to the signed-in employee.
  -- (The employees subquery is itself RLS-scoped; every caller who can see
  -- an employees row under the policies above resolves it correctly.)
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'payroll_lines'
      and policyname = 'payroll_lines_select_own'
  ) then
    create policy payroll_lines_select_own on public.payroll_lines for select to authenticated
      using (
        exists (
          select 1 from public.employees e
          where e.id = payroll_lines.employee_id
            and e.auth_user_id = auth.uid()
        )
      );
    raise notice 'payroll_lines_select_own installed';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 5. loans / loan_repayments — allow non-admin approvers to read the book
--    (additive to the baseline own-row policies from the previous migration)
-- ---------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.loans') is not null
     and not exists (
       select 1 from pg_policies
       where schemaname = 'public' and tablename = 'loans'
         and policyname = 'loans_approver_select'
     ) then
    create policy loans_approver_select on public.loans for select to authenticated
      using (
        my_permissions() ? 'loans:approve'
        or my_permissions() ? 'ceo:loans:write'
      );
    raise notice 'loans_approver_select installed';
  end if;

  if to_regclass('public.loan_repayments') is not null
     and not exists (
       select 1 from pg_policies
       where schemaname = 'public' and tablename = 'loan_repayments'
         and policyname = 'loan_repayments_approver_select'
     ) then
    create policy loan_repayments_approver_select on public.loan_repayments for select to authenticated
      using (
        exists (
          select 1 from public.loans l
          where l.id = loan_repayments.loan_id
            and (
              my_permissions() ? 'loans:approve'
              or my_permissions() ? 'ceo:loans:write'
            )
        )
      );
    raise notice 'loan_repayments_approver_select installed';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 6. my_employee_id() — defined only when absent.
--    Referenced by 20260920230000_frontend_backend_contract_compatibility.sql
--    (bills.posted_by) and by the frontend, but never created in-repo.
-- ---------------------------------------------------------------------------
do $mig$
begin
  if not exists (
    select 1 from pg_proc
    where proname = 'my_employee_id' and pronamespace = 'public'::regnamespace
  ) then
    execute $fn$
      create function public.my_employee_id() returns uuid
      language sql stable security definer
      set search_path to 'public', 'pg_temp'
      as $body$
        select e.id
        from public.employees e
        where e.auth_user_id = auth.uid()
        limit 1
      $body$;
    $fn$;
    raise notice 'public.my_employee_id() created';
  end if;
end $mig$;

grant execute on function public.my_employee_id() to authenticated;
