-- Authoritative bill register totals. Reversed payments remain in the audit
-- table but are excluded from the active paid total and outstanding balance.
create or replace view public.bill_register
with (security_invoker = true)
as
select
  b.id,
  b.bill_number,
  b.date,
  b.due_date,
  b.vendor,
  b.description,
  b.project,
  b.amount,
  b.status as stored_status,
  b.journal_entry_id,
  b.expense_account_code,
  b.ap_account_code,
  b.posted_at,
  b.posted_by,
  coalesce(p.paid_amount, 0::numeric) as paid_amount,
  greatest(b.amount - coalesce(p.paid_amount, 0::numeric), 0::numeric) as outstanding_amount,
  case
    when coalesce(p.paid_amount, 0::numeric) >= b.amount then 'Paid'
    when coalesce(p.paid_amount, 0::numeric) > 0 then 'Partially Paid'
    else 'Unpaid'
  end as register_status,
  coalesce(p.active_payment_count, 0::bigint) as active_payment_count
from public.bills b
left join lateral (
  select
    sum(bp.amount)::numeric as paid_amount,
    count(*)::bigint as active_payment_count
  from public.bill_payments bp
  where bp.bill_id = b.id
    and bp.reversed_at is null
) p on true;

-- The view executes with the caller's privileges and therefore observes the
-- existing RLS policies on bills and bill_payments.
revoke all on public.bill_register from public, anon, authenticated;
grant select on public.bill_register to authenticated;
