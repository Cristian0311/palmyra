-- Normaliza la etiqueta de moneda y los totales truncados de ventas heredadas.
--
-- Contexto medido en producción (2026-12-06, MARE y JEMA):
--
--  * El `total` de una venta SIEMPRE está en la moneda base de la empresa:
--    `palmyra_record_sale` exige que la suma de `sale_items.line_total` sea el
--    total y convierte cada pago a base con `exchange_rate` (el excedente se
--    tolera como vuelto). La migración 20261202120000 ya reetiquetó 167 ventas
--    cuyos pagos eran CUP/MN a tasa 1, pero quedaron 4 ventas de MARE con pago
--    en efectivo USD a tasa de mercado (740/780/965) todavía etiquetadas USD
--    con el total en CUP. Un reporte agrupado por moneda las sumaba como si
--    fueran dólares.
--
--  * Una venta (1ef884fd) quedó con `total` = 600, exactamente el importe de
--    su PRIMERA línea, mientras sus 7 líneas suman 22.600 y el cobro fue de
--    29.200 CUP (22.600 + 6.600 de vuelto). El RPC actual rechazaría ese
--    payload (`total_mismatch`); es un residuo de la importación heredada.
--
-- Qué hace esta migración:
--   1. Reetiqueta a la moneda base solo cuando la evidencia es inequívoca:
--      el total cuadra con las líneas, el total convertido de los pagos cubre
--      el importe y existe al menos un pago en divisa a tasa > 1.
--   2. Corrige el total truncado solo cuando NO hay ambigüedad: el total
--      actual es exactamente una de las líneas, hay más de una línea, todos
--      los pagos están a tasa 1 y su suma cubre la suma de líneas. No toca
--      importes de ventas cuyo total es mayor que las líneas (ahí el dinero
--      cobrado es la referencia y las líneas están incompletas por origen).
--   3. Programa `private.normalize_sale_currency_and_totals()` cada 10 minutos:
--      el materializador vuelve a escribir `total`/`currency_code` desde el
--      payload de cada equipo, así que la corrección debe reaplicarse si un
--      dispositivo con estado viejo reenvía la fila. Es idempotente: cuando
--      la fila ya está normal, no actualiza nada.
--
-- Idempotente. Todo queda anotado en `sales.metadata.sale_currency_repair` y
-- `sales.metadata.sale_total_repair` con el valor anterior y la fecha.

begin;

create or replace function private.normalize_sale_currency_and_totals()
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, private, pg_temp
as $fn$
declare
  v_currency int := 0;
  v_totals int := 0;
begin
  -- 1) Etiqueta de moneda respaldada por pagos convertidos a base.
  with relabel as (
    update public.sales s
       set currency_code = c.default_currency_code,
           updated_at = timezone('utc', now()),
           metadata = coalesce(s.metadata, '{}'::jsonb)
                      || jsonb_build_object(
                           'sale_currency_repair',
                           jsonb_build_object(
                             'from', s.currency_code,
                             'to', c.default_currency_code,
                             'at', timezone('utc', now()),
                             'rule', 'total_en_moneda_base_confirmado_por_pagos'
                           )
                         )
      from public.companies c
     where c.id = s.company_id
       and c.default_currency_code in ('CUP', 'MN')
       and s.status in ('completed', 'refunded')
       and s.currency_code is distinct from c.default_currency_code
       and exists (select 1 from public.payments p where p.sale_id = s.id)
       and abs(s.total - coalesce(
             (select sum(si.line_total) from public.sale_items si where si.sale_id = s.id), -1
           )) <= 0.01
       and (select sum(p.amount * coalesce(p.exchange_rate, 1))
              from public.payments p where p.sale_id = s.id) >= s.total * 0.95
       and exists (
         select 1 from public.payments p
          where p.sale_id = s.id
            and p.currency_code is distinct from c.default_currency_code
            and coalesce(p.exchange_rate, 0) > 1
       )
    returning 1
  )
  select count(*) into v_currency from relabel;

  -- 2) Total truncado a una sola línea (residuo de importación heredada).
  with lines as (
    select si.sale_id, sum(si.line_total) as suma, count(*) as n
    from public.sale_items si
    group by si.sale_id
  ), fix as (
    update public.sales s
       set total = l.suma,
           updated_at = timezone('utc', now()),
           metadata = coalesce(s.metadata, '{}'::jsonb)
                      || jsonb_build_object(
                           'sale_total_repair',
                           jsonb_build_object(
                             'from', s.total,
                             'to', l.suma,
                             'at', timezone('utc', now()),
                             'rule', 'total_truncado_a_una_linea'
                           )
                         )
      from lines l, public.companies c
     where l.sale_id = s.id
       and c.id = s.company_id
       and l.n > 1
       and s.status = 'completed'
       and s.currency_code = c.default_currency_code
       and s.total < l.suma - 0.01
       and exists (
         select 1 from public.sale_items si
          where si.sale_id = s.id and abs(si.line_total - s.total) <= 0.01
       )
       and not exists (
         select 1 from public.payments p
          where p.sale_id = s.id and coalesce(p.exchange_rate, 1) <> 1
       )
       and coalesce(
             (select sum(p.amount * coalesce(p.exchange_rate, 1))
                from public.payments p where p.sale_id = s.id), 0
           ) >= l.suma - 0.01
    returning 1
  )
  select count(*) into v_totals from fix;

  if v_currency > 0 or v_totals > 0 then
    raise notice 'normalize_sale_currency_and_totals: etiquetas=% totales=%', v_currency, v_totals;
  end if;
end
$fn$;

revoke all on function private.normalize_sale_currency_and_totals() from public, anon, authenticated;

select private.normalize_sale_currency_and_totals();

do $migration$
begin
  if to_regclass('cron.job') is not null
     and not exists (select 1 from cron.job where jobname = 'palmyra-normalize-sale-currency') then
    perform cron.schedule(
      'palmyra-normalize-sale-currency',
      '*/10 * * * *',
      'select private.normalize_sale_currency_and_totals();'
    );
  end if;
end
$migration$;

commit;
