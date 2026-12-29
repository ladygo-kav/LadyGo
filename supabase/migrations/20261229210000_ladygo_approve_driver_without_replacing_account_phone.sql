create or replace function public.ladygo_review_driver_application()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_account_phone text;
  v_driver_phone text;
  v_new_digits text;
  v_new_phone10 text;
begin
  if not exists (
    select 1 from public.profiles
    where id = auth.uid() and (role = 'admin' or is_super_admin is true)
  ) then
    raise exception 'Только администратор может проверять заявки';
  end if;

  if old.status = 'pending' and new.status in ('approved','rejected') then
    new.reviewed_by := auth.uid();
    new.reviewed_at := now();

    if new.status = 'approved' then
      if new.vehicle_year is not null
         and (new.vehicle_year < 1950 or new.vehicle_year > 2100) then
        new.vehicle_year := null;
      end if;

      -- Promote the authenticated account already linked to this application.
      -- Never overwrite its login phone with a number entered in the form.
      select nullif(pg_catalog.btrim(p.phone), '')
        into v_account_phone
      from public.profiles p
      where p.id = new.user_id
      for update;

      if not found then
        raise exception 'Аккаунт заявителя не найден. Обнови заявку и попробуй снова.';
      end if;

      v_driver_phone := v_account_phone;
      if v_driver_phone is null then
        v_new_digits := pg_catalog.regexp_replace(coalesce(new.phone, ''), '[^0-9]', '', 'g');
        if pg_catalog.length(v_new_digits) = 11
           and pg_catalog.left(v_new_digits, 1) in ('7', '8') then
          v_new_phone10 := pg_catalog.right(v_new_digits, 10);
        elsif pg_catalog.length(v_new_digits) = 10 then
          v_new_phone10 := v_new_digits;
        else
          v_new_phone10 := null;
        end if;

        -- A conflicting application number must not block approval.
        if v_new_phone10 is not null and not exists (
          select 1
          from public.profiles p
          where p.id <> new.user_id
            and (
              case
                when pg_catalog.length(pg_catalog.regexp_replace(coalesce(p.phone, ''), '[^0-9]', '', 'g')) = 11
                     and pg_catalog.left(pg_catalog.regexp_replace(coalesce(p.phone, ''), '[^0-9]', '', 'g'), 1) in ('7', '8')
                  then pg_catalog.right(pg_catalog.regexp_replace(coalesce(p.phone, ''), '[^0-9]', '', 'g'), 10)
                when pg_catalog.length(pg_catalog.regexp_replace(coalesce(p.phone, ''), '[^0-9]', '', 'g')) = 10
                  then pg_catalog.regexp_replace(coalesce(p.phone, ''), '[^0-9]', '', 'g')
                else null
              end
            ) = v_new_phone10
        ) then
          v_driver_phone := new.phone;
        end if;
      end if;

      update public.profiles
      set role = 'driver'
      where id = new.user_id;

      insert into public.driver_profiles (
        driver_id, display_name, phone, experience,
        vehicle_make, vehicle_model, vehicle_color, vehicle_plate, vehicle_year,
        avatar_url, vehicle_photo_url, updated_at
      ) values (
        new.user_id, new.full_name, v_driver_phone, new.experience,
        new.vehicle_make, new.vehicle_model, new.vehicle_color, new.vehicle_plate, new.vehicle_year,
        new.avatar_url, new.vehicle_photo_url, now()
      )
      on conflict (driver_id) do update set
        display_name = excluded.display_name,
        phone = excluded.phone,
        experience = excluded.experience,
        vehicle_make = excluded.vehicle_make,
        vehicle_model = excluded.vehicle_model,
        vehicle_color = excluded.vehicle_color,
        vehicle_plate = excluded.vehicle_plate,
        vehicle_year = excluded.vehicle_year,
        avatar_url = excluded.avatar_url,
        vehicle_photo_url = excluded.vehicle_photo_url,
        updated_at = now();
    end if;
  elsif new.user_id is distinct from old.user_id
     or new.full_name is distinct from old.full_name
     or new.phone is distinct from old.phone
     or new.experience is distinct from old.experience
     or new.vehicle_make is distinct from old.vehicle_make
     or new.vehicle_model is distinct from old.vehicle_model
     or new.vehicle_color is distinct from old.vehicle_color
     or new.vehicle_plate is distinct from old.vehicle_plate
     or new.vehicle_year is distinct from old.vehicle_year
     or new.avatar_url is distinct from old.avatar_url
     or new.vehicle_photo_url is distinct from old.vehicle_photo_url
     or new.status is distinct from old.status then
    raise exception 'Недопустимое изменение заявки';
  end if;
  return new;
end;
$function$;
