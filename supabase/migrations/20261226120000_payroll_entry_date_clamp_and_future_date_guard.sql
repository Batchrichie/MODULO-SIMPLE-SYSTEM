-- ===========================================================================
-- 20261226120000_payroll_entry_date_clamp_and_future_date_guard.sql
-- REVIEW DRAFT — DO NOT APPLY TO MODULO DEMO OR PRODUCTION UNTIL THE
-- RELEASE OWNER APPROVES THE REVIEWED MIGRATION.
-- ===========================================================================
--
-- Fixes the root cause of the future-dated payroll journal entry
-- (JE-PAY-2026-12, dated 2026-12-28 while the server date was 2026-12-26):
-- public.run_payroll(p_period text) hard-codes the effective date as the
-- 28th of the payroll month, so any run before the 28th posts a
-- future-dated entry by construction.
--
-- Scope (release owner's corrections, 2026-12-26):
--   C1  Patch the ACTUAL live run_payroll — the live function has drifted
--       beyond every migration in this repository (it carries a live
--       permission check, assert_period_open_by_code, loan deductions and
--       repayments, loan balance updates, allowance handling and current
--       pension calculations, none of which exist in any committed
--       migration). It must NEVER be replaced by a simplified rebuild.
--   C2  A trigger backstop — NOT a CHECK constraint — so no write path can
--       create a future-dated journal entry. It must coexist with the
--       already-active z_enforce_journal_entry_period trigger.
--   NOT in scope: the migration-history repair (Kit #2 Section A — CLI
--       repair route; always applied separately), C3/C4/C5 drafts, and any
--       change to journal or payroll records.
--
-- HOW C1 WORKS (deliberate design — please review this first):
--   The exact live definition exists only in the target database. Embedding
--   any body in this file would (a) risk clobbering live-only controls and
--   (b) later overwrite production's own drifted copy with DEMO's variant.
--   Therefore Part 1 captures pg_get_functiondef('public.run_payroll(text)')
--   AT APPLY TIME — the exact live definition, verbatim — and applies
--   exactly two surgical edits:
--     Edit 1: wrap every hardcoded effective-date expression
--             (p_period||'-28')::date  →  least((p_period||'-28')::date, current_date)
--             (effective date = earlier of the payroll month's 28th and the
--             current server date; every occurrence is wrapped, so the
--             journal entry date and any other use of the expression are
--             clamped together)
--     Edit 2: inject, immediately after the first standalone BEGIN:
--             a guard that rejects payroll periods that have not started
--             ((p_period||'-01')::date > current_date → exception)
--   Everything else passes through byte-for-byte, including the period_id
--   assignment, permission check, assert_period_open_by_code, loans,
--   allowances, pension calculations, function attributes (SECURITY,
--   search_path, language) and existing privileges.
--   The patch fails CLOSED: if the live definition does not match the
--   expected anchors, or any expected live control is missing after the
--   edit, the migration aborts and nothing is changed. A manual fallback
--   (Part 1M, comments only) is provided for that case.
--
-- PREREQUISITE (mandatory, before applying anywhere):
--   Save the live definition snapshot — it is the only rollback path for
--   Part 1, because the pre-patch live body is not in git:
--       \o run_payroll_before_20261226.sql
--       select pg_get_functiondef('public.run_payroll(text)'::regprocedure);
--       \o
--   Keep this file with the change record for the environment.
--
-- EXECUTION-ORDER ANALYSIS FOR C2 (owner's correction #3):
--   The live journal_entries table already carries period_id and the active
--   trigger z_enforce_journal_entry_period (20261008100842) on
--   BEFORE INSERT OR UPDATE OF date, period, period_id. That trigger
--   rejects entries whose date falls outside an OPEN period or whose
--   period_id/period code do not match the date — but it does NOT reject a
--   future date inside the currently OPEN period, which is exactly the gap
--   that produced the incident.
--   PostgreSQL fires BEFORE row triggers for the same event in trigger-name
--   order: 'z_enforce_journal_entry_period' sorts before
--   'z_reject_future_dated_journal_entry' (e < r), so period enforcement
--   keeps firing first and the new invariant fires second. Both are
--   rejections, so the order only chooses which error message a
--   doubly-invalid row gets; the invariant itself is independent of the
--   period trigger and needs no data from it. Naming deliberately keeps the
--   z_ prefix convention of 20261008100842 and this ordering.
--
-- ROLLBACK:
--   Part 2: drop trigger + trigger function (see PART 4).
--   Part 1: re-apply the saved B0 snapshot (template in PART 4). Migrations
--   run inside a transaction, so any aborted run leaves the database
--   untouched; a completed run is reverted only via the snapshot.
--
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- PART 1 — C1: patch the exact live run_payroll definition in place
-- ---------------------------------------------------------------------------
do $pcr$
declare
  v_fn_oid      oid;
  v_old         text;   -- exact live definition (captured, verbatim)
  v_new         text;   -- patched definition
  v_check       text;
  v_occ         int;
  v_begins      int;
  v_has_guard   boolean;
  v_has_clamp   boolean;
  v_expr_rx     constant text :=
                  '\(\s*p_period\s*\|\|\s*''-28''\s*\)::date';
  v_wrapped     constant text :=
                  'least((p_period||''-28'')::date, current_date)';
  v_guard_rx    constant text := '(?m)^\s*BEGIN\y';
  v_guard_text  text;
  v_secdef_old  bool;
  v_cfg_old     text[];
begin
  ---------------------------------------------------------------- preflight
  v_fn_oid := to_regprocedure('public.run_payroll(text)');
  if v_fn_oid is null then
    raise exception 'PCR-ABORT: public.run_payroll(text) does not exist on this database. Nothing was changed. If the live function has a different signature, stop and review manually.';
  end if;

  select prosecdef, proconfig into v_secdef_old, v_cfg_old
  from pg_proc where oid = v_fn_oid;

  -- 1. Capture the EXACT live definition. This is the required starting
  --    point per the release owner's correction #2; no rebuild, no summary.
  v_old := pg_get_functiondef(v_fn_oid);
  if v_old is null or length(v_old) = 0 then
    raise exception 'PCR-ABORT: pg_get_functiondef returned no definition for public.run_payroll(text). Nothing was changed.';
  end if;

  -- Idempotency: a re-run on an already-patched environment skips Part 1.
  v_has_guard := position('PCR-GUARD-NOT-STARTED' in v_old) > 0;
  v_has_clamp := position('least((p_period||''-28'')::date, current_date)' in v_old) > 0;
  if v_has_guard and v_has_clamp then
    raise notice 'PCR-SKIP: run_payroll already carries both edits; Part 1 skipped (idempotent re-run).';
  elsif v_has_guard or v_has_clamp then
    raise exception 'PCR-ABORT: partial application state (guard=%, clamp=%). Nothing was changed; investigate before re-applying.', v_has_guard, v_has_clamp;
  else
  -- Fail closed unless the captured definition carries the live-only
  -- controls the release owner verified (correction #1). A missing token
  -- means we are looking at a stale or wrong object — never patch it.
  if position('assert_period_open_by_code' in v_old) = 0 then
    raise exception 'PCR-ABORT: captured run_payroll does not reference assert_period_open_by_code; this is not the drifted live function the release owner verified. Nothing was changed. Save the B0 snapshot and review manually.';
  end if;
  if position(lower('loan') in lower(v_old)) = 0
     or position(lower('allowance') in lower(v_old)) = 0
     or position(lower('pension') in lower(v_old)) = 0
     or position(lower('paye') in lower(v_old)) = 0 then
    raise exception 'PCR-ABORT: captured run_payroll is missing one of the expected live-only controls (loan / allowance / pension / paye). Nothing was changed. Save the B0 snapshot and review manually.';
  end if;

  -- 2. Locate the hardcoded effective-date expression (whitespace-tolerant).
  select count(*) into v_occ
  from regexp_matches(v_old, v_expr_rx, 'g');
  if v_occ = 0 then
    raise exception 'PCR-ABORT: the hardcoded effective-date expression (p_period||''-28'')::date was not found in the live definition (% occurrences). The live function computes the date differently than assumed. Nothing was changed. Save the B0 snapshot, review it, and use the manual path (Part 1M).', v_occ;
  end if;

  ------------------------------------------------------------- edit 1 of 2
  -- Effective date = earlier of the payroll month's 28th and the current
  -- server date. Wrap EVERY occurrence so every use of the expression is
  -- clamped consistently (the journal entry date and any derived date).
  v_new := regexp_replace(v_old, v_expr_rx, v_wrapped, 'g');

  ------------------------------------------------------------- edit 2 of 2
  -- Inject the not-started-period guard as the first statement of the main
  -- body: it runs before the live permission check, before
  -- assert_period_open_by_code, and before any write.
  v_guard_text :=
      'BEGIN' || chr(10)
    || '    /* PCR-GUARD-NOT-STARTED (migration 20261226120000): reject payroll periods that have not started */' || chr(10)
    || '    if (p_period || ''-01'')::date > current_date then' || chr(10)
    || '        raise exception ''Payroll period % has not started yet. Payroll cannot be run for a period that begins in the future.'', p_period;' || chr(10)
    || '    end if;';

  select count(*) into v_begins
  from regexp_matches(v_new, v_guard_rx, 'g');
  if v_begins = 0 then
    raise exception 'PCR-ABORT: could not locate a standalone BEGIN in the live function body. Nothing was changed. Save the B0 snapshot and use the manual path (Part 1M).';
  end if;
  -- Replace only the FIRST match (the main body BEGIN); nested BEGINs, if
  -- any, come later and must not receive the guard.
  v_new := regexp_replace(v_new, v_guard_rx, v_guard_text);

  ------------------------------------------------------------ verification
  -- Structural invariants on the patched text before it is installed.
  if position(v_wrapped in v_new) = 0 then
    raise exception 'PCR-ABORT (verify): the date clamp is missing from the patched definition. Nothing was committed.';
  end if;
  if position('PCR-GUARD-NOT-STARTED' in v_new) = 0 then
    raise exception 'PCR-ABORT (verify): the not-started guard is missing from the patched definition. Nothing was committed.';
  end if;
  -- Every live control must have survived the edit, byte-for-byte elsewhere.
  if position('assert_period_open_by_code' in v_new) = 0
     or position(lower('loan') in lower(v_new)) = 0
     or position(lower('allowance') in lower(v_new)) = 0
     or position(lower('pension') in lower(v_new)) = 0
     or position(lower('paye') in lower(v_new)) = 0 then
    raise exception 'PCR-ABORT (verify): a live-only control was lost during the patch. Nothing was committed.';
  end if;
  -- The patched definition must carry the same security attributes. Header
  -- attributes precede the body, so their positions are unchanged by the
  -- two body edits.
  if position('SECURITY DEFINER' in upper(v_old)) <> position('SECURITY DEFINER' in upper(v_new)) then
    raise exception 'PCR-ABORT (verify): SECURITY attribute position changed unexpectedly. Nothing was committed.';
  end if;

  ------------------------------------------------------------------ install
  execute v_new;
  end if;  -- end of the patch branch (skipped on idempotent re-run)

  -- Post-install re-read: the stored definition must contain both edits and
  -- must have kept its security attributes.
  v_check := pg_get_functiondef(v_fn_oid);
  if position(v_wrapped in v_check) = 0 or position('PCR-GUARD-NOT-STARTED' in v_check) = 0 then
    raise exception 'PCR-ABORT (post-install): the stored run_payroll does not carry both edits. The transaction aborts; nothing is committed.';
  end if;
  if exists (
    select 1 from pg_proc
    where oid = v_fn_oid
      and (prosecdef is distinct from v_secdef_old or proconfig is distinct from v_cfg_old)
  ) then
    raise exception 'PCR-ABORT (post-install): run_payroll security attributes changed during the patch. The transaction aborts; nothing is committed.';
  end if;

  raise notice 'PCR-OK: run_payroll carries both edits (guard PCR-GUARD-NOT-STARTED present; effective-date expression(s) wrapped in least(..., current_date)). Live-only controls verified present.';
  raise notice 'PCR-NOTE: diff the saved B0 snapshot against pg_get_functiondef(''public.run_payroll(text)'') to confirm the only two edits; functional probes are in supabase/tests/20261226120000_payroll_date_guard_demo_test_plan.md, not in this migration.';
end
$pcr$;

-- ---------------------------------------------------------------------------
-- PART 1M — MANUAL FALLBACK (comments only; nothing executes here)
--
-- Use ONLY if Part 1 aborted with PCR-ABORT and the release owner decides
-- not to re-anchor the automated patch. Steps:
--   1. Save the live definition:
--        select pg_get_functiondef('public.run_payroll(text)'::regprocedure);
--   2. Paste that output between the markers below (replace the placeholder
--      line), then apply exactly the two edits:
--        EDIT 1 — replace every (p_period||'-28')::date with
--                 least((p_period||'-28')::date, current_date)
--        EDIT 2 — immediately after the first standalone BEGIN of the body,
--                 insert the guard block shown in Part 1 (v_guard_text).
--   3. Change nothing else. Execute the pasted statement. Re-run the
--      verification queries at the bottom of this file.
--
-- [BEGIN PASTE — LIVE DEFINITION]
-- <paste the pg_get_functiondef output here>
-- [END PASTE]
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- PART 2 — C2: no future-dated journal entries through ANY write path
-- ---------------------------------------------------------------------------
create or replace function public.z_reject_future_dated_journal_entry_fn()
returns trigger
language plpgsql
set search_path = ''
as $fn$
begin
  if new."date" > current_date then
    raise exception
      'Future-dated journal entry rejected: entry date % is after the server date %. Future-dated journal entries are not allowed; payroll postings are clamped by run_payroll to the earlier of the payroll month''s 28th and today.',
      new."date", current_date
      using errcode = '23514';  -- check_violation: behaves like the CHECK-constraint idea it replaces
  end if;
  return new;
end;
$fn$;

drop trigger if exists z_reject_future_dated_journal_entry
  on public.journal_entries;

create trigger z_reject_future_dated_journal_entry
  before insert or update of date
  on public.journal_entries
  for each row
  execute function public.z_reject_future_dated_journal_entry_fn();

-- ---------------------------------------------------------------------------
-- PART 3 — post-apply structural verification (runs inside the migration)
-- ---------------------------------------------------------------------------
do $verify$
declare
  v_enabled_reject text;
  v_enabled_enforce text;
  v_fn_text text;
begin
  -- The execution-order analysis depends on the live period trigger; if it
  -- is missing or renamed, stop and redo the analysis (fail closed).
  select tgenabled into v_enabled_enforce
  from pg_trigger
  where tgrelid = 'public.journal_entries'::regclass
    and tgname = 'z_enforce_journal_entry_period'
    and not tgisinternal;
  if v_enabled_enforce is null then
    raise exception 'VERIFY-ABORT: z_enforce_journal_entry_period is not present on public.journal_entries. The execution-order analysis in this migration assumed it is active (release owner, 2026-12-26). Nothing is committed; investigate before re-applying.';
  end if;

  select tgenabled into v_enabled_reject
  from pg_trigger
  where tgrelid = 'public.journal_entries'::regclass
    and tgname = 'z_reject_future_dated_journal_entry'
    and not tgisinternal;
  if v_enabled_reject is null or v_enabled_reject = 'D' or v_enabled_reject = 'R' then
    raise exception 'VERIFY-ABORT: z_reject_future_dated_journal_entry is missing or disabled (tgenabled=%). Nothing is committed.', v_enabled_reject;
  end if;

  v_fn_text := pg_get_functiondef('public.run_payroll(text)'::regprocedure);
  if position('PCR-GUARD-NOT-STARTED' in v_fn_text) = 0
     or position('least((p_period||''-28'')::date, current_date)' in v_fn_text) = 0 then
    raise exception 'VERIFY-ABORT: the stored run_payroll is missing the guard or the date clamp. Nothing is committed.';
  end if;

  raise notice 'VERIFY-OK: z_enforce_journal_entry_period (tgenabled=%) fires before z_reject_future_dated_journal_entry (tgenabled=%) per trigger-name order; run_payroll carries both edits.', v_enabled_enforce, v_enabled_reject;
end
$verify$;

-- ---------------------------------------------------------------------------
-- PART 4 — ROLLBACK (comments only)
--
-- Part 2 (trigger) — revert with:
--   drop trigger if exists z_reject_future_dated_journal_entry
--     on public.journal_entries;
--   drop function if exists public.z_reject_future_dated_journal_entry_fn();
--
-- Part 1 (run_payroll patch) — the pre-patch live body is NOT in git (it
-- drifted outside the repository). Restore it from the B0 snapshot you
-- saved before applying (see PREREQUISITE):
--   do $restore$
--   declare
--     v text;
--   begin
--     v := $snap$
--     <paste the saved pg_get_functiondef output here>
--     $snap$;
--     execute v;
--   end
--   $restore$;
--
-- Residual notes for the record:
--   * TRUNCATE does not fire row triggers. journal_entries is not truncated
--     by any application path; accepted residual risk.
--   * session_replication_role = replica would bypass row triggers, but
--     setting it requires superuser and neither PostgREST nor service_role
--     has that; accepted residual risk.
--   * Existing rows are NOT retro-validated: the incident entry
--     JE-PAY-2026-12 stays exactly as it is (no journal/payroll record
--     changes — owner constraint). Its disposition is decision C5, separate.
-- ===========================================================================
