-- ===========================================================================
-- Portal field-ops baseline (idempotent guardrails)
-- ===========================================================================
--
-- The PM / field-ops portal (My Projects, Milestones, Site Reports, Issues,
-- Media Library) depends on tables, a storage bucket and RLS policies that
-- were configured directly in the live Supabase dashboard and are NOT tracked
-- in this repo. This migration makes the portal's data layer reproducible and
-- self-healing without disturbing anything already configured:
--
--   1. Tables matching src/supabase/fieldOps.ts — created only when missing.
--   2. Missing columns added with IF NOT EXISTS (additive, never destructive).
--   3. RLS enabled where disabled (tightening only).
--   4. Baseline policies added ONLY where a table has ZERO policies — the
--      "RLS enabled, no policies" state that silently makes every portal
--      query return empty. Named portal_baseline_* so they can be found and
--      replaced with tighter per-token policies later.
--   5. project-media storage bucket + baseline storage policies (guarded).
--   6. my_permissions() — referenced by three existing migrations but defined
--      in none of them; created only when the live DB does not already have it.
--   7. EXECUTE grants swept for the loan RPCs the portal calls.
--
-- Safe to run repeatedly against the live database: every statement is
-- guarded, and nothing existing is dropped or replaced.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. Portal tables (contract: src/supabase/fieldOps.ts)
-- ---------------------------------------------------------------------------
create table if not exists public.project_assignments (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  employee_id uuid not null,
  role_on_project text not null default 'Worker',
  created_at timestamptz not null default now(),
  unique (project_id, employee_id)
);

create table if not exists public.project_milestones (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  name text not null,
  stage_order integer not null default 1,
  status text not null default 'pending',
  confirmed_at timestamptz,
  confirmed_by uuid,
  notes text,
  created_at timestamptz not null default now(),
  unique (project_id, stage_order)
);

create table if not exists public.site_reports (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  report_date date not null default current_date,
  weather text,
  workers_present integer,
  notes text,
  created_by uuid,
  created_at timestamptz not null default now()
);

create table if not exists public.project_issues (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  title text not null,
  description text,
  priority text not null default 'medium',
  status text not null default 'open',
  created_by uuid,
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  constraint project_issues_priority_check check (priority in ('low','medium','high','critical')),
  constraint project_issues_status_check check (status in ('open','in_progress','resolved'))
);

create table if not exists public.project_media (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  storage_path text not null,
  file_name text not null,
  uploaded_by uuid,
  created_at timestamptz not null default now()
);

-- Columns the frontend writes/reads; additive if a hand-created table lacks them.
alter table public.project_milestones add column if not exists confirmed_at timestamptz;
alter table public.project_milestones add column if not exists confirmed_by uuid;
alter table public.project_milestones add column if not exists notes text;
alter table public.project_issues    add column if not exists resolved_at timestamptz;
alter table public.site_reports      add column if not exists workers_present integer;
alter table public.site_reports      add column if not exists weather text;
alter table public.employees         add column if not exists portal_access boolean default false;
alter table public.employees         add column if not exists auth_user_id uuid;
alter table public.employees         add column if not exists onboarding_status text default 'not_invited';
alter table public.positions         add column if not exists permissions text[] default '{}';

-- ---------------------------------------------------------------------------
-- 2. Indexes the portal queries rely on
-- ---------------------------------------------------------------------------
create index if not exists idx_project_assignments_employee on public.project_assignments (employee_id);
create index if not exists idx_project_assignments_project  on public.project_assignments (project_id);
create index if not exists idx_project_milestones_project   on public.project_milestones (project_id, stage_order);
create index if not exists idx_site_reports_project         on public.site_reports (project_id, report_date);
create index if not exists idx_project_issues_project       on public.project_issues (project_id, created_at);
create index if not exists idx_project_media_project        on public.project_media (project_id, created_at);
create index if not exists idx_employees_auth_user          on public.employees (auth_user_id);

