-- ---------------------------------------------------------------------------
-- Blindaje de ventas en la bandeja: un upsert del journal nunca puede poner
-- una venta en 0 ni desatribuirla de su turno/empleado/cliente.
--
-- Contexto (auditoría 2026-12-14): el materializador
-- (`private.materializer`, rama `sales`) hace
--   total = coalesce(materialize_number(row,'total','total_amount'), 0)
--   currency_code = coalesce(..., 'USD')
--   status = ... else 'completed'
--   on conflict (id) do update set total = excluded.total, ... status = excluded.status
-- sin ninguna guarda. Un equipo con estado viejo (o un journal reintentado)
-- que reenvía la fila de una venta sin `total`, sin moneda, sin
-- `cash_session_id`/`employee_id`/`seller_user_id`, con `metadata: {}` o con
-- `status: completed` para una venta que la nube ya anuló, deja la venta en 0
-- USD y huérfana de turno en la nube. El cron de normalización no repara un
-- total 0 (exige una línea igual al total), y el pull LWW lo propaga a todos
-- los equipos: en Reportes el turno aparece con 0 ventas y solo sobrevive el
-- salario (la nómina se calcula de otra fuente).
--
-- Esta función, ANTES de insertar en la bandeja, cuando la venta ya existe en
-- la nube:
--   A. Conserva el `total` de la nube si el entrante viene ausente o <= 0 y la
--      nube tiene un total positivo.
--   B. Conserva `currency_code` si el entrante viene vacío.
--   C. Conserva `status='voided'` si la nube ya está anulada (anular es
--      irreversible; ningún journal viejo resucita la venta).
--   D. Conserva `cash_session_id`, `employee_id`, `seller_user_id`,
--      `customer_id` si el entrante los omite.
--   E. Conserva `created_at` si el entrante lo omite (no reescribe la fecha).
--   F. Fusiona `metadata` (nube || entrante) para no perder `ticket_id`,
--      `businessDate`, `legacy_transaction` ni `report_visibility` cuando el
--      payload llega con `{}` o sin claves.
--
-- Una venta NUEVA (sin fila en la nube) pasa intacta: el alta legítima la
-- sigue haciendo `palmyra_record_sale`. Aditiva e idempotente.
--
-- PENDIENTE DE APLICAR: no se ha ejecutado en producción; requiere
-- autorización explícita del dueño.
-- ---------------------------------------------------------------------------
begin;

create or replace function public.guard_inbox_sale_integrity()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_row jsonb;
  v_cloud_id text;
  v_cloud public.sales%rowtype;
  v_raw text;
  v_total numeric;
  v_meta jsonb;
begin
  if new.table_name <> 'sales' or new.op <> 'upsert' then
    return new;
  end if;

  v_row := new.payload -> 'row';
  if v_row is null or jsonb_typeof(v_row) <> 'object' then
    return new;
  end if;

  v_cloud_id := private.materialize_id_text(new.company_id, 'sales', new.row_id);
  if v_cloud_id is null then
    return new;
  end if;

  select * into v_cloud
  from public.sales s
  where s.id::text = v_cloud_id
    and s.company_id = new.company_id;
  if not found then
    return new;
  end if;

  -- A) total ausente o <= 0 no pisa un total positivo de la nube.
  v_raw := btrim(coalesce(v_row ->> 'total', v_row ->> 'total_amount', ''));
  if v_raw ~ '^-?[0-9]+(\.[0-9]+)?$' then
    v_total := v_raw::numeric;
  elsif v_raw ~ '^-?[0-9]+,[0-9]+$' then
    v_total := replace(v_raw, ',', '.')::numeric;
  else
    v_total := null;
  end if;
  if coalesce(v_total, 0) <= 0 and coalesce(v_cloud.total, 0) > 0 then
    new.payload := jsonb_set(new.payload, '{row,total}', to_jsonb(v_cloud.total), true);
  end if;

  -- B) moneda ausente: conservar la de la nube (evita el default 'USD').
  v_raw := btrim(coalesce(v_row ->> 'currency_code', v_row ->> 'currency', ''));
  if v_raw = '' and nullif(btrim(coalesce(v_cloud.currency_code, '')), '') is not null then
    new.payload := jsonb_set(new.payload, '{row,currency_code}', to_jsonb(v_cloud.currency_code), true);
  end if;

  -- C) una venta anulada en la nube no se resucita desde el journal.
  if lower(coalesce(v_cloud.status, '')) = 'voided'
     and lower(btrim(coalesce(v_row ->> 'status', ''))) <> 'voided' then
    new.payload := jsonb_set(new.payload, '{row,status}', to_jsonb('voided'::text), true);
  end if;

  -- D) atribución omitida: conservar turno/cliente/empleado/vendedor de la nube.
  if btrim(coalesce(v_row ->> 'cash_session_id', v_row ->> 'session_id', '')) = ''
     and v_cloud.cash_session_id is not null then
    new.payload := jsonb_set(new.payload, '{row,cash_session_id}', to_jsonb(v_cloud.cash_session_id::text), true);
  end if;
  if btrim(coalesce(v_row ->> 'employee_id', '')) = ''
     and v_cloud.employee_id is not null then
    new.payload := jsonb_set(new.payload, '{row,employee_id}', to_jsonb(v_cloud.employee_id::text), true);
  end if;
  if btrim(coalesce(v_row ->> 'seller_user_id', v_row ->> 'user_id', '')) = ''
     and v_cloud.seller_user_id is not null then
    new.payload := jsonb_set(new.payload, '{row,seller_user_id}', to_jsonb(v_cloud.seller_user_id::text), true);
  end if;
  if btrim(coalesce(v_row ->> 'customer_id', '')) = ''
     and v_cloud.customer_id is not null then
    new.payload := jsonb_set(new.payload, '{row,customer_id}', to_jsonb(v_cloud.customer_id::text), true);
  end if;

  -- E) created_at omitido: conservar el de la nube (no mover la fecha).
  v_raw := btrim(coalesce(v_row ->> 'created_at', v_row ->> 'date', ''));
  if v_raw !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and v_cloud.created_at is not null then
    new.payload := jsonb_set(
      new.payload,
      '{row,created_at}',
      to_jsonb(to_char(v_cloud.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
      true
    );
  end if;

  -- F) metadata: fusionar sin perder claves de la nube.
  if v_cloud.metadata is not null and jsonb_typeof(v_cloud.metadata) = 'object' then
    v_meta := case
                when jsonb_typeof(v_row -> 'metadata') = 'object' then v_row -> 'metadata'
                else '{}'::jsonb
              end;
    new.payload := jsonb_set(new.payload, '{row,metadata}', v_cloud.metadata || v_meta, true);
  end if;

  return new;
end;
$function$;

revoke all on function public.guard_inbox_sale_integrity() from public, anon, authenticated;

drop trigger if exists guard_inbox_sale_integrity on public.local_change_inbox;
create trigger guard_inbox_sale_integrity
  before insert on public.local_change_inbox
  for each row
  execute function public.guard_inbox_sale_integrity();

commit;
