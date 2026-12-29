-- Do not run the unique-phone validator for role-only profile updates.
-- Driver approval changes profiles.role, not profiles.phone. The validator
-- must run only when a profile is inserted or its phone column is explicitly changed.
drop trigger if exists ladygo_unique_profile_phone_guard on public.profiles;

create trigger ladygo_unique_profile_phone_insert_guard
before insert on public.profiles
for each row
execute function public.ladygo_guard_unique_profile_phone();

create trigger ladygo_unique_profile_phone_update_guard
before update of phone on public.profiles
for each row
execute function public.ladygo_guard_unique_profile_phone();
