create or replace function public.ladygo_is_admin()
returns boolean
language sql
stable
set search_path to 'public', 'pg_temp'
as $function$
  select exists (
    select 1
    from public.profiles
    where id = (select auth.uid())
      and (role = 'admin' or is_super_admin is true)
  );
$function$;
