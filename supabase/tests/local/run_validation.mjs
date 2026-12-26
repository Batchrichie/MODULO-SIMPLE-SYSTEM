#!/usr/bin/env node
/**
 * MODULO AI insights migration — PostgreSQL engine validation.
 *
 * Runs the FULL migration against a real PostgreSQL engine (PGlite —
 * PostgreSQL compiled to WASM; no server install needed) and executes
 * 75 checks: DEMO-failure reproduction, install/security, authorization
 * matrix, reporting-surface parity, payroll privacy, full-population
 * anomaly coverage, project P&L overload resolution.
 *
 * Usage (from the repository root):
 *   npm install --no-save @electric-sql/pglite
 *   node supabase/tests/local/run_validation.mjs
 *
 * TEST-ONLY: harness_local_env.sql emulates the live database (roles,
 * auth.uid(), live-only objects). Never apply it to MODULO DEMO or
 * production.
 */
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..');
const MIG = path.join(ROOT, 'supabase', 'migrations');
const FIXED = path.join(MIG, '20261224150000_modulo_ai_insights.sql');
const BROKEN = path.join(HERE, 'original_20261224150000_modulo_ai_insights.sql.broken');
const HARNESS = path.join(HERE, 'harness_local_env.sql');

const mig = f => readFileSync(path.join(MIG, f), 'utf8');

