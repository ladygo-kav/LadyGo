-- Restore the authenticated user's ability to read their own profile.
-- This is intentionally a SELECT-only grant; row-level security continues to
-- prevent reading other users unless the existing admin policy allows it.
grant select on table public.profiles to authenticated;

drop policy if exists "profile read own" on public.profiles;
create policy "profile read own"
on public.profiles
for select
to authenticated
using (id = (select auth.uid()));
