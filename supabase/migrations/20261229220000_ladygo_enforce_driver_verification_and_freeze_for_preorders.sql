create or replace function public.ladygo_get_available_preorders()
returns setof jsonb
language plpgsql
stable
security definer
set search_path to ''
as $function$
begin
  if auth.uid() is null or not exists(
    select 1
    from public.profiles p
    join public.driver_applications da on da.user_id=p.id and da.status='approved'
    join public.driver_profiles dp on dp.driver_id=p.id
    where p.id=auth.uid() and p.role='driver'
  ) then
    raise exception 'Only verified drivers can browse preorders';
  end if;

  -- Keep the driver's dashboard usable while frozen, but never offer
  -- a reservation list that the driver cannot act on.
  if public.ladygo_driver_is_frozen(auth.uid()) then
    return;
  end if;

  return query
  select jsonb_build_object(
    'id',o.id,'pickup_address',o.pickup_address,'destination_address',o.destination_address,
    'pickup_lat',o.pickup_lat,'pickup_lng',o.pickup_lng,'destination_lat',o.destination_lat,'destination_lng',o.destination_lng,
    'route_stops',o.route_stops,'scheduled_at',o.scheduled_at,'tariff_id',o.tariff_id,'payment_method',o.payment_method,
    'estimated_price_rub',coalesce(o.price_rub,o.estimated_price_rub),'price_rub',coalesce(o.price_rub,o.estimated_price_rub),
    'status',o.status,'created_at',o.created_at,'driver_id',o.driver_id
  )
  from public.orders o
  where o.status='new' and o.driver_id is null
    and o.scheduled_at between now()+interval '30 minutes' and now()+interval '3 days'
    and not exists(
      select 1 from public.orders a
      where a.driver_id=auth.uid() and a.status in ('accepted','arrived','in_progress')
    )
    and not exists(
      select 1 from public.orders r
      where r.driver_id=auth.uid() and r.status='new' and r.scheduled_at is not null
    )
  order by o.scheduled_at asc
  limit 100;
end;
$function$;

create or replace function public.ladygo_reserve_preorder(p_order_id uuid)
returns public.orders
language plpgsql
security definer
set search_path to 'public','pg_temp'
as $function$
declare
  v_order public.orders%rowtype;
begin
  if auth.uid() is null or not exists(
    select 1
    from public.profiles p
    join public.driver_applications da on da.user_id=p.id and da.status='approved'
    join public.driver_profiles dp on dp.driver_id=p.id
    where p.id=auth.uid() and p.role='driver'
  ) then
    raise exception 'Только проверенный водитель может бронировать предзаказ';
  end if;

  if public.ladygo_driver_is_frozen(auth.uid()) then
    raise exception 'Водитель заморожен и не может бронировать предзаказы.';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(auth.uid()::text,0));

  if exists(
    select 1 from public.orders
    where driver_id=auth.uid() and status in ('accepted','arrived','in_progress')
  ) or exists(
    select 1 from public.orders
    where driver_id=auth.uid() and status='new' and scheduled_at is not null
  ) then
    raise exception 'У вас уже есть активная поездка или забронированный предзаказ';
  end if;

  update public.orders
  set driver_id=auth.uid()
  where id=p_order_id and status='new' and driver_id is null
    and scheduled_at between now()+interval '30 minutes' and now()+interval '3 days'
  returning * into v_order;

  if not found then
    raise exception 'Этот предзаказ уже забронирован или недоступен';
  end if;
  return v_order;
end;
$function$;

create or replace function public.ladygo_start_preorder(p_order_id uuid)
returns public.orders
language plpgsql
security definer
set search_path to 'public','pg_temp'
as $function$
declare
  v_order public.orders%rowtype;
begin
  if auth.uid() is null or not exists(
    select 1
    from public.profiles p
    join public.driver_applications da on da.user_id=p.id and da.status='approved'
    join public.driver_profiles dp on dp.driver_id=p.id
    where p.id=auth.uid() and p.role='driver'
  ) then
    raise exception 'Только проверенный водитель может начать предзаказ';
  end if;

  if public.ladygo_driver_is_frozen(auth.uid()) then
    raise exception 'Водитель заморожен и не может начать предзаказ.';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(auth.uid()::text,0));

  update public.orders o
  set status='accepted'
  where o.id=p_order_id and o.driver_id=auth.uid() and o.status='new'
    and o.scheduled_at between now()-interval '15 minutes' and now()+interval '60 minutes'
    and not exists(
      select 1 from public.orders active
      where active.driver_id=auth.uid()
        and active.id<>o.id
        and active.status in ('accepted','arrived','in_progress')
    )
  returning o.* into v_order;

  if not found then
    raise exception 'Начать поездку можно только с подтверждённого предзаказа — за час до подачи или в течение 15 минут после неё, когда нет другой активной поездки';
  end if;

  return v_order;
end;
$function$;

revoke all on function public.ladygo_get_available_preorders() from public,anon;
grant execute on function public.ladygo_get_available_preorders() to authenticated;
revoke all on function public.ladygo_reserve_preorder(uuid) from public,anon;
grant execute on function public.ladygo_reserve_preorder(uuid) to authenticated;
revoke all on function public.ladygo_start_preorder(uuid) from public,anon;
grant execute on function public.ladygo_start_preorder(uuid) to authenticated;
