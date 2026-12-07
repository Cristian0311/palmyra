-- PENDIENTE DE APLICAR — no ejecutar sin autorización del dueño.
--
-- Dos defectos medidos en producción (2026-12-06) sobre `local_change_inbox`:
--
-- 1) `product_variants` fallaba SIEMPRE (24 filas, attempts = 1): el
--    materializador inserta (id, company_id, product_id, name, attributes,
--    active) y la tabla exige `sku NOT NULL` sin valor por defecto. El payload
--    del dispositivo SÍ trae un sku, pero el mapa SQL no lo copiaba, así que
--    cada variante quedaba muerta en el primer intento.
--
-- 2) `warehouses` cuyo id ya existe en la nube bajo OTRA empresa moría con
--    `company_id_immutable` (2 filas) y arrastraba sus turnos a
--    `cash_register_required` (3 filas). Rechazar una fila de otro inquilino
--    es correcto, pero la bandeja lo pintaba como pérdida de dato. Se marca
--    como `skipped` con motivo explícito.
--
-- Este parche no reescribe el materializador (≈2.000 líneas): completa el sku
-- con un trigger BEFORE INSERT/UPDATE y reetiqueta los rechazos legítimos.
-- Idempotente: se puede reejecutar sin duplicar objetos ni filas.
begin;

-- ---------------------------------------------------------------------------
-- 1. Sku de variante: derivado del id (único por fila y estable entre
--    reintentos), para que el índice (company_id, sku) nunca colisione.
-- ---------------------------------------------------------------------------
create or replace function private.fill_product_variant_sku()
returns trigger
language plpgsql
set search_path to 'public', 'private', 'pg_temp'
as $function$
begin
  if new.sku is null or btrim(new.sku) = '' then
    new.sku := 'VAR-' || replace(new.id::text, '-', '');
  end if;
  return new;
end;
$function$;

drop trigger if exists fill_product_variant_sku on public.product_variants;
create trigger fill_product_variant_sku
  before insert or update on public.product_variants
  for each row execute function private.fill_product_variant_sku();

-- ---------------------------------------------------------------------------
-- 2. Reenvía al materializador las variantes muertas: ahora materializan.
--    (El cron `palmyra-materialize-local-changes` las toma en ≤ 2 minutos.)
-- ---------------------------------------------------------------------------
update public.local_change_inbox
   set status = 'pending', attempts = 0, error = null, processed_at = null
 where table_name = 'product_variants'
   and status = 'failed'
   and error like '%null value in column "sku"%';

-- ---------------------------------------------------------------------------
-- 3. Rechazos correctos, no pérdidas.
-- ---------------------------------------------------------------------------
update public.local_change_inbox
   set status = 'skipped',
       error = 'foreign_company_row: el id ya existe en la nube bajo otra empresa'
 where table_name = 'warehouses'
   and status = 'failed'
   and error like '%company_id_immutable%';

update public.local_change_inbox i
   set status = 'skipped',
       error = 'foreign_warehouse: el turno apunta a un almacén de otra empresa'
 where i.table_name = 'cash_sessions'
   and i.status = 'failed'
   and i.error = 'cash_register_required'
   and exists (
     select 1
     from public.warehouses w
      where w.id::text = i.payload -> 'row' ->> 'warehouse_id'
        and w.company_id <> i.company_id
   );

-- Nota: `products / plan_products_limit` (10 filas) es la política del plan,
-- no un defecto de sincronización: se deja como `failed` para que el panel lo
-- muestre hasta que se amplíe el plan o se depuren esos productos.
-- Nota: las 75 líneas `transfer_items` muertas NO se reencolan: su payload
-- congelado apunta al id legado. El cliente 1.3.31 reemite cada línea con la
-- identidad de la operación y el materializador las acepta.

commit;
