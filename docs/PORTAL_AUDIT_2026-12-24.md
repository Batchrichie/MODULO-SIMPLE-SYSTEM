# Portal Audit & Hardening — 2026-12-24

Scope: every portal surface in the app — PM portal (My Projects / Milestones /
Site Reports / Issues), shared employee portals (My Payslips, My Statement,
My Loans, Media Library), the non-admin project list, the admin Field Activity
feed, plus the data layer and database guardrails they depend on.

Goal: "every portal working as it is supposed to" — correct data, visible
errors with recovery, permissions enforced, and a reproducible database layer.

## Findings and fixes

### A. Portals that could get stuck forever (no error recovery)

Every portal panel loaded data without `try/finally`. Any failed query — RLS
denial, network blip, session expiry — left the spinner on the screen forever
with no message and no way out.

| Surface | Bug | Fix |
| --- | --- | --- |
| PM Dashboard | `if (!user) return;` / `if (!emp) return;` inside the loader returned early and never cleared `loading` — permanent "Loading your projects…" when the session or employee record is missing | Errors now throw into a `loadError` state with a Retry button; the redundant `employees` lookup was replaced by `loadMyProfile()` (which also yields permissions) |
| Issues | `load()` had no `try/finally` | `loadError` + Retry |
| Milestones | same | `loadError` + Retry |
| Site Reports list | same | `loadError` + Retry |
| Media Library panel | `refresh()` same | `loadError` + Retry |
| Media Library wrapper | empty title panel when user has no assignments | proper empty-state card |
| My Loans | load errors were rendered **inside the always-hidden request form** — users saw "No loan requests found" on failure | panel-level error banner + "Try again" |
| My Projects list | errors swallowed (`if (!error && data)`) → misleading "No projects found" | error card + Try again |

### B. Visible data bugs

1. **My Statement** — two section subtitles rendered the literal text
   `{currentYear}` on screen (string interpolation was written inside a plain
   string, twice). Fixed to template literals.
2. **My Payslips** — "Posted 2025-01-15T08:30:00.123456+00:00" raw ISO
   timestamps. Now formatted (e.g. "Posted 15 Jan 2025").
3. **My Projects list** — projects whose status is anything other than
   `Active`/`Complete` (e.g. `On Hold`, `null`) were silently invisible: they
   matched neither list, and the empty-state only triggered when the whole
   table was empty. An "Other" bucket now renders any remaining status.

### C. Unfinished portal features (dead imports proved the intent)

The Media Library imported `Trash2`, `Download` and a public-URL helper but
never used them: uploads could never be deleted or downloaded, and only images
were viewable — PDFs and videos were dead tiles.

- Wired **delete** (storage object removed first, then metadata row) with a
  confirmation, gated on `media:write`.
- Wired **download** for every file via short-lived signed URLs (the bucket is
  private; the old public-URL helper was removed from the data layer).
- Preview now handles **images, video (`<video>`), PDFs (`<iframe>`)** and
  falls back to an "Open file" card for anything else.
- Upload/delete/preview failures surface in a banner instead of `window.alert`
  or the console.

### D. Permission tokens that existed but were never enforced

`issues:write`, `site-reports:write` and `progress:write` are defined in
`lib/permissions.ts` and "must match positions.permissions in the DB", but no
portal UI checked them — any portal user could log issues, submit site reports
and confirm milestones regardless of their position's tokens.

- Log Issue button + issue status changes now require `issues:write`.
- Stage confirmation requires `progress:write` (with an explanatory note when
  the user has pending milestones but no token).
- Site report submission requires `site-reports:write` (view-only notice
  otherwise).
- Admins (`all`) pass automatically via `canWrite`.

### E. Performance and React correctness

1. **Field Activity feed** fired `3 × N + 1` queries (site reports, issues and
   media per project, plus milestones). With 40 projects that is 121 parallel
   PostgREST requests per view. Added batched `load*ForProjects` loaders — the
   feed now costs **4 queries total**, regardless of project count.
2. **App.tsx** called `navigate()` during render for invited onboarding (React
   anti-pattern; double-fires under StrictMode). Replaced with a declarative
   `<Navigate to="/complete-onboarding" replace />`.
