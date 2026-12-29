-- Restore the SQL privilege required before profiles RLS policies are evaluated.
-- RLS policies alone do not grant table-level SELECT access.
GRANT USAGE ON SCHEMA public TO authenticated;
GRANT SELECT ON TABLE public.profiles TO authenticated;
