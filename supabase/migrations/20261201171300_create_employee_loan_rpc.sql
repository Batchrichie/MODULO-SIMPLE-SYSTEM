-- Accountant/admin-created employee loans are always pending and must go
-- through the existing guarded approve_loan RPC before disbursement.
ALTER TABLE public.loans
  ADD COLUMN IF NOT EXISTS repayment_type text,
  ADD COLUMN IF NOT EXISTS installment_amount numeric,
  ADD COLUMN IF NOT EXISTS balance_remaining numeric;

CREATE OR REPLACE FUNCTION public.create_employee_loan(
  p_employee_id text,
  p_amount numeric,
  p_reason text,
  p_repayment_type text,
  p_installment_amount numeric DEFAULT NULL
)
RETURNS public.loans
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_permissions jsonb;
  v_employee public.employees%ROWTYPE;
  v_loan public.loans%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication is required' USING errcode = '42501';
  END IF;

  v_permissions := public.my_permissions();
  IF NOT (
    COALESCE(v_permissions, '[]'::jsonb) ? 'all'
    OR COALESCE(v_permissions, '[]'::jsonb) ? 'loans:approve'
    OR COALESCE(v_permissions, '[]'::jsonb) ? 'ceo:access'
    OR COALESCE(v_permissions, '[]'::jsonb) ? 'ceo:loans:write'
  ) THEN
    RAISE EXCEPTION 'Not authorized to create employee loans' USING errcode = '42501';
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Loan amount must be greater than zero';
  END IF;

  IF NULLIF(trim(p_reason), '') IS NULL THEN
    RAISE EXCEPTION 'Loan purpose or reason is required';
  END IF;

  IF p_repayment_type IS NULL OR p_repayment_type NOT IN ('auto', 'manual') THEN
    RAISE EXCEPTION 'Repayment type must be auto or manual';
  END IF;

  IF p_repayment_type = 'auto' AND (p_installment_amount IS NULL OR p_installment_amount <= 0) THEN
    RAISE EXCEPTION 'Automatic repayment requires a positive agreed installment';
  END IF;

  IF p_repayment_type = 'manual' AND p_installment_amount IS NOT NULL THEN
    RAISE EXCEPTION 'Manual repayment must not specify a payroll installment';
  END IF;

  SELECT *
  INTO v_employee
  FROM public.employees
  WHERE id::text = p_employee_id
    AND active IS TRUE
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Employee does not exist or is inactive';
  END IF;

  INSERT INTO public.loans (
    employee_id,
    amount,
    purpose,
    status,
    repayment_type,
    installment_amount,
    balance_remaining
  )
  VALUES (
    v_employee.id,
    p_amount,
    trim(p_reason),
    'Pending',
    p_repayment_type,
    p_installment_amount,
    p_amount
  )
  RETURNING * INTO v_loan;

  RETURN v_loan;
END;
$$;

REVOKE ALL ON FUNCTION public.create_employee_loan(text, numeric, text, text, numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_employee_loan(text, numeric, text, text, numeric) TO authenticated;
REVOKE EXECUTE ON FUNCTION public.create_employee_loan(text, numeric, text, text, numeric) FROM anon;

-- Self-service requests continue through request_loan; direct table inserts are
-- not an alternate path around the RPC's authorization and validation.
REVOKE INSERT ON TABLE public.loans FROM PUBLIC, anon, authenticated;