3. **Stale logout tab** — `modulo_tab` persisted across sessions, so logging
   out landed you on the logout screen at next login. Sign-out now resets it.

### F. Database guardrails (new migration)

`supabase/migrations/20261224000000_portal_field_ops_baseline.sql` — the
portal's data layer (5 field-ops tables, `project-media` bucket, RLS) existed
only in the live dashboard and in **zero** migrations; `my_permissions()` is
referenced by three existing migrations but defined in none of them. The
migration is idempotent and safe to run against production:

1. Creates the five field-ops tables (`IF NOT EXISTS`) matching the
   `fieldOps.ts` contract, plus additive `ADD COLUMN IF NOT EXISTS` for the
   columns the frontend writes.
2. Adds the indexes the portal queries rely on.
3. Enables RLS where disabled (tightening only) and installs baseline
   `portal_baseline_*` policies **only when a table has zero policies** — the
   classic "RLS on, no policies" state that silently returns empty portals.
4. Loans: portal users can SELECT their own loans/repayments (owner via
   `employees.auth_user_id`), admins via `my_permissions() ? 'all'`.
5. `project-media` bucket insert-on-conflict plus baseline storage policies,
   installed only when no policy already references the bucket.
6. Creates `my_permissions()` only when the live DB lacks it.
7. Sweeps `GRANT EXECUTE ... TO authenticated` for the loan RPCs
   (`request_loan`, `record_loan_repayment`, `approve_loan`,
   `create_employee_loan`).

## Verification

- `npm test` — 84/84 passing.
- `npm run build` — production build succeeds.
- `tsc --noEmit` error sites: **771 → 751** (no new type errors; this PR fixes
  the code it touches and removes dead imports).
- Migration validated with a real Postgres parser (28 statements, no syntax
  errors).

## Recommended next steps (not in this PR)

1. **Type-safety PR** — clear the remaining ~751 pre-existing `tsc` sites
   (systemic `boxSizing` literal widening, lucide icon prop types,
   `Card onClick`), then activate `docs/ci-workflow.yml` as
   `.github/workflows/ci.yml` with a `typecheck` step on top of tests+build.
2. **Payroll scoping review** — `loadPortalState()` ships every employee's
   payroll lines to every portal user's browser (filtered client-side). Apply
   row-level SELECT policies on `payroll_lines`/`employees` for portal users
   (mirror of the loans policy above) so "My Payslips" receives only its own
   rows.
3. **Tighten baseline policies** — replace `portal_baseline_*` true-policies
   with per-token policies (e.g. `my_permissions() ? 'issues:write'`) once
   confirmed working in staging.
4. Delete the unreferenced legacy panels `src/panels/PmDashboardPanel.tsx` and
   `src/panels/LimitedDashboardPanel.tsx` (superseded by
   `src/portals/pm/PMDashboard.tsx` and `ProjectsBasicList`).

## Status update — data isolation PR (2026-12-24)

Follow-up migration `supabase/migrations/20261224120000_portal_payroll_employee_isolation.sql`:

- **Next step 2 — DONE.** RLS now scopes `employees` (own row; roster reads
  only for `all` / `ceo:access` / `loans:approve` / `projects:view`),
  `payroll_lines` (own pay rows only; writes for payroll admins) and
  `payroll_runs` (metadata readable, writes admin-only). "My Payslips" and
  "My Statement" now receive only the signed-in employee's rows from the
  server — the client-side filtering is no longer the privacy boundary.
- **Loans approver gap fixed.** The baseline own-only loan policies made
  `LoansPanel` permanently empty for non-admin `loans:approve` holders;
  additive approver-select policies restore the loan book for them.
- **`my_employee_id()`** — referenced by the contract migration but defined in
  no migration file — is now created only-when-absent, like `my_permissions()`.
- **Next step 1 (partial) — CI is live** as `.github/workflows/ci.yml`
  (tests + build; the `tsc --noEmit` gate still waits on the type-safety
  backlog). The `docs/ci-workflow.yml` template was folded into it.
- **Next step 4 — DONE.** Both legacy panels are deleted.

Still open: the type-safety backlog (next step 1) and fully replacing the
`portal_baseline_*` true-policies on the field-ops tables with per-token
policies (next step 3, staging first).
