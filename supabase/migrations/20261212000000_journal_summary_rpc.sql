CREATE OR REPLACE FUNCTION public.get_journal_summary(
  p_start_date date DEFAULT NULL,
  p_end_date date DEFAULT NULL,
  p_group_by text DEFAULT NULL
)
RETURNS TABLE(
  group_key text,
  total_debit numeric,
  total_credit numeric,
  entry_count bigint
)
LANGUAGE plpgsql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  IF p_group_by IS NULL OR p_group_by = 'none' THEN
    RETURN QUERY
    SELECT NULL::text,
           COALESCE(SUM(l.debit), 0),
           COALESCE(SUM(l.credit), 0),
           COUNT(DISTINCT e.id)
    FROM journal_entries e
    LEFT JOIN journal_lines l ON l.entry_id = e.id
    WHERE (p_start_date IS NULL OR e.date >= p_start_date)
      AND (p_end_date IS NULL OR e.date <= p_end_date);
    RETURN;
  END IF;

  IF p_group_by NOT IN ('day', 'month', 'year') THEN
    RAISE EXCEPTION 'Unsupported journal summary grouping: %', p_group_by;
  END IF;

  RETURN QUERY
  SELECT CASE p_group_by
           WHEN 'day' THEN to_char(e.date, 'YYYY-MM-DD')
           WHEN 'month' THEN to_char(e.date, 'YYYY-MM')
           ELSE to_char(e.date, 'YYYY')
         END,
         COALESCE(SUM(l.debit), 0),
         COALESCE(SUM(l.credit), 0),
         COUNT(DISTINCT e.id)
  FROM journal_entries e
  LEFT JOIN journal_lines l ON l.entry_id = e.id
  WHERE (p_start_date IS NULL OR e.date >= p_start_date)
    AND (p_end_date IS NULL OR e.date <= p_end_date)
  GROUP BY 1
  ORDER BY 1 DESC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_journal_summary(date, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_journal_summary(date, date, text) TO authenticated;
