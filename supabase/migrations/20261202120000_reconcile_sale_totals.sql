-- Reconciliación de totales de venta: detiene la duplicación de filas hijas y sana el histórico.
--
-- Síntoma del dueño: en Reportes, el total de una venta no concuerda con los productos que
-- muestra el detalle del ticket.
--
-- Causa medida en producción (MARE, a359f329-d5ea-4d97-8e42-f1d1a7bdc37a, 164 ventas / 90 días,
-- medido 2026-12-06 con scripts/query-sql.mjs): 3.051 filas en `sale_items` para 1.232 líneas
-- reales y 643 filas en `payments` para 215 pagos reales. `sales.total` siempre fue correcto
-- (lo escribe `palmyra_record_sale`, que rechaza payloads cuya suma de líneas difiera del total:
-- `total_mismatch`). El detalle del ticket suma TODAS las filas, incluidas las copias, así que
-- muestra 2-3x el importe real. La hipótesis de la tasa de cambio CUP/USD fue descartada: las
-- copias son contenido-idénticas y el ratio 412700/127650 corresponde a 55 filas por 18 líneas.
--
-- Mecanismo (bucle de eco entre el pull y el journal):
--   1. El pull conserva la PK cloud como id local de la línea (`pull/mappers.ts:94`).
--   2. Al re-importar, el id local se renombra a `<ventaCloudUuid>:item:<lineaCloudUuid>`
--      (`localDb/importLegacy.ts:103`, `localDb/hotPaths.ts:399`).
--   3. Como eso no es un UUID, el materializador deriva una PK nueva con
--      `private.materialize_uuid_text` = md5('palmyra-materialize:v1:<empresa>:<tabla>:<raw>').
--   4. `on conflict (id) do update` nunca colisiona con la fila original: inserta una copia.
--      En cada viaje pull->push nacen más copias (autoamplificación; 1.819 -> 1.821 en 2 días).
--   En `payments` el raw es posicional (`<venta>:pay:<índice>`) y el RPC insertaba pagos con
--   `gen_random_uuid()`, así que tampoco colisionaban.
--
-- Verificación del mecanismo (2026-12-06, reconstruyendo la PK con la fórmula exacta de
-- `materialize_uuid_text`): los 1.821 `row_id` distintos que el journal registró para
-- `sale_items` tienen todos la forma `<ventaUuid>:item:<hijoUuid>`, y el `<hijoUuid>` embebido
-- EXISTE como PK de una línea de esa misma venta en 1.821/1.821 casos (1.230 v4 de la
-- importación + 591 v5 de un eco previo). 1.230 + 1.821 = 3.051 filas: las observadas. Ningún
-- token resultó posicional ni índice de arreglo; siempre era un id ya materializado que el
-- cliente volvía a envolver y el servidor hashheaba de nuevo. El lado escritor se corrige en
-- `src/services/localDb/importLegacy.ts`, `src/services/localDb/hotPaths.ts` y
-- `src/modules/pos/utils/checkoutUtils.ts` (un id con forma de UUID viaja desnudo). Esta
-- migración además protege a las versiones ya instaladas que siguen enviando el envuelto.

-- Este migration:
--   A) Rompe el bucle: `private.materialize_id_text` reutiliza la PK cloud ya existente cuando
--      el raw local lleva embebido ese id, o la canónica registrada tras el saneo.
--   B) Sana el histórico borando solo las filas cuya PK es exactamente la firma del
--      materializador y cuyo original sobrevive en la misma venta.
--   C) Corrige el etiquetado de moneda de tickets cobrados en CUP/MN a tasa 1 y marcados 'USD'.
--
-- NO toca `sales.total` (es la cifra buena). NO toca `stock_movements` (medido limpio: 908
-- huecos, 908 filas). Idempotente: ejecutarlo dos veces no borra nada nuevo.

-- ------------------------------------------------------------------
-- A) Tabla de equivalencias y guardia anti-eco
-- ------------------------------------------------------------------

create table if not exists private.materialized_id_alias (
  company_id uuid not null,
  cloud_table text not null,
  alias_id uuid not null,
  canonical_id uuid not null,
  raw_id text,
  created_at timestamptz not null default timezone('utc', now()),
  primary key (company_id, cloud_table, alias_id)
);

create index if not exists materialized_id_alias_raw_idx
  on private.materialized_id_alias (cloud_table, raw_id);

comment on table private.materialized_id_alias is
  'PKs que el materializador derivaba para filas hijas de venta y la fila canónica que las sustituye. Evita que un journal local obsoleto reinserte una copia ya sanada.';

