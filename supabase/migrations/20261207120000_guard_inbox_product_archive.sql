-- ---------------------------------------------------------------------------
-- Blindaje de catálogo: la bandeja no puede archivar productos con existencias.
--
-- Contexto: un restablecimiento de catálogo (o un dispositivo que conservó ese
-- estado) reenvió `upsert` de productos con status='archived'. El materializador
-- aplica `status = excluded.status` sin comparar antigüedad, así que cualquier
-- equipo con copia vieja rearchivaba el catálogo completo de la empresa y solo
-- quedaban visibles los productos reactivados.
--
-- El archivado legítimo SIEMPRE llega como `op = 'delete'` (o por el RPC
-- `palmyra_archive_product`), nunca como upsert. Por eso aquí solo se neutraliza
-- el `status` archivado dentro de un `upsert` cuando el producto todavía tiene
-- existencias en `stock_balances`; el producto sigue visible y su inventario no
-- se oculta. Los `delete` explícitos no se tocan.
--
-- Aditiva e idempotente.
begin;

create or replace function public.guard_inbox_product_archive()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_status text;
begin
  if new.table_name <> 'products' or new.op <> 'upsert' then
    return new;
  end if;

  v_status := lower(btrim(coalesce(new.payload -> 'row' ->> 'status', '')));
  if v_status not in ('archived', 'inactive', 'inactivo') then
    return new;
  end if;

  if exists (
    select 1
    from public.stock_balances sb
    where sb.company_id = new.company_id
      and sb.product_id::text = btrim(new.row_id)
      and sb.quantity > 0
  ) then
    new.payload := jsonb_set(new.payload, '{row,status}', '"active"'::jsonb, true);
  end if;

  return new;
end;
$function$;

revoke all on function public.guard_inbox_product_archive() from public, anon, authenticated;

drop trigger if exists guard_inbox_product_archive on public.local_change_inbox;
create trigger guard_inbox_product_archive
  before insert on public.local_change_inbox
  for each row
  execute function public.guard_inbox_product_archive();

commit;
