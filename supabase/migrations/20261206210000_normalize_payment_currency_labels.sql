begin;

-- Medición previa (2026-12-06): el único pago inconsistente es el de la venta
-- 887cebf9 (JEMA, base CUP): 3000 CUP + 3000 "USD" con exchange_rate = 1.
-- El ticket suma 6000 y todo se pagó 1:1; la moneda extranjera es una etiqueta
-- errónea, no un cobro en divisa (ningún pago usa tasa distinta de 1).
-- Regla conservadora: solo reetiqueta pagos cuando el ticket completo se pagó
-- a tasa 1, la moneda de la venta ya es la base y la suma cubre el total exacto.
create or replace function private.normalize_payment_currency_labels()
returns void language plpgsql security definer
set search_path = pg_catalog, public, private, pg_temp
as $fn$
declare v_rows int := 0;
begin
  with relabel as (
    update public.payments p
       set currency_code = c.default_currency_code,
           updated_at = timezone('utc', now())
      from public.companies c, public.sales s
     where c.id = p.company_id
       and s.id = p.sale_id
       and s.company_id = c.id
       and c.default_currency_code in ('CUP', 'MN')
       and s.status in ('completed', 'refunded')
       and s.currency_code = c.default_currency_code
       and p.currency_code is distinct from c.default_currency_code
       and coalesce(p.exchange_rate, 1) = 1
       and not exists (
         select 1 from public.payments q
          where q.sale_id = s.id and coalesce(q.exchange_rate, 1) <> 1
       )
       and s.total > 0
       and abs(s.total - (
         select coalesce(sum(q.amount * coalesce(q.exchange_rate, 1)), 0)
           from public.payments q where q.sale_id = s.id
       )) <= 0.01
    returning 1
  ) select count(*) into v_rows from relabel;
  if v_rows > 0 then
    raise notice 'normalize_payment_currency_labels: % pagos reetiquetados', v_rows;
  end if;
end $fn$;

revoke all on function private.normalize_payment_currency_labels() from public, anon, authenticated;

select private.normalize_payment_currency_labels();

-- Un solo job de cron encadena ambas normalizaciones (pg_cron ejecuta un
-- comando por job): se conserva el nombre y se apunta al envoltorio.
create or replace function private.normalize_currency_consistency()
returns void language plpgsql security definer
set search_path = pg_catalog, public, private, pg_temp
as $fn$
begin
  perform private.normalize_sale_currency_and_totals();
  perform private.normalize_payment_currency_labels();
end $fn$;

revoke all on function private.normalize_currency_consistency() from public, anon, authenticated;

do $migration$
begin
  if to_regclass('cron.job') is not null then
    if exists (select 1 from cron.job where jobname = 'palmyra-normalize-sale-currency') then
      perform cron.unschedule('palmyra-normalize-sale-currency');
    end if;
    perform cron.schedule(
      'palmyra-normalize-sale-currency',
      '*/10 * * * *',
      'select private.normalize_currency_consistency();'
    );
  end if;
end
$migration$;

commit;
