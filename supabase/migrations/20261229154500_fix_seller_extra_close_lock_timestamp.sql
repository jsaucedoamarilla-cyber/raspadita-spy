create or replace function public.admin_close_raspadita_seller_extra_period(p_seller_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_period public.raspadita_seller_extra_periods%rowtype;
  v_now timestamptz;
  v_free integer := 0;
  v_wheel integer := 0;
  v_sold integer := 0;
begin
  perform 1 from public.raspadita_sellers where id = p_seller_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'No se encontró la vendedora.');
  end if;

  select * into v_period
  from public.raspadita_seller_extra_periods
  where seller_id = p_seller_id and closed_at is null
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'No existe un conteo abierto para esta vendedora.');
  end if;

  v_now := clock_timestamp();

  select count(*) into v_sold
  from public.raspadita_seller_assignments a
  where a.seller_id = p_seller_id and a.status = 'sold';

  select count(distinct a.ticket_number) into v_free
  from public.raspadita_seller_assignments a
  join public.boletas b on b.id = a.ticket_number
  where a.seller_id = p_seller_id
    and a.status = 'sold'
    and b.jugada = true
    and (
      lower(coalesce(b.tipo_premio, '')) like '%gratis%'
      or coalesce(b.resultado->>'free_play', 'false') = 'true'
    )
    and b.jugada_en >= v_period.started_at
    and b.jugada_en < v_now;

  select count(distinct a.ticket_number) into v_wheel
  from public.raspadita_seller_assignments a
  join public.ruleta_resultados w on w.boleta_id = a.ticket_number
  where a.seller_id = p_seller_id
    and a.status = 'sold'
    and upper(coalesce(w.estado, '')) = 'JUGADO'
    and w.jugado_en >= v_period.started_at
    and w.jugado_en < v_now;

  update public.raspadita_seller_extra_periods
  set closed_at = v_now, free_count = v_free, wheel_count = v_wheel
  where id = v_period.id;

  insert into public.raspadita_seller_extra_periods
    (seller_id, seller_name, period_number, started_at)
  values
    (p_seller_id, v_period.seller_name, v_period.period_number + 1, v_now);

  return jsonb_build_object(
    'ok', true,
    'seller_id', p_seller_id,
    'seller_name', v_period.seller_name,
    'period_number', v_period.period_number,
    'free_count', v_free,
    'wheel_count', v_wheel,
    'sold_count', v_sold,
    'closed_at', v_now,
    'next_period', v_period.period_number + 1
  );
end;
$$;

revoke all on function public.admin_close_raspadita_seller_extra_period(bigint) from public, anon, authenticated;
grant execute on function public.admin_close_raspadita_seller_extra_period(bigint) to service_role;
