-- Limpieza de traslados heredados duplicados/espejo (solo documentos sin
-- movimientos de inventario). Medido en producción el 2026-12-06:
--
--  * 368 documentos en `transfers`; solo 94 tienen el par de movimientos
--    (`transfer_out` + `transfer_in`) que crea `palmyra_transfer_inventory`.
--  * 75 líneas de `transfer_items` quedaron en `failed`
--    (`parent_not_materialized:transfers`): el padre no existía cuando se
--    agotaron los 5 reintentos (sus almacenes aún no habían materializado) y
--    hoy el padre sí existe pero vacío. Verificado: cada una de esas 75 líneas
--    tiene un documento gemelo NO derivado, mismo origen, destino, producto y
--    cantidad, sin movimientos. Son duplicados de documentos ya materializados;
--    reencolarlas crearía líneas repetidas.
--  * 48 documentos con id derivado del materializador (firma v5-a) sin
--    movimientos, con cada línea cubierta por un gemelo no derivado de la
--    misma empresa/origen/destino/producto/cantidad (y mismo lote cuando lo hay).
--  * 18 documentos no derivados de lote sin movimientos; 17 tienen todas sus
--    líneas cubiertas por documentos del mismo lote CON movimientos. El
--    restante conserva una línea sin gemelo y se deja (evidencia de una línea
--    local que nunca se posteó).
--
-- No se toca ningún documento con movimientos de inventario ni ninguna línea
-- sin gemelo. `transfer_items` cae por ON DELETE CASCADE. Idempotente.

begin;

do $cleanup$
declare
  v_derived text := '^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$';
  v_skipped int := 0;
  v_shells int := 0;
  v_echo int := 0;
  v_batch int := 0;
begin
  -- 1) Journal: líneas huérfanas que ya existen en un documento gemelo.
  with changed as (
    update public.local_change_inbox i
       set status = 'skipped',
           processed_at = timezone('utc', now()),
           error = 'duplicado_de_traslado_heredado: la línea ya existe en un documento idéntico sin movimientos'
     where i.table_name = 'transfer_items'
       and i.status = 'failed'
       and i.error = 'parent_not_materialized:transfers'
       and i.payload->'row'->>'transfer_id' ~* '^[0-9a-f-]{36}$'
       and exists (
         select 1 from public.transfers parent
          where parent.id = (i.payload->'row'->>'transfer_id')::uuid
       )
       and not exists (
         select 1 from public.transfer_items ti
          where ti.transfer_id = (i.payload->'row'->>'transfer_id')::uuid
       )
       and exists (
         select 1
           from public.transfers parent
           join public.transfers k on k.company_id = parent.company_id
                                  and k.id <> parent.id
                                  and k.origin_warehouse_id = parent.origin_warehouse_id
                                  and k.destination_warehouse_id = parent.destination_warehouse_id
           join public.transfer_items ki on ki.transfer_id = k.id
          where parent.id = (i.payload->'row'->>'transfer_id')::uuid
            and ki.product_id = (i.payload->'row'->>'product_id')::uuid
            and ki.quantity = (i.payload->'row'->>'quantity')::numeric
            and not (k.id::text ~ v_derived)
            and not exists (select 1 from public.stock_movements m where m.reference_id = k.id)
       )
    returning 1
  )
  select count(*) into v_skipped from changed;

  -- 2) Documentos espejo vacíos (padres de las líneas recién saltadas).
  with gone as (
    delete from public.transfers t
     where t.id::text ~ v_derived
       and not exists (select 1 from public.transfer_items ti where ti.transfer_id = t.id)
       and not exists (select 1 from public.stock_movements m where m.reference_id = t.id)
    returning 1
  )
  select count(*) into v_shells from gone;

  -- 3) Ecos derivados sin movimientos con todas sus líneas cubiertas.
  with gone as (
    delete from public.transfers t
     where t.id::text ~ v_derived
       and exists (select 1 from public.transfer_items ti where ti.transfer_id = t.id)
       and not exists (select 1 from public.stock_movements m where m.reference_id = t.id)
       and not exists (
         select 1 from public.transfer_items ti
          where ti.transfer_id = t.id
            and not exists (
              select 1
                from public.transfers k
                join public.transfer_items ki on ki.transfer_id = k.id
               where k.id <> t.id
                 and k.company_id = t.company_id
                 and k.origin_warehouse_id = t.origin_warehouse_id
                 and k.destination_warehouse_id = t.destination_warehouse_id
                 and not (k.id::text ~ v_derived)
                 and (t.batch_id is null or k.batch_id = t.batch_id)
                 and ki.product_id = ti.product_id
                 and ki.quantity = ti.quantity
                 and not exists (select 1 from public.stock_movements m where m.reference_id = k.id)
            )
       )
    returning 1
  )
  select count(*) into v_echo from gone;

  -- 4) Duplicados de lote sin movimientos cubiertos por documentos movidos.
  with gone as (
    delete from public.transfers t
     where t.batch_id is not null
       and not (t.id::text ~ v_derived)
       and exists (select 1 from public.transfer_items ti where ti.transfer_id = t.id)
       and not exists (select 1 from public.stock_movements m where m.reference_id = t.id)
       and not exists (
         select 1 from public.transfer_items ti
          where ti.transfer_id = t.id
            and not exists (
              select 1
                from public.transfers k
                join public.transfer_items ki on ki.transfer_id = k.id
               where k.batch_id = t.batch_id
                 and k.id <> t.id
                 and ki.product_id = ti.product_id
                 and ki.quantity = ti.quantity
                 and exists (select 1 from public.stock_movements m where m.reference_id = k.id)
            )
       )
    returning 1
  )
  select count(*) into v_batch from gone;

  raise notice 'cleanup_transfers: journal_skip=%, shells_vacios=%, ecos_derivados=%, duplicados_lote=%',
    v_skipped, v_shells, v_echo, v_batch;
end
$cleanup$;

commit;