-- ---------------------------------------------------------------------------
-- 3. RLS + baseline policies for the field-ops tables
--
-- Policy shape (matches the app's assumption "any authenticated member can
-- collaborate on field ops"): authenticated users get full access, anon gets
-- nothing. Only installed when the table has ZERO policies, so existing
-- production policies are never duplicated or weakened.
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array[
    'project_assignments', 'project_milestones', 'site_reports',
    'project_issues', 'project_media'
  ] loop
    execute format('alter table public.%I enable row level security', t);

    if not exists (
      select 1 from pg_policies
      where schemaname = 'public' and tablename = t
    ) then
      execute format(
        'create policy portal_baseline_select on public.%I for select to authenticated using (true)', t);
      execute format(
        'create policy portal_baseline_insert on public.%I for insert to authenticated with check (true)', t);
      execute format(
        'create policy portal_baseline_update on public.%I for update to authenticated using (true) with check (true)', t);
      execute format(
        'create policy portal_baseline_delete on public.%I for delete to authenticated using (true)', t);
      raise notice 'portal_baseline_* policies installed on public.%', t;
    end if;
  end loop;
end $$;

-- Loans: portal users must see their own loans and repayments ("My Loans"
-- portal). Installed only when the table exists and has zero policies.
do $$
begin
  if to_regclass('public.loans') is not null
     and not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'loans') then
    execute 'alter table public.loans enable row level security';
    execute 'create policy portal_baseline_select_own_loans on public.loans for select to authenticated using (
      exists (
        select 1 from public.employees e
        where e.id = loans.employee_id and e.auth_user_id = auth.uid()
      )
      or my_permissions() ? ''all''
    )';
    raise notice 'portal_baseline_select_own_loans installed on public.loans';
  end if;

  if to_regclass('public.loan_repayments') is not null
     and not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'loan_repayments') then
    execute 'alter table public.loan_repayments enable row level security';
    execute 'create policy portal_baseline_select_own_loan_repayments on public.loan_repayments for select to authenticated using (
      exists (
        select 1
        from public.loans l
        join public.employees e on e.id = l.employee_id
        where l.id = loan_repayments.loan_id
          and (e.auth_user_id = auth.uid() or my_permissions() ? ''all'')
      )
    )';
    raise notice 'portal_baseline_select_own_loan_repayments installed on public.loan_repayments';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 4. Storage: project-media bucket + baseline object policies
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public)
values ('project-media', 'project-media', false)
on conflict (id) do nothing;

do $$
begin
  -- Install only when the bucket has no policies at all and none of ours
  -- already exist. If production already has storage policies, this is a no-op
  -- and they stay authoritative.
  if not exists (
    select 1 from pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and policy_name like 'portal_baseline_project_media%'
  )
  and not exists (
    select 1 from pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and coalesce(qual::text, '') || coalesce(with_check::text, '') like '%project-media%'
  ) then
    create policy portal_baseline_project_media_select
      on storage.objects for select to authenticated
      using (bucket_id = 'project-media');
    create policy portal_baseline_project_media_insert
      on storage.objects for insert to authenticated
      with check (bucket_id = 'project-media');
    create policy portal_baseline_project_media_update
      on storage.objects for update to authenticated
      using (bucket_id = 'project-media')
      with check (bucket_id = 'project-media');
    create policy portal_baseline_project_media_delete
      on storage.objects for delete to authenticated
      using (bucket_id = 'project-media');
    raise notice 'portal_baseline_project_media_* storage policies installed';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 5. my_permissions() — defined only when absent.
--    Referenced by 20260824_allow_invoice_sms_log_write.sql,
--    20260920230000_frontend_backend_contract_compatibility.sql and
--    20261201171300_create_employee_loan_rpc.sql, but never created in-repo.
--    Returns the logged-in user's position permission tokens as jsonb.
-- ---------------------------------------------------------------------------
do $mig$
begin
  if not exists (
    select 1 from pg_proc
    where proname = 'my_permissions' and pronamespace = 'public'::regnamespace
  ) then
    execute $fn$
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
    $fn$;
    raise notice 'public.my_permissions() created';
  end if;
end $mig$;

-- ---------------------------------------------------------------------------
-- 6. EXECUTE grants for the loan RPCs the portals call
-- ---------------------------------------------------------------------------
do $$
declare
  r record;
begin
  for r in
    select p.oid::regprocedure as fn
    from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.proname in ('request_loan', 'record_loan_repayment', 'approve_loan', 'create_employee_loan')
  loop
    execute format('grant execute on function %s to authenticated', r.fn);
  end loop;
end $$;