-- Id embebido en un raw de forma `<padreUuid>:item|pay:<hijoUuid>`, o la canónica registrada
-- para el id que el materializador habría derivado de ese raw. Null si no aplica.
create or replace function private.materialize_sibling_id_text(
  p_company_id uuid,
  p_cloud_table text,
  p_raw text
)
returns uuid
language plpgsql
stable
set search_path = pg_catalog, private, public
as $fn$
declare
  v_uuid_re text := '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
  v_raw text := btrim(coalesce(p_raw, ''));
  v_parent uuid;
  v_segment text;
  v_child uuid;
  v_derived text;
  v_found uuid;
begin
  if p_company_id is null or v_raw = '' then
    return null;
  end if;

  if v_raw ~* ('^' || v_uuid_re || ':(item|pay):' || v_uuid_re || '$') then
    v_parent := split_part(v_raw, ':', 1)::uuid;
    v_segment := split_part(v_raw, ':', 2);
    v_child := split_part(v_raw, ':', 3)::uuid;

    if v_segment = 'item' and p_cloud_table = 'sale_items' then
      -- La línea ya existe en la nube con esa PK: el journal debe actualizarla, no crear otra.
      select si.id into v_found
      from public.sale_items si
      join public.sales s on s.id = si.sale_id
      where si.id = v_child and si.sale_id = v_parent and s.company_id = p_company_id;
    elsif v_segment = 'pay' and p_cloud_table = 'payments' then
      select p.id into v_found
      from public.payments p
      where p.id = v_child and p.sale_id = v_parent and p.company_id = p_company_id;
    end if;

    if v_found is not null then
      return v_found;
    end if;
  end if;

  -- Raw posicional (`<venta>:pay:0`) o eco ya sanado: si el id que se iba a derivar está
  -- registrado como alias, se redirige a la fila canónica en lugar de insertar una copia.
  v_derived := private.materialize_uuid_text(p_company_id, p_cloud_table, v_raw);
  if v_derived is null then
    return null;
  end if;
  select a.canonical_id into v_found
  from private.materialized_id_alias a
  where a.company_id = p_company_id
    and a.cloud_table = p_cloud_table
    and a.alias_id = v_derived::uuid;
  return v_found;
end;
$fn$;

-- Versión con la guardia anti-eco. Firma, volatilidad y visibilidad idénticas a la original
-- (20261123150000_local_change_materializer.sql:169). Única diferencia: antes de derivar md5
-- se pregunta por una PK cloud ya existente. Todas las demás tablas conservan el comportamiento.
create or replace function private.materialize_id_text(p_company_id uuid, p_cloud_table text, p_raw text)
returns text
language plpgsql
stable
set search_path = pg_catalog, private, public
as $fn$
declare
  v_rel regclass;
  v_type text;
  v_sibling uuid;
begin
  if p_raw is null or btrim(p_raw) = '' then
    return null;
  end if;
  v_rel := to_regclass(format('public.%I', p_cloud_table));
  if v_rel is null then
    return private.materialize_uuid_text(p_company_id, p_cloud_table, p_raw);
  end if;
  select format_type(a.atttypid, null) into v_type
  from pg_attribute a
  where a.attrelid = v_rel and a.attname = 'id' and not a.attisdropped;
  if v_type is null or v_type in ('text', 'character varying', 'character') then
    return left(btrim(p_raw), 200);
  end if;
  v_sibling := private.materialize_sibling_id_text(p_company_id, p_cloud_table, p_raw);
  if v_sibling is not null then
    return v_sibling::text;
  end if;
  return private.materialize_uuid_text(p_company_id, p_cloud_table, p_raw);
end;
$fn$;

revoke all on function private.materialize_sibling_id_text(uuid, text, text) from public, anon, authenticated;
revoke all on function private.materialize_id_text(uuid, text, text) from public, anon, authenticated;

-- ------------------------------------------------------------------
-- B) Saneo de filas espejo
-- ------------------------------------------------------------------
--
-- `private.materialize_uuid_text` fija los semiversos 5 y a, así que la PK de un eco cumple
-- `^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$` y es exactamente
-- md5('palmyra-materialize:v1:<empresa>:<tabla>:<venta>:<segmento>:<hermana>'). La firma
-- identifica el espejo sin ambigüedad; el contenido no sirve (existen líneas idénticas
-- legítimas: 5150 y 3250 CUP repetidas en el mismo ticket).

do $heal$
declare
  v_alias_items bigint := 0;
  v_alias_payments bigint := 0;
  v_deleted_items bigint := 0;
  v_deleted_payments bigint := 0;
  v_subtotals bigint := 0;
