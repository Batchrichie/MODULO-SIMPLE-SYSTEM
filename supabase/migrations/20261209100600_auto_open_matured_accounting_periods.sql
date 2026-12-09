-- Accounting periods marked FUTURE by the initial calendar setup must become
-- OPEN once their start date arrives, even if no scheduled job is configured.
-- Closed periods and periods in closed financial years are never reopened.

CREATE OR REPLACE FUNCTION public.assert_period_open(p_date date)
RETURNS TABLE(period_id uuid, period_code varchar, financial_year_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_period public.accounting_periods%ROWTYPE;
  v_fy_status varchar;
BEGIN
  SELECT ap.* INTO v_period
  FROM public.accounting_periods ap
  WHERE p_date BETWEEN ap.start_date AND ap.end_date
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No accounting period exists for transaction date %.', p_date;
  END IF;

  SELECT fy.status INTO v_fy_status
  FROM public.financial_years fy
  WHERE fy.id = v_period.financial_year_id;

  IF v_fy_status IS DISTINCT FROM 'OPEN' THEN
    RAISE EXCEPTION 'Financial year for accounting period % is not open.', v_period.period_name;
  END IF;

  IF v_period.status = 'FUTURE' AND v_period.start_date <= CURRENT_DATE THEN
    PERFORM set_config('app.period_status_write_allowed', 'on', true);

    UPDATE public.accounting_periods
    SET status = 'OPEN'
    WHERE id = v_period.id
      AND status = 'FUTURE'
      AND start_date <= CURRENT_DATE;

    SELECT ap.* INTO v_period
    FROM public.accounting_periods ap
    WHERE ap.id = v_period.id;
  END IF;

  IF v_period.status = 'FUTURE' THEN
    RAISE EXCEPTION 'Accounting period % is not yet open.', v_period.period_name;
  END IF;

  IF v_period.status = 'CLOSED' THEN
    RAISE EXCEPTION 'Accounting period % is closed.', v_period.period_name;
  END IF;

  IF v_period.status IS DISTINCT FROM 'OPEN' THEN
    RAISE EXCEPTION 'Accounting period % is not open (status=%).',
      v_period.period_name, v_period.status;
  END IF;

  RETURN QUERY SELECT v_period.id, v_period.period_code, v_period.financial_year_id;
END;
$function$;

-- Repair elapsed future periods from the one-time calendar initialization.
SELECT set_config('app.period_status_write_allowed', 'on', true);

UPDATE public.accounting_periods ap
SET status = 'OPEN'
WHERE ap.status = 'FUTURE'
  AND ap.start_date <= CURRENT_DATE
  AND EXISTS (
    SELECT 1
    FROM public.financial_years fy
    WHERE fy.id = ap.financial_year_id
      AND fy.status = 'OPEN'
  );
