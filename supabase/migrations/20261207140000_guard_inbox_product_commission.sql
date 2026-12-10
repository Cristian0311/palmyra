-- ---------------------------------------------------------------------------
-- Blindaje de comisiones: la bandeja debe publicar `commission_fixed` y no
-- puede poner a cero una comisión que la nube ya tiene.
--
-- Contexto: el journal local escribe la columna legada `commission_value`
-- (con `commission_type`), y el materializador solo lee `commission_fixed` /
-- `commission_percent` con `coalesce(..., 0)`. Resultado: cada upsert de
-- producto desde un dispositivo ponía la comisión en 0, incluso cuando la
-- nube tenía un salario válido.
--
-- Esta función, antes de insertar en la bandeja:
--  1. Traduce el valor legado a la columna canónica según `commission_type`.
--  2. Si el valor entrante es 0/vacío y la nube ya tiene una comisión positiva
--     de ese mismo tipo, conserva el valor de la nube. Un cambio legítimo a 0
--     pasa por `sync_product_secure`, que escribe primero en `products`; el
--     upsert del journal llega después con 0 y coincide con la nube.
--
-- Aditiva e idempotente.
begin;

create or replace function public.guard_inbox_product_commission()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_row jsonb;
  v_type text;
  v_raw text;
  v_fixed numeric;
  v_percent numeric;
  v_cloud_fixed numeric;
  v_cloud_percent numeric;
begin
  if new.table_name <> 'products' or new.op <> 'upsert' then
    return new;
  end if;

  v_row := new.payload -> 'row';
  if v_row is null or jsonb_typeof(v_row) <> 'object' then
    return new;
  end if;

  v_type := lower(btrim(coalesce(v_row ->> 'commission_type', 'fixed')));

  if v_type in ('percentage', 'percent', 'porcentaje') then
    -- Comisión porcentual: la columna canónica es commission_percent.
    v_raw := btrim(coalesce(v_row ->> 'commission_percent', ''));
    if v_raw !~ '^[0-9]+(\.[0-9]+)?$' then
      v_raw := btrim(coalesce(v_row ->> 'commission_value', ''));
    end if;
    if v_raw ~ '^[0-9]+(\.[0-9]+)?$' then
      v_percent := v_raw::numeric;
    end if;

    if coalesce(v_percent, 0) = 0 then
      select p.commission_percent into v_cloud_percent
      from public.products p
      where p.company_id = new.company_id
        and p.id::text = btrim(new.row_id);
      if coalesce(v_cloud_percent, 0) > 0 then
        v_percent := v_cloud_percent;
      end if;
    end if;

    if v_percent is not null then
      new.payload := jsonb_set(
        new.payload,
        '{row,commission_percent}',
        to_jsonb(v_percent),
        true
      );
    end if;

    return new;
  end if;

  -- Comisión fija (caso por defecto de los dispositivos): canónica es
  -- commission_fixed; el valor legado solo se usa si la canónica falta.
  v_raw := btrim(coalesce(v_row ->> 'commission_fixed', ''));
  if v_raw !~ '^[0-9]+(\.[0-9]+)?$' then
    v_raw := btrim(coalesce(v_row ->> 'commission_value', ''));
  end if;
  if v_raw ~ '^[0-9]+(\.[0-9]+)?$' then
    v_fixed := v_raw::numeric;
  end if;

  if coalesce(v_fixed, 0) = 0 then
    select p.commission_fixed into v_cloud_fixed
    from public.products p
    where p.company_id = new.company_id
      and p.id::text = btrim(new.row_id);
    if coalesce(v_cloud_fixed, 0) > 0 then
      v_fixed := v_cloud_fixed;
    end if;
  end if;

  new.payload := jsonb_set(
    new.payload,
    '{row,commission_fixed}',
    to_jsonb(coalesce(v_fixed, 0)),
    true
  );

  return new;
end;
$function$;

revoke all on function public.guard_inbox_product_commission() from public, anon, authenticated;

drop trigger if exists guard_inbox_product_commission on public.local_change_inbox;
create trigger guard_inbox_product_commission
  before insert on public.local_change_inbox
  for each row
  execute function public.guard_inbox_product_commission();

commit;