begin
  -- B.1 lineas: cadena eco -> eco -> ... -> fila no derivada (la que sobrevive).
  with recursive rows as (
    select si.id, si.sale_id, s.company_id,
           (si.id::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$') as derived
    from public.sale_items si
    join public.sales s on s.id = si.sale_id
  ), seed as (
    select d.sale_id, d.company_id, d.id as echo_id, k.id as next_id
    from rows d
    join rows k on k.sale_id = d.sale_id and k.id <> d.id
    cross join lateral (
      select substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-5' || substr(h, 14, 3)
             || '-a' || substr(h, 18, 3) || '-' || substr(h, 21, 12) as shaped
      from (
        select md5('palmyra-materialize:v1:' || d.company_id::text || ':sale_items:'
                   || d.sale_id::text || ':item:' || k.id::text) as h
      ) hh
    ) c
    where d.derived and c.shaped = d.id::text
  ), chain(echo_id, cur_id, depth) as (
    select echo_id, next_id, 1 from seed
    union all
    select ch.echo_id, sd.next_id, ch.depth + 1
    from chain ch
    join seed sd on sd.echo_id = ch.cur_id
    where ch.depth < 8 and sd.next_id <> ch.echo_id
  ), resolved as (
    select distinct on (ch.echo_id) ch.echo_id, ch.cur_id as keep_id
    from chain ch
    join rows r on r.id = ch.cur_id
    where not r.derived
    order by ch.echo_id, ch.depth
  )
  insert into private.materialized_id_alias (company_id, cloud_table, alias_id, canonical_id, raw_id)
  select s.company_id, 'sale_items', s.echo_id, r.keep_id,
         s.sale_id::text || ':item:' || r.keep_id::text
  from seed s
  join resolved r on r.echo_id = s.echo_id
  on conflict (company_id, cloud_table, alias_id)
    do update set canonical_id = excluded.canonical_id, raw_id = excluded.raw_id;
  get diagnostics v_alias_items = row_count;

  -- B.2a Re-punteo defensivo. Medido el 2026-12-06: 0 garantías, 0 devoluciones,
  -- 0 comisiones y 0 seriales cuelgan de los ecos, así que hoy el `DELETE` no
  -- toca nada. Pero `warranties.sale_item_id` y `sales_return_items.sale_item_id`
  -- son RESTRICT: una sola garantía futura sobre un eco abortaría la migración
  -- completa y el histórico quedaría sin sanar a medias. Se reasigna a la canónica
  -- y lo que aún dependa de un eco simplemente no se borra.
  update public.warranties w
  set sale_item_id = a.canonical_id
  from private.materialized_id_alias a
  where a.cloud_table = 'sale_items' and a.company_id = w.company_id
    and w.sale_item_id = a.alias_id
    and exists (select 1 from public.sale_items k where k.id = a.canonical_id);

  update public.sales_return_items ri
  set sale_item_id = a.canonical_id
  from private.materialized_id_alias a
  where a.cloud_table = 'sale_items' and ri.sale_item_id = a.alias_id
    -- `sales_return_items_return_id_sale_item_id_key` es UNIQUE: si la devolución
    -- ya apunta a la canónica, el eco es la copia y no se reasigna.
    and not exists (select 1 from public.sales_return_items k
                    where k.return_id = ri.return_id and k.sale_item_id = a.canonical_id)
    and exists (select 1 from public.sale_items k where k.id = a.canonical_id);

  update public.commissions c
  set sale_item_id = a.canonical_id
  from private.materialized_id_alias a
  where a.cloud_table = 'sale_items' and a.company_id = c.company_id
    and c.sale_item_id = a.alias_id
    and exists (select 1 from public.sale_items k where k.id = a.canonical_id);

  update public.product_serials ps
  set sale_item_id = a.canonical_id
  from private.materialized_id_alias a
  where a.cloud_table = 'sale_items' and a.company_id = ps.company_id
    and ps.sale_item_id = a.alias_id
    and exists (select 1 from public.sale_items k where k.id = a.canonical_id);

  -- B.2 Solo se borran los ecos cuya canónica sigue viva y que ya no sostienen
  -- nada: la suma de líneas del ticket vuelve a `sales.total` sin perder una
  -- línea real ni dejar una garantía o devolución huérfana.
  delete from public.sale_items si
  using (
    select distinct a.alias_id
    from private.materialized_id_alias a
    where a.cloud_table = 'sale_items'
      and exists (select 1 from public.sale_items k where k.id = a.canonical_id)
      and not exists (select 1 from public.warranties w where w.sale_item_id = a.alias_id)
      and not exists (select 1 from public.sales_return_items ri where ri.sale_item_id = a.alias_id)
      and not exists (select 1 from public.product_serials ps where ps.sale_item_id = a.alias_id)
  ) d
  where si.id = d.alias_id;
  get diagnostics v_deleted_items = row_count;

  -- B.3 pagos espejo: PK derivada + hermana identica no derivada en el mismo ticket.
  -- Regla de cobertura: solo se elimina mientras la suma que queda (pagos no derivadas +
  -- derivadas sin hermana) siga cubriendo `sales.total`. Los tickets cuyo cobro real vive
  -- únicamente en filas derivadas no se tocan.
  with prows as (
    select p.id, p.sale_id, p.company_id, p.method, p.currency_code, p.amount, p.exchange_rate,
           (p.id::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$') as derived
    from public.payments p
  ), twin as (
    select d.id as mirror_id, k.id as keep_id
    from prows d
    cross join lateral (
      select k.id
      from prows k
      where k.sale_id = d.sale_id and not k.derived
        and k.method = d.method
        and k.currency_code = d.currency_code
        and k.amount = d.amount
        and k.exchange_rate = d.exchange_rate
      order by k.id
      limit 1
    ) k
    where d.derived
  ), pool as (
    select s.id as sale_id, s.total,
           coalesce(sum(p.amount * p.exchange_rate) filter (where t.mirror_id is null), 0) as kept_base
    from public.sales s
    join prows p on p.sale_id = s.id
    left join twin t on t.mirror_id = p.id
    group by s.id, s.total
  ), queue as (
    select t.mirror_id, t.keep_id, p.company_id, p.sale_id,
           sum(p.amount * p.exchange_rate) over (
             partition by p.sale_id
           ) as mirrors_base,
           sum(p.amount * p.exchange_rate) over (
             partition by p.sale_id order by t.mirror_id
             rows between unbounded preceding and current row
           ) as cum_removed,
           po.kept_base, po.total
    from twin t
    join prows p on p.id = t.mirror_id
    join pool po on po.sale_id = p.sale_id
  )
  insert into private.materialized_id_alias (company_id, cloud_table, alias_id, canonical_id, raw_id)
  select company_id, 'payments', mirror_id, keep_id, sale_id::text || ':pay:' || keep_id::text
  from queue
  where kept_base + mirrors_base - cum_removed >= total - 0.01
  on conflict (company_id, cloud_table, alias_id)
    do update set canonical_id = excluded.canonical_id, raw_id = excluded.raw_id;
  get diagnostics v_alias_payments = row_count;

  delete from public.payments p
  using (
    select distinct a.alias_id
    from private.materialized_id_alias a
    where a.cloud_table = 'payments'
      and exists (select 1 from public.payments k where k.id = a.canonical_id)
  ) d
  where p.id = d.alias_id;
  get diagnostics v_deleted_payments = row_count;

  -- B.4 `sales.subtotal` acompana a las lineas sanadas. Es informativo; `total` no se toca.
  with lineas as (
    select si.sale_id, sum(si.line_total) as sum_total
    from public.sale_items si
    group by si.sale_id
  )
  update public.sales s
  set subtotal = round(l.sum_total)
  from lineas l
  where s.id = l.sale_id
    and s.subtotal is not null
    and abs(s.subtotal - l.sum_total) > 0.01
    and lower(coalesce(nullif(s.currency_code, ''), 'CUP')) in ('cup', 'mn');
  get diagnostics v_subtotals = row_count;

  raise notice 'reconcile_sale_totals: alias lineas=%, lineas borradas=%, alias pagos=%, pagos borrados=%, subtotales corregidos=%',
    v_alias_items, v_deleted_items, v_alias_payments, v_deleted_payments, v_subtotals;
end
$heal$;

-- ------------------------------------------------------------------
-- C) Moneda real del ticket
-- ------------------------------------------------------------------
--
-- 158 de las 164 ventas de MARE están etiquetadas 'USD' con todos sus pagos en CUP a tasa 1.
-- No altera importes: `total` ya estaba expresado en la moneda base (la de tasa 1). Solo se
-- retoca la etiqueta cuando la evidencia de los pagos es inequívoca y el tenant es CUP/MN.
update public.sales s
set currency_code = (
  select case when bool_and(p.currency_code = 'MN') then 'MN' else 'CUP' end
  from public.payments p
  where p.sale_id = s.id
)
where coalesce(nullif(s.currency_code, ''), 'USD') not in ('CUP', 'MN')
  and exists (select 1 from public.payments p where p.sale_id = s.id)
  and not exists (
    select 1 from public.payments p
    where p.sale_id = s.id and (p.exchange_rate <> 1 or p.currency_code not in ('CUP', 'MN'))
  )
  and exists (
    select 1 from public.companies c
    where c.id = s.company_id and c.default_currency_code in ('CUP', 'MN')
  );