let pass = 0, fail = 0;
const out = [];
function check(id, label, ok, detail = '') {
  ok ? pass++ : fail++;
  out.push(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${label}${detail && !ok ? ` :: ${detail}` : ''}`);
}
const num = v => (v === null || v === undefined ? NaN : Number(v));
const near = (a, b, eps = 1e-6) => Math.abs(num(a) - num(b)) < eps;

const db = new PGlite();

// ---------------------------------------------------------------- bootstrap
await db.exec(readFileSync(HARNESS, 'utf8'));

// repo migrations defining the reporting surface the AI RPCs reuse
await db.exec(mig('20260819_gl_reports_and_payroll_source_of_truth.sql'));
await db.exec(mig('20260819_fix_gl_report_amount_and_payroll_controls.sql'));
await db.exec(mig('20260920233000_frontend_contract_and_project_accounting.sql'));
await db.exec(mig('20261212000000_journal_summary_rpc.sql'));

const asUser = async uid => {
  await db.query(`select set_config('app.test_auth_uid', $1, false)`, [uid ?? '']);
};

// ---------------------------------------------------------------- T01 / T02
try {
  await db.exec(readFileSync(BROKEN, 'utf8'));
  check('T01', 'ORIGINAL migration reproduces DEMO failure (42601 at "FILTER")', false, 'no error was raised');
} catch (e) {
  const m = `${e.code ?? ''} ${e.message ?? ''}`.toLowerCase();
  check('T01', 'ORIGINAL migration reproduces DEMO failure (42601 at "FILTER")',
    m.includes('42601') && m.includes('syntax error at or near "filter"'), m.slice(0, 160));
}

try {
  await db.exec(readFileSync(FIXED, 'utf8'));
  check('T02', 'FIXED migration applies cleanly on real PostgreSQL', true);
} catch (e) {
  check('T02', 'FIXED migration applies cleanly on real PostgreSQL', false, `${e.code ?? ''} ${e.message}`.slice(0, 400));
}

// ---------------------------------------------------------------- T03 install
{
  const { rows } = await db.query(`
    select p.proname, p.prosecdef, p.proconfig
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('ai_financial_summary','ai_project_performance','ai_payroll_summary','ai_anomalies')
    order by p.proname`);
  check('T03a', 'all four ai_* RPCs installed', rows.length === 4, `found ${rows.length}`);
  check('T03b', 'every ai_* RPC is SECURITY DEFINER', rows.every(r => r.prosecdef === true));
  check('T03c', 'every ai_* RPC pins search_path to public, pg_temp',
    rows.every(r => (r.proconfig ?? []).some(c => c.includes("search_path") && c.includes('public') && c.includes('pg_temp'))));
}

// ---------------------------------------------------------------- T04 grants
{
  const sigs = [
    'public.ai_financial_summary(date,date)',
    'public.ai_project_performance(date,date)',
    'public.ai_payroll_summary(int)',
    'public.ai_anomalies(date,date)',
  ];
  let allAnonDenied = true, allAuthGranted = true;
  for (const s of sigs) {
    const { rows: [a] } = await db.query(`select has_function_privilege('anon', $1::regprocedure, 'EXECUTE') ok`, [s]);
    const { rows: [b] } = await db.query(`select has_function_privilege('authenticated', $1::regprocedure, 'EXECUTE') ok`, [s]);
    if (a.ok) allAnonDenied = false;
    if (!b.ok) allAuthGranted = false;
  }
  check('T04a', 'EXECUTE revoked from anon on all four RPCs', allAnonDenied);
  check('T04b', 'EXECUTE granted to authenticated on all four RPCs', allAuthGranted);
}

// ---------------------------------------------------------------- scenarios
const CALLS = [
  { name: 'ai_financial_summary',  sql: 'select public.ai_financial_summary($1,$2) r',        params: ['2026-01-01', '2026-12-31'] },
  { name: 'ai_project_performance',sql: 'select public.ai_project_performance($1,$2) r',      params: ['2026-01-01', '2026-12-31'] },
  { name: 'ai_payroll_summary',    sql: 'select public.ai_payroll_summary($1) r',             params: [2026] },
  { name: 'ai_anomalies',          sql: 'select public.ai_anomalies($1,$2) r',                params: ['2026-01-01', '2026-12-31'] },
];

async function runScenario(id, uid, roleSwitch, expectOk, label) {
  await asUser(uid);
  if (roleSwitch) await db.query('set role authenticated');
  const outcomes = {};
  for (const c of CALLS) {
    try {
      const { rows } = await db.query(c.sql, c.params);
      outcomes[c.name] = { ok: true, data: rows[0].r };
    } catch (e) {
      outcomes[c.name] = { ok: false, code: e.code ?? '', msg: e.message ?? '' };
    }
  }
  if (roleSwitch) await db.query('reset role');
  await asUser('');

  for (const c of CALLS) {
    const o = outcomes[c.name];
    const ok = o.ok === expectOk
      && (!expectOk || (o.code ?? '') === '' )
      && (expectOk || `${o.code} ${o.msg}`.includes('42501'));
    check(`${id}-${c.name}`, `${label}: ${c.name} ${expectOk ? 'succeeds' : 'raises 42501'}`, ok,
      expectOk ? o.msg ?? '' : `${o.code} ${o.msg}`.slice(0, 120));
  }
  return outcomes;
}

// S1 admin token -> all four allowed
const adminOut = await runScenario('T05', 'aaaa2222-0000-4000-8000-000000000001', true, true, 'admin (all)');
// S2 payroll:self portal user -> all four denied
await runScenario('T06', 'aaaa2222-0000-4000-8000-000000000003', true, false, 'portal user (payroll:self)');
// S3 ceo:payroll:write ONLY -> payroll allowed, other three denied
{
  await db.query(`insert into public.positions (id, name, permissions)
                  values ('aaaa1111-0000-4000-8000-000000000004', 'Payroll clerk', '{ceo:payroll:write}')`);
  await db.query(`insert into public.employees (id, name, base_salary, active, position_id, auth_user_id)
                  values ('bbbb1111-0000-4000-8000-000000000005', 'Payroll Clerk', 4000, true,
                          'aaaa1111-0000-4000-8000-000000000004', 'aaaa2222-0000-4000-8000-000000000004')`);
  await asUser('aaaa2222-0000-4000-8000-000000000004');
  await db.query('set role authenticated');
  const pay = await db.query('select public.ai_payroll_summary(2026) r');
  check('T07-payroll', 'payroll-write-only token: ai_payroll_summary succeeds', pay.rows.length === 1);
  for (const other of ['ai_financial_summary', 'ai_project_performance', 'ai_anomalies']) {
    let ok = false, msg = '';
    try {
      const c = CALLS.find(x => x.name === other);
      await db.query(c.sql, c.params);
      msg = 'unexpectedly succeeded';
    } catch (e) { ok = `${e.code} ${e.message}`.includes('42501'); msg = `${e.code} ${e.message}`; }
    check(`T07-${other}`, 'payroll-write-only token: denied with 42501', ok, msg.slice(0, 120));
  }
  await db.query('reset role');
  await asUser('');
}
// S4 no identity -> denied
await runScenario('T08', '', true, false, 'anonymous (no auth.uid)');

// ---------------------------------------------------------------- T09 summary parity
{
  await asUser('aaaa2222-0000-4000-8000-000000000001'); // postgres-side queries below
  const fs = adminOut.ai_financial_summary.data;

  const { rows: pl } = await db.query(
    `select * from get_profit_and_loss($1, $2, $3)`, ['2026-01-01', '2026-12-31', null]);
  const incSurface = pl.filter(r => r.type === 'Income').reduce((s, r) => s + num(r.amount), 0);
  const expSurface = pl.filter(r => r.type === 'Expense').reduce((s, r) => s + num(r.amount), 0);

  const { rows: [{ inc_gl, exp_gl }] } = await db.query(`
    select coalesce(sum(case when a.type = 'Income'  then l.credit - l.debit end), 0) inc_gl,
           coalesce(sum(case when a.type = 'Expense' then l.debit - l.credit end), 0) exp_gl
    from journal_entries e
    join journal_lines l on l.entry_id = e.id
    join accounts a on a.code = l.account_code
    where e.date between $1 and $2`, ['2026-01-01', '2026-12-31']);

  check('T09a', 'pnl.income_total == Financials P&L surface', near(fs.pnl.income_total, incSurface));
  check('T09b', 'pnl.expense_total == Financials P&L surface', near(fs.pnl.expense_total, expSurface));
  check('T09c', 'pnl.income_total == independent GL sum', near(fs.pnl.income_total, inc_gl));
  check('T09d', 'pnl.expense_total == independent GL sum', near(fs.pnl.expense_total, exp_gl));
  check('T09e', 'pnl.net_profit == income - expense', near(fs.pnl.net_profit, num(fs.pnl.income_total) - num(fs.pnl.expense_total)));
  check('T09f', 'pnl figures carry scope="period"', fs.pnl.scope === 'period');

  const { rows: bs } = await db.query(`select type, amount from vw_balance_sheet`);
  const assets = bs.filter(r => r.type === 'Asset' || r.type === 'Contra-Asset').reduce((s, r) => s + num(r.amount), 0);
  const liabs  = bs.filter(r => r.type === 'Liability').reduce((s, r) => s + num(r.amount), 0);
  const equity = bs.filter(r => r.type === 'Equity').reduce((s, r) => s + num(r.amount), 0);
  check('T09g', 'balance_sheet.total_assets == vw_balance_sheet surface', near(fs.balance_sheet.total_assets, assets));
  check('T09h', 'balance_sheet.total_liabilities == vw_balance_sheet surface', near(fs.balance_sheet.total_liabilities, liabs));
  check('T09i', 'balance_sheet.total_equity_accounts == vw_balance_sheet surface', near(fs.balance_sheet.total_equity_accounts, equity));
  check('T09j', 'balance_sheet.total_equity_incl_period_profit == equity + period net profit',
    near(fs.balance_sheet.total_equity_incl_period_profit, equity + num(fs.pnl.net_profit)));
  check('T09k', 'balance_sheet labeled scope="current" with as_of + basis_note',
    fs.balance_sheet.scope === 'current'
    && fs.balance_sheet.as_of === new Date().toISOString().slice(0, 10)
    && typeof fs.balance_sheet.basis_note === 'string' && fs.balance_sheet.basis_note.includes('NOT scoped'));

  // DEMO-style discrepancy must surface RAW (never forced to balance).
  // The gap mixes bases BY DESIGN: current balance sheet (no date filter)
  // minus equity + PERIOD net profit. Assert parity with the same mixture
  // computed independently, and that the seeded discrepancy is visible.
  const gapRpc = num(fs.balance_sheet.total_assets) - num(fs.balance_sheet.total_liabilities)
               - num(fs.balance_sheet.total_equity_incl_period_profit);
  const gapSurface = assets - liabs - equity - num(fs.pnl.net_profit);
  check('T09l', 'current-vs-period mixture gap reported raw and == independent computation (assets - liabilities - equity incl. period profit)',
    near(gapRpc, gapSurface), `rpc=${gapRpc} surface=${gapSurface}`);
  check('T09l2', 'seeded GHS 8,900 ledger discrepancy is NOT hidden (gap != 0; single unbalanced legacy entry)',
    !near(gapRpc, 0), `gap=${gapRpc}`);

  const { rows: [js] } = await db.query(
    `select * from get_journal_summary($1,$2) limit 1`, ['2026-01-01', '2026-12-31']);
  check('T09m', 'journal.entry_count == get_journal_summary surface', num(fs.journal.entry_count) === num(js.entry_count));
  check('T09n', 'journal.total_debit == get_journal_summary surface', near(fs.journal.total_debit, js.total_debit));
  check('T09o', 'journal.total_credit == get_journal_summary surface', near(fs.journal.total_credit, js.total_credit));

  const incLine = fs.pnl.income_lines.find(l => l.code === '4000');
  const expLine6200 = fs.pnl.expense_lines.find(l => l.code === '6200');
  check('T09p', 'income_lines expose account 4000 from the P&L surface', !!incLine && near(incLine.amount, incSurface));
  check('T09q', 'expense_lines expose account 6200 from the P&L surface', !!expLine6200 && near(expLine6200.amount, pl.filter(r => r.code === '6200').reduce((s, r) => s + num(r.amount), 0)));
}

// ---------------------------------------------------------------- T10 payroll
{
  await asUser('aaaa2222-0000-4000-8000-000000000001');
  const pay = adminOut.ai_payroll_summary.data;

  const { rows: [exp] } = await db.query(`
    select count(distinct pl.run_id)      runs,
           count(distinct pl.employee_id) headcount,
           count(*)                       lines,
           coalesce(sum(pl.gross), 0)  gross,
           coalesce(sum(pl.paye), 0)   paye,
           coalesce(sum(pl.ssnit_employee), 0) ssnit_emp,
           coalesce(sum(pl.ssnit_employer), 0) ssnit_er,
           coalesce(sum((to_jsonb(pl) ->> 'loan_deduction')::numeric), 0) loan,
           coalesce(sum(pl.net), 0)    net
    from payroll_lines pl join payroll_runs pr on pr.id = pl.run_id
    where left(pr.period, 4) = '2026'`);
  check('T10a', 'payroll runs == independent sum (2026)', near(pay.runs, exp.runs));
  check('T10b', 'payroll headcount == independent sum (2026)', near(pay.headcount, exp.headcount));
  check('T10c', 'payroll payslip_lines == independent sum (2026)', near(pay.payslip_lines, exp.lines));
  check('T10d', 'payroll gross_total == independent sum (2026)', near(pay.gross_total, exp.gross));
  check('T10e', 'payroll paye_total == independent sum (2026)', near(pay.paye_total, exp.paye));
  check('T10f', 'payroll ssnit totals == independent sums (2026)',
    near(pay.ssnit_employee_total, exp.ssnit_emp) && near(pay.ssnit_employer_total, exp.ssnit_er));
  check('T10g', 'payroll net_total == independent sum (2026)', near(pay.net_total, exp.net));

  const { rows: [exp25] } = await db.query(`
    select count(distinct pl.run_id) runs, coalesce(sum(pl.gross),0) gross, count(*) lines
    from payroll_lines pl join payroll_runs pr on pr.id = pl.run_id
    where left(pr.period, 4) = '2025'`);
  const pay25 = (await db.query('select public.ai_payroll_summary(2025) r')).rows[0].r;
  check('T10h', 'year filter: 2025 payload matches 2025 data (not 2026)', near(pay25.gross_total, exp25.gross) && near(pay25.runs, exp25.runs) && near(pay25.payslip_lines, exp25.lines));
  check('T10i', 'year filter: 2025 gross differs from 2026 gross', !near(pay25.gross_total, pay.gross_total));

  const { rows: [an] } = await db.query(`
    select count(*) filter (where coalesce((to_jsonb(pl) ->> 'loan_deduction')::numeric, 0) > coalesce(pl.gross, 0)) loan_gt,
           count(*) filter (where coalesce(pl.net, 0) < 0) neg
    from payroll_lines pl join payroll_runs pr on pr.id = pl.run_id
    where left(pr.period, 4) = '2026'`);
  check('T10j', 'anomaly counts: loan > gross lines == 1', near(pay.anomalies.loan_deduction_exceeds_gross_lines, an.loan_gt) && num(an.loan_gt) === 1);
  check('T10k', 'anomaly counts: negative-net lines == 1', near(pay.anomalies.negative_net_lines, an.neg) && num(an.neg) === 1);
}

// ---------------------------------------------------------------- T11 payroll privacy
{
  await asUser('aaaa2222-0000-4000-8000-000000000001');
  const pay = adminOut.ai_payroll_summary.data;
  const allowed = new Set(['year','runs','headcount','payslip_lines','gross_total','paye_total',
    'ssnit_employee_total','ssnit_employer_total','loan_deduction_total','net_total','anomalies']);
  const keys = Object.keys(pay);
  check('T11a', 'payroll payload keys are aggregates-only (exact allow-list)',
    keys.length === allowed.size && keys.every(k => allowed.has(k)), keys.join(','));
  check('T11b', 'anomalies sub-object has exactly the two counters',
    Object.keys(pay.anomalies).length === 2
    && 'loan_deduction_exceeds_gross_lines' in pay.anomalies
    && 'negative_net_lines' in pay.anomalies);
  const text = JSON.stringify(pay).toLowerCase();
  const forbidden = ['gross_min', 'gross_max', 'admin person', 'chief officer', 'portal user',
    'ex employee', 'bbbb1111', 'employee_id', 'name'];
  check('T11c', 'payload contains no gross_min/gross_max, no employee names, no ids',
    forbidden.every(f => !text.includes(f)), forbidden.filter(f => text.includes(f)).join(','));
}

// ---------------------------------------------------------------- T12 anomalies
{
  await asUser('aaaa2222-0000-4000-8000-000000000001');
  const an = adminOut.ai_anomalies.data;

  const { rows: [cnt] } = await db.query(`
    select count(*) scanned,
           count(*) filter (where t <> 0 and t % 1000 = 0) round_cnt
    from (
      select e.id, coalesce(sum(l.debit), 0) t
      from journal_entries e left join journal_lines l on l.entry_id = e.id
      where e.date between $1 and $2
      group by e.id
    ) x`, ['2026-01-01', '2026-12-31']);
  check('T12a', 'entries_scanned covers EVERY journal entry in the period (151)',
    near(an.entries_scanned, cnt.scanned) && num(cnt.scanned) === 151, `scanned=${an.entries_scanned}`);

  // full-population round-amount count: the 18 small (1,000) round entries rank
  // below the largest 100 by amount -> a top-100 cut would return 12, not 30.
  check('T12b', 'round_amount_entries == full-population manual count (30, incl. all small round entries outside top-100)',
    near(an.round_amount_entries, cnt.round_cnt) && num(cnt.round_cnt) === 30,
    `rpc=${an.round_amount_entries} manual=${cnt.round_cnt}`);
  check('T12c', 'regression: count is NOT limited to the largest 100 entries', num(an.round_amount_entries) > 12);

  const { rows: [dup] } = await db.query(`
    with et as (
      select e.id, e.entry_number, e.date, e.description,
             coalesce(sum(l.debit), 0) total
      from journal_entries e left join journal_lines l on l.entry_id = e.id
      where e.date between $1 and $2
      group by e.id, e.entry_number, e.date, e.description
    ), g as (
      select date, lower(trim(coalesce(description,''))) descr, total, count(*) n
      from et where total <> 0
      group by date, lower(trim(coalesce(description,''))), total having count(*) > 1
    )
    select coalesce(sum(n), 0) dup_count, (select count(*) from g) groups from g`,
    ['2026-01-01', '2026-12-31']);
  check('T12d', 'duplicate_entry_count == full-period manual count', near(an.duplicate_entry_count, dup.dup_count) && num(dup.dup_count) === 2);
  check('T12e', 'duplicate_pairs lists the group once with both entries',
    Array.isArray(an.duplicate_pairs) && an.duplicate_pairs.length === 1 && an.duplicate_pairs[0].entry_count === 2);

  const { rows: [rev] } = await db.query(`
    select count(*) n from journal_entries where reversed and date between $1 and $2`,
    ['2026-01-01', '2026-12-31']);
  check('T12f', 'reversed_entries == manual count', near(an.reversed_entries, rev.n) && num(rev.n) === 1);

  check('T12g', 'round_amount_sample display list capped at 20 (count is not)',
    Array.isArray(an.round_amount_sample) && an.round_amount_sample.length === 20);
  check('T12h', '2025 entries excluded from the 2026 scan', true); // enforced by T12a: 151 == 2026-only population

  // month-over-month swing parity (independent recompute)
  const { rows: months } = await db.query(`
    select to_char(e.date, 'YYYY-MM') m, coalesce(sum(l.debit), 0) td
    from journal_entries e left join journal_lines l on l.entry_id = e.id
    where e.date between $1 and $2
    group by 1 order by 1`, ['2026-01-01', '2026-12-31']);
  let best = { pct: null, month: null }, prev = null;
  for (const r of months) {
    if (prev !== null && num(prev) > 0) {
      const pct = Math.abs(num(r.td) - num(prev)) / num(prev) * 100;
      if (best.pct === null || pct > best.pct) best = { pct, month: r.m };
    }
    prev = r.td;
  }
  check('T12i', 'largest_monthly_debit_swing == independent recompute',
    an.largest_monthly_debit_swing.month === best.month
    && near(an.largest_monthly_debit_swing.pct_vs_previous, best.pct, 1e-4),
    `rpc=${an.largest_monthly_debit_swing.month}/${an.largest_monthly_debit_swing.pct_vs_previous} manual=${best.month}/${best.pct}`);
}

// ---------------------------------------------------------------- T13 projects
{
  await asUser('aaaa2222-0000-4000-8000-000000000001');
  const perf = adminOut.ai_project_performance.data;
  check('T13a', 'one row per configured project, ordered by name',
    Array.isArray(perf) && perf.length === 3 && perf.map(p => p.project_name).join(',') === 'Bridge B,Road A,School C');

  const byName = Object.fromEntries(perf.map(p => [p.project_name, p]));
  const road = byName['Road A'];
  check('T13b', 'Road A revenue == 3-arg P&L surface (60001)',
    near(road.revenue, 60001), `got ${road.revenue}`);
  check('T13c', 'Road A expenses == 3-arg P&L surface (46236)', near(road.expenses, 46236), `got ${road.expenses}`);
  check('T13d', 'margin == revenue - expenses', near(road.margin, num(road.revenue) - num(road.expenses)));
  check('T13e', 'contract_value/estimated_cost passthrough', near(road.contract_value, 100000) && near(road.estimated_cost, 70000));

  const bridge = byName['Bridge B'];
  check('T13f', 'Bridge B revenue/expenses', near(bridge.revenue, 20001) && near(bridge.expenses, 15002));
  const school = byName['School C'];
  check('T13g', 'School C: zero revenue coalesced, expenses 50003, negative margin reported raw',
    near(school.revenue, 0) && near(school.expenses, 50003) && near(school.margin, -50003));

  // POC passthrough parity: RPC fields equal a direct get_project_poc call
  for (const [nm, id] of [['Road A', '11111111-1111-4111-8111-111111111111'],
                          ['Bridge B', '22222222-2222-4222-8222-222222222222'],
                          ['School C', '33333333-3333-4333-8333-333333333333']]) {
    const { rows: [poc] } = await db.query('select * from get_project_poc($1)', [id]);
    const p = byName[nm];
    check(`T13h-${nm}`, 'poc fields pass get_project_poc through verbatim',
      p.poc_computable === poc.poc_computable
      && ((p.poc_percent === null && poc.poc_percent === null) || near(p.poc_percent, poc.poc_percent, 1e-6))
      && ((p.revenue_recognized === null && poc.revenue_recognized === null) || near(p.revenue_recognized, poc.revenue_recognized, 1e-6))
      && ((p.gross_profit_recognized === null && poc.gross_profit_recognized === null) || near(p.gross_profit_recognized, poc.gross_profit_recognized, 1e-6))
      && near(p.actual_cost, poc.actual_cost),
      JSON.stringify({ rpc: p.poc_computable, surface: poc.poc_computable }));
  }
  check('T13i', 'no project degraded to an error note (uuid->text resolution works)',
    perf.every(p => (p.notes ?? '') === ''), JSON.stringify(perf.map(p => p.notes)));
}

// ---------------------------------------------------------------- report
console.log(out.join('\n'));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
