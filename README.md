# MODULO

A single-company accounting and operations system: double-entry ledger, invoicing, bills and payments, bank reconciliation, payroll (SSNIT tiers, PAYE, employee loan deductions), project accounting and an employee portal — built with React, TypeScript, Vite and Supabase.

## How it is built

- **Frontend:** React 18 + TypeScript + Vite SPA. UI lives in `src/panels`, `src/pages`, `src/portals` and `src/components`; design tokens in `src/theme`.
- **Backend:** Supabase (Postgres + Auth). Money-critical calculations are being moved into Postgres views and RPCs — the frontend renders results, Postgres owns the math. Schema changes are dated SQL files in `supabase/migrations`.
- **Authorization:** role tokens (`all`, `ceo:*`, portal tokens) gate the UI in `src/lib/permissions.ts` and are enforced again in Postgres via RLS and RPC `EXECUTE` grants. The anon key ships client-side; it is safe only because authorization lives in the database.
- **Hosting:** Vercel (SPA rewrites in `vercel.json`).

## Getting started

```bash
npm install
cp .env.example .env   # then fill in your Supabase project values
npm run dev
```

Required environment variables (see `.env.example`):

- `VITE_SUPABASE_URL`
- `VITE_SUPABASE_ANON_KEY`

The app fails fast at startup if either is missing.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Vite dev server |
| `npm run build` | Production build to `dist/` |
| `npm run preview` | Preview the production build |
| `npm test` | Unit tests (vitest, one-shot) |
| `npm run test:watch` | Unit tests in watch mode |

## Testing and CI

Vitest covers the pure business logic today:

- invoice totals — NHIL/GETFUND + VAT math, discounts, currency conversion (`src/utils/invoiceUtils.test.ts`)
- journal, invoice, account, employee, project and payment validation (`src/validation.test.ts`)
- paged-loading guardrails: exact-count verification, drift detection (`src/lib/pagination.test.ts`)
- pending-row merge logic for optimistic updates (`src/lib/data.test.ts`)
- permission and navigation logic for admin, CEO and portal roles (`src/lib/permissions.test.ts`)

The CI workflow (install → tests → production build) ships as [`docs/ci-workflow.yml`](docs/ci-workflow.yml). GitHub only executes workflow files stored under `.github/workflows/`, so enable it once with:

```bash
mkdir -p .github/workflows && cp docs/ci-workflow.yml .github/workflows/ci.yml
```

Afterwards CI runs on every push and pull request, and you can re-add a badge with `![CI](https://github.com/Batchrichie/MODULO-SIMPLE-SYSTEM/actions/workflows/ci.yml/badge.svg)` at the top of this file.

A full `tsc --noEmit` gate is intentionally not enabled yet: the codebase has a backlog of pre-existing type errors that needs its own cleanup first.

## Project layout

```
src/
  App.tsx              legacy app shell (being split into panels/routes)
  supabaseClient.ts    legacy data-access layer (being split by domain)
  lib/                 permissions, pagination, RPC helpers
  supabase/            per-domain data modules (newer code)
  panels/ pages/ portals/ components/   UI
  documents/           printable documents (invoice, payslip, ...)
  utils/               invoice math, formatting
  theme/               design tokens
docs/                  planning, audit and handoff notes
scripts/               local dev utilities (schema probes)
supabase/migrations/   dated SQL migrations, applied in order
```

## Deployment

Vercel builds with `yarn build` and rewrites all routes to `index.html`. Configure `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` as project environment variables.

## Notes for contributors

- Prefer backend-authoritative calculations: move any math that affects stored money into a view or RPC, then render the result.
- Schema changes are additive, dated migration files. Do not edit a migration after it has been applied — write a new forward migration instead.
- `xlsx` is pinned to the patched SheetJS build from `https://cdn.sheetjs.com/` because npm still serves the vulnerable 0.18.5 release.
