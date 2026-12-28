create or replace function public.ladygo_is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select exists (
    select 1
    from public.profiles
    where id = (select auth.uid())
      and (role = 'admin' or is_super_admin is true)
  );
$function$;

revoke all on function public.ladygo_is_admin() from public;
revoke all on function public.ladygo_is_admin() from anon;
grant execute on function public.ladygo_is_admin() to authenticated, service_role;

drop policy if exists "profiles admin read all" on public.profiles;
create policy "profiles admin read all"
on public.profiles
for select
to authenticated
using ((select public.ladygo_is_admin()));
