begin;

-- ---------------------------------------------------------------------------
-- PALMYRA: descuento porcentual por plan
--
-- El descuento vive en plans.features->>'discount_percent' (0-90). No se toca
-- monthly_price: es el precio de referencia y el CHECK existente lo fija a
-- 0/10/15/25 USD. Las cotizaciones del servidor aplican el mismo descuento
-- que muestra la interfaz, y las solicitudes ya creadas conservan su importe.
-- ---------------------------------------------------------------------------

create or replace function private.plan_discount_percent(p_features jsonb)
returns integer language sql immutable set search_path=public,private,pg_temp as $$
  select case
    when coalesce(p_features->>'discount_percent','') ~ '^[0-9]{1,2}$'
      then least(90, greatest(0, (p_features->>'discount_percent')::int))
    else 0
  end;
$$;
revoke all on function private.plan_discount_percent(jsonb) from public,anon,authenticated;

create or replace function private.plan_effective_price(p_monthly_price numeric,p_features jsonb)
returns numeric language sql immutable set search_path=public,private,pg_temp as $$
  select round(coalesce(p_monthly_price,0)*(100-private.plan_discount_percent(p_features))/100.0,2);
$$;
revoke all on function private.plan_effective_price(numeric,jsonb) from public,anon,authenticated;

-- Lectura pública de descuentos: la landing y el registro cotizan sin sesión.
create or replace function public.get_plan_discounts()
returns jsonb language sql stable security definer set search_path=public,private,pg_temp as $$
  select coalesce(
    jsonb_agg(jsonb_build_object(
      'code',p.code,
      'discount_percent',private.plan_discount_percent(p.features)
    ) order by p.monthly_price),
    '[]'::jsonb)
  from public.plans p
  where p.active;
$$;
revoke all on function public.get_plan_discounts() from public;
grant execute on function public.get_plan_discounts() to anon,authenticated;

-- Administración: fija o quita (0) el descuento de un plan, con auditoría.
create or replace function public.set_platform_plan_discount(p_code text,p_percent integer)
returns jsonb language plpgsql security definer set search_path=public,private,pg_temp as $$
declare
  v_user uuid:=auth.uid();
  v_code text:=lower(trim(coalesce(p_code,'')));
  v_pct integer;
  v_plan public.plans%rowtype;
  v_before integer;
begin
  if v_user is null or not exists(select 1 from public.platform_admins where user_id=v_user) then
    raise exception 'permission_denied';
  end if;
  v_pct:=coalesce(p_percent,0);
  if v_pct<0 or v_pct>90 then
    raise exception 'invalid_discount_percent';
  end if;
  select * into v_plan from public.plans where code=v_code for update;
  if not found then raise exception 'invalid_plan'; end if;
  v_before:=private.plan_discount_percent(v_plan.features);
  update public.plans
     set features=case
           when v_pct=0 then coalesce(features,'{}'::jsonb)-'discount_percent'
           else jsonb_set(coalesce(features,'{}'::jsonb),'{discount_percent}',to_jsonb(v_pct),true)
         end
   where id=v_plan.id
   returning * into v_plan;
  perform private.log_platform_admin_action(
    'plan.discount_changed',null,null,
    jsonb_build_object('plan_code',v_plan.code,'from',v_before,'to',v_pct,'monthly_price',v_plan.monthly_price)
  );
  return jsonb_build_object(
    'ok',true,
    'code',v_plan.code,
    'discount_percent',private.plan_discount_percent(v_plan.features),
    'monthly_price',v_plan.monthly_price,
    'effective_price',private.plan_effective_price(v_plan.monthly_price,v_plan.features)
  );
end $$;
revoke all on function public.set_platform_plan_discount(text,integer) from public,anon;
grant execute on function public.set_platform_plan_discount(text,integer) to authenticated;

-- ---------------------------------------------------------------------------
-- Catálogo del panel: incluye el descuento vigente por plan.
-- ---------------------------------------------------------------------------
create or replace function public.get_platform_plans()
returns jsonb language plpgsql security definer set search_path=public,private,pg_temp as $$
declare v_user uuid:=auth.uid();
begin
  if v_user is null or not exists(select 1 from public.platform_admins where user_id=v_user) then
    raise exception 'permission_denied';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id',p.id,'code',p.code,'name',p.name,'monthly_price',p.monthly_price,
      'currency',trim(p.billing_currency_code),'limits',p.limits,'features',p.features,'active',p.active,
      'discount_percent',private.plan_discount_percent(p.features),
      'effective_price',private.plan_effective_price(p.monthly_price,p.features)
    ) order by p.monthly_price)
    from public.plans p where p.active
  ),'[]'::jsonb);
end $$;
revoke all on function public.get_platform_plans() from public,anon;
grant execute on function public.get_platform_plans() to authenticated;

-- ---------------------------------------------------------------------------
-- Resumen: el MRR usa el precio efectivo, igual que las cotizaciones.
-- ---------------------------------------------------------------------------
create or replace function public.get_platform_overview()
returns jsonb language plpgsql security definer set search_path=public,private,pg_temp as $$
declare v_user uuid:=auth.uid();
begin
  if v_user is null or not exists(select 1 from public.platform_admins where user_id=v_user) then
    raise exception 'permission_denied';
  end if;
  return jsonb_build_object(
    'companies_total',(select count(*) from public.companies),
    'companies_active',(select count(*) from public.companies where active and account_status='active'),
    'companies_suspended',(select count(*) from public.companies where account_status='suspended'),
    'companies_setup',(select count(*) from public.companies where account_status='setup'),
    'companies_pending_payment',(select count(*) from public.companies where account_status='pending_payment'),
    'companies_new_30d',(select count(*) from public.companies where created_at>now()-interval '30 days'),
    'pending_plan_requests',(select count(*) from public.plan_requests where status='pending'),
    'mrr_usd',(select coalesce(sum(private.plan_effective_price(p.monthly_price,p.features)),0) from public.subscriptions s
      join public.plans p on p.id=s.plan_id
      where s.status in ('active','trialing') and p.code in ('starter','growth','pro')
        and (s.current_period_end is null or s.current_period_end>now())),
    'expiring_7d',(select count(*) from public.subscriptions s
      join public.plans p on p.id=s.plan_id
      where p.code in ('starter','growth','pro')
        and s.current_period_end between now() and now()+interval '7 days'),
    'open_invoices',(select count(*) from public.billing_invoices where status='open'),
    'open_invoice_amount',(select coalesce(sum(amount),0) from public.billing_invoices where status='open'),
    'payments_30d_amount',(select coalesce(sum(amount),0) from public.billing_payments
      where status='paid' and paid_at>now()-interval '30 days'),
    'payments_30d_count',(select count(*) from public.billing_payments
      where status='paid' and paid_at>now()-interval '30 days'),
    'support_open',(select count(*) from public.support_requests where status='open'),
    'support_in_progress',(select count(*) from public.support_requests where status='in_progress'),
    'users_total',(select count(*) from public.profiles),
    'employees_total',(select count(*) from public.employees),
    'employees_new_30d',(select count(*) from public.employees where created_at>now()-interval '30 days'),
    'invitations_pending',(select count(*) from public.company_invitations where status='pending' and expires_at>now()),
    'device_links_active',(select count(*) from public.device_access_invites where used_at is null and expires_at>now()),
    'devices_active',(select count(*) from public.devices where active and revoked_at is null),
    'licenses_active',(select count(*) from public.license_leases where revoked_at is null and expires_at>now()),
    'staff_recent',coalesce((
      select jsonb_agg(ev.x order by (ev.x->>'at') desc)
      from (
        select x from (
        select jsonb_build_object(
          'kind','employee_created','at',e.created_at,'company_id',e.company_id,
          'company_name',c.name,
          'label','Alta de empleado: '||e.full_name,
          'detail',e.employee_code
        ) as x
        from public.employees e
        left join public.companies c on c.id=e.company_id
        where e.created_at is not null
        union all
        select jsonb_build_object(
          'kind','invitation_created','at',i.created_at,'company_id',i.company_id,
          'company_name',c.name,
          'label','Invitación enviada a '||i.email,
          'detail',r.name
        )
        from public.company_invitations i
        left join public.companies c on c.id=i.company_id
        left join public.roles r on r.id=i.role_id
        where i.created_at is not null
        union all
        select jsonb_build_object(
          'kind','invitation_accepted','at',i.accepted_at,'company_id',i.company_id,
          'company_name',c.name,
          'label','Invitación aceptada por '||coalesce(
            (select au.email from auth.users au where au.id=i.accepted_by),
            i.email),
          'detail',r.name
        )
        from public.company_invitations i
        left join public.companies c on c.id=i.company_id
        left join public.roles r on r.id=i.role_id
        where i.accepted_at is not null
        union all
        select jsonb_build_object(
          'kind','invitation_revoked','at',i.updated_at,'company_id',i.company_id,
          'company_name',c.name,
          'label','Invitación revocada ('||i.email||')',
          'detail',r.name
        )
        from public.company_invitations i
        left join public.companies c on c.id=i.company_id
        left join public.roles r on r.id=i.role_id
        where i.status='revoked' and i.updated_at is not null
        union all
        select jsonb_build_object(
          'kind','device_link_created','at',d.created_at,'company_id',d.company_id,
          'company_name',c.name,
          'label','Enlace de acceso generado para '||e.full_name,
          'detail',r.name
        )
        from public.device_access_invites d
        left join public.companies c on c.id=d.company_id
        left join public.employees e on e.id=d.employee_id
        left join public.roles r on r.id=d.role_id
        where d.created_at is not null
        union all
        select jsonb_build_object(
          'kind','device_link_used','at',d.used_at,'company_id',d.company_id,
          'company_name',c.name,
          'label','Enlace usado en el equipo '||coalesce(d.used_by_device,'desconocido'),
          'detail',e.full_name
        )
        from public.device_access_invites d
        left join public.companies c on c.id=d.company_id
        left join public.employees e on e.id=d.employee_id
        where d.used_at is not null
        union all
        select jsonb_build_object(
          'kind','device_revoked','at',dv.revoked_at,'company_id',dv.company_id,
          'company_name',c.name,
          'label','Equipo revocado: '||coalesce(dv.name,dv.fingerprint,'dispositivo'),
          'detail',dv.revocation_reason
        )
        from public.devices dv
        left join public.companies c on c.id=dv.company_id
        where dv.revoked_at is not null
      ) u
      order by (u.x->>'at') desc
      limit 12
    ) ev),'[]'::jsonb)
  );
end $$;
revoke all on function public.get_platform_overview() from public,anon;
grant execute on function public.get_platform_overview() to authenticated;

-- ---------------------------------------------------------------------------
-- Cotización con descuento: la solicitud congela su importe en quoted_amount.
-- ---------------------------------------------------------------------------
create or replace function public.request_company_plan_v3(
  p_company_id uuid,p_plan_id uuid,p_payment_method text,p_months integer default 1,p_payer_abroad boolean default false
) returns jsonb language plpgsql security definer set search_path=public,private,pg_temp as $$
declare
  v_user uuid:=auth.uid(); v_plan public.plans%rowtype; v_req public.plan_requests%rowtype;
  v_now timestamptz:=now(); v_quote numeric;
begin
  if v_user is null then raise exception 'authentication_required'; end if;
  if not exists(select 1 from public.company_memberships where company_id=p_company_id and user_id=v_user and is_owner and status='active') then raise exception 'owner_required'; end if;
  perform 1 from public.companies where id=p_company_id and active and account_status<>'suspended' for update;
  if not found then raise exception 'company_access_denied'; end if;
  if p_months is null or p_months not in (1,3,6,12) then raise exception 'invalid_billing_months'; end if;
  if p_payment_method is null or p_payment_method not in ('cup_cash','cup_bank_transfer','usd_cash') then raise exception 'invalid_payment_method'; end if;
  select * into v_plan from public.plans where id=p_plan_id and active and code in ('starter','growth','pro');
  if not found then raise exception 'invalid_paid_plan'; end if;
  perform private.assert_plan_capacity(p_company_id,p_plan_id);
  v_quote:=round(private.plan_effective_price(v_plan.monthly_price,v_plan.features)*p_months,2);
  select * into v_req from public.plan_requests where company_id=p_company_id and status='pending' order by requested_at desc limit 1 for update;
  if found then
    if v_req.terms_version=3 and v_req.requested_plan_id=p_plan_id and v_req.payment_method=p_payment_method and v_req.billing_months=p_months and v_req.requested_by=v_user then
      return jsonb_build_object('status','pending_payment','request_id',v_req.id,'already_requested',true);
    end if;
    -- El dueño cambió de plan/método o quedó una solicitud legacy atascada.
    -- Se cierra como cancelada (y se anula su factura abierta) en lugar de
    -- bloquear para siempre la renovación con pending_plan_request_exists.
    update public.plan_requests
       set status='cancelled',
           note=left(concat_ws(' · ',nullif(note,''),'Reemplazada por una nueva solicitud'),500)
     where id=v_req.id;
    update public.billing_invoices set status='void',updated_at=v_now
     where plan_request_id=v_req.id and status='open';
  end if;
  insert into public.plan_requests(company_id,requested_plan_id,requested_by,whatsapp_phone,status,requested_at,payment_method,payment_provider,billing_months,payer_abroad,quoted_amount,quoted_currency,terms_version)
  values(p_company_id,p_plan_id,v_user,'','pending',v_now,p_payment_method,'manual',p_months,coalesce(p_payer_abroad,false),v_quote,'USD',3)
  returning * into v_req;
  insert into public.billing_invoices(company_id,plan_request_id,invoice_number,period_start,period_end,due_at,amount,currency_code,status,external_reference)
  values(p_company_id,v_req.id,'PAL-'||v_req.id::text,v_now,(v_now at time zone 'UTC'+make_interval(months=>p_months)) at time zone 'UTC',v_now,v_req.quoted_amount,'USD','open','manual:plan_request:'||v_req.id);
  return jsonb_build_object('status','pending_payment','request_id',v_req.id,'billing_months',p_months,'quoted_amount',v_req.quoted_amount,'quoted_currency','USD');
end $$;
revoke all on function public.request_company_plan_v3(uuid,uuid,text,integer,boolean) from public,anon;
grant execute on function public.request_company_plan_v3(uuid,uuid,text,integer,boolean) to authenticated;

-- ---------------------------------------------------------------------------
-- Aprobación: el respaldo de importe (solicitudes legacy sin quote) también
-- respeta el descuento; las solicitudes existentes mantienen su quoted_amount.
-- ---------------------------------------------------------------------------
create or replace function public.approve_plan_request_v3(
  p_request_id uuid,p_received_amount numeric,p_received_currency text,p_reference text,p_payer_abroad_confirmed boolean default false
) returns jsonb language plpgsql security definer set search_path=public,private,pg_temp as $$
declare
  v_user uuid:=auth.uid(); v_now timestamptz; v_company uuid;
  v_req public.plan_requests%rowtype; v_plan public.plans%rowtype; v_sub public.subscriptions%rowtype;
  v_start timestamptz; v_end timestamptz; v_invoice public.billing_invoices%rowtype;
  v_payment uuid; v_currency text:=upper(trim(p_received_currency)); v_quote numeric; v_result jsonb;
begin
  if v_user is null or not exists(select 1 from public.platform_admins where user_id=v_user) then raise exception 'permission_denied'; end if;
  select company_id into v_company from public.plan_requests where id=p_request_id;
  if not found then raise exception 'plan_request_not_found'; end if;
  -- Consistent company -> request -> subscription lock order serializes renewals.
  perform 1 from public.companies where id=v_company for update;
  select * into v_req from public.plan_requests where id=p_request_id for update;
  if v_req.status='approved' then
    return coalesce(v_req.approval_result,jsonb_build_object('ok',true,'request_id',v_req.id,'company_id',v_company)) || jsonb_build_object('already_approved',true);
  end if;
  if v_req.status<>'pending' then raise exception 'plan_request_not_pending'; end if;
  if not exists(select 1 from public.companies where id=v_company and active and account_status<>'suspended') then raise exception 'company_access_denied'; end if;
  if not exists(select 1 from public.company_memberships where company_id=v_company and user_id=v_req.requested_by and is_owner and status='active') then raise exception 'request_owner_no_longer_active'; end if;
  if p_received_amount is null or p_received_amount<=0 or p_received_amount::text in ('NaN','Infinity','-Infinity') then raise exception 'received_amount_required'; end if;
  if v_currency is null or v_currency not in ('CUP','USD') then raise exception 'invalid_received_currency'; end if;
  if nullif(trim(p_reference),'') is null then raise exception 'manual_confirmation_reference_required'; end if;
  if v_req.payment_method in ('cup_cash','cup_bank_transfer') and v_currency<>'CUP' then raise exception 'payment_currency_mismatch'; end if;
  if v_req.payment_method='usd_cash' and v_currency<>'USD' then raise exception 'payment_currency_mismatch'; end if;
  if v_req.payment_method not in ('cup_cash','cup_bank_transfer','usd_cash') then raise exception 'legacy_payment_method_requires_review'; end if;
  select * into v_plan from public.plans where id=v_req.requested_plan_id and active and code in ('starter','growth','pro');
  if not found then raise exception 'invalid_paid_plan'; end if;
  perform private.assert_plan_capacity(v_company,v_plan.id);
  select * into v_sub from public.subscriptions where company_id=v_company for update;
  v_now:=clock_timestamp();
  v_start:=v_now;
  if v_sub.plan_id=v_plan.id then
    v_start:=greatest(v_now,case when v_sub.status='trialing' then v_sub.trial_ends_at else v_sub.current_period_end end);
  end if;
  -- UTC calendar months: Jan 31 + 1 month = Feb 28/29, never a fixed 30 days.
  v_end:=((v_start at time zone 'UTC')+make_interval(months=>v_req.billing_months)) at time zone 'UTC';
  v_quote:=coalesce(v_req.quoted_amount,round(private.plan_effective_price(v_plan.monthly_price,v_plan.features)*v_req.billing_months,2));
  if v_currency='USD' and p_received_amount<v_quote then raise exception 'payment_amount_below_quote'; end if;
  insert into public.subscriptions(company_id,plan_id,status,starts_at,trial_ends_at,current_period_start,current_period_end,grace_ends_at,cancelled_at,updated_at)
  values(v_company,v_plan.id,'active',coalesce(v_sub.starts_at,v_now),null,v_start,v_end,null,null,v_now)
  on conflict(company_id) do update set plan_id=excluded.plan_id,status='active',trial_ends_at=null,
    current_period_start=excluded.current_period_start,current_period_end=excluded.current_period_end,grace_ends_at=null,cancelled_at=null,updated_at=excluded.updated_at
  returning * into v_sub;
  select * into v_invoice from public.billing_invoices where plan_request_id=v_req.id and status='open' order by created_at limit 1 for update;
  if not found then
    insert into public.billing_invoices(company_id,subscription_id,plan_request_id,invoice_number,period_start,period_end,due_at,amount,currency_code,status,paid_at,external_reference)
    values(v_company,v_sub.id,v_req.id,'PAL-'||v_req.id::text,v_start,v_end,v_now,v_quote,'USD','paid',v_now,'manual:plan_request:'||v_req.id)
    returning * into v_invoice;
  else
    update public.billing_invoices set subscription_id=v_sub.id,period_start=v_start,period_end=v_end,amount=v_quote,currency_code='USD',status='paid',paid_at=v_now,updated_at=v_now,
      external_reference='manual:plan_request:'||v_req.id where id=v_invoice.id returning * into v_invoice;
  end if;
  update public.billing_invoices set status='void',updated_at=v_now where plan_request_id=v_req.id and status='open' and id<>v_invoice.id;
  insert into public.billing_payments(company_id,subscription_id,amount,currency_code,status,external_reference,paid_at,payment_method,payment_provider,metadata)
  values(v_company,v_sub.id,p_received_amount,v_currency,'paid','manual:plan_request:'||v_req.id,v_now,v_req.payment_method,'manual',
    jsonb_build_object('plan_request_id',v_req.id,'approved_by',v_user,'manual_reference',left(trim(p_reference),500),'billing_months',v_req.billing_months,'quoted_amount',v_quote,'quoted_currency','USD'))
  returning id into v_payment;
  v_result:=jsonb_build_object('ok',true,'request_id',v_req.id,'company_id',v_company,'plan_code',v_plan.code,'plan_name',v_plan.name,'invoice_number',v_invoice.invoice_number,'payment_id',v_payment,'period_start',v_start,'current_period_end',v_end,'payment_method',v_req.payment_method,'currency_code',v_currency);
  update public.plan_requests set status='approved',approved_at=v_now,approved_by=v_user,approval_result=v_result where id=v_req.id;
  update public.companies set account_status='active',updated_at=v_now where id=v_company;
  return v_result;
end $$;
revoke all on function public.approve_plan_request_v3(uuid,numeric,text,text,boolean) from public,anon;
grant execute on function public.approve_plan_request_v3(uuid,numeric,text,text,boolean) to authenticated;

-- ---------------------------------------------------------------------------
-- Bandeja del panel: quote de respaldo con descuento y descuento visible.
-- ---------------------------------------------------------------------------
create or replace function public.get_pending_plan_requests(p_status text default 'pending',p_limit integer default 200)
returns jsonb language plpgsql security definer set search_path=public,private,pg_temp as $$
declare v_user uuid:=auth.uid(); v_status text; v_limit integer;
begin
  if v_user is null or not exists(select 1 from public.platform_admins where user_id=v_user) then
    raise exception 'permission_denied';
  end if;
  v_status:=nullif(lower(trim(coalesce(p_status,'pending'))),'');
  if v_status='all' then v_status:=null; end if;
  if v_status is not null and v_status not in ('pending','approved','rejected','cancelled') then
    raise exception 'invalid_request_status';
  end if;
  v_limit:=least(greatest(coalesce(p_limit,200),1),500);
  return coalesce((
    select jsonb_agg(x order by (x->>'requested_at') desc)
    from (
      select jsonb_build_object(
        'id',r.id,
        'status',r.status,
        'company_id',r.company_id,
        'company_name',coalesce(c.name,'Empresa sin nombre'),
        'company_status',c.account_status,
        'plan_code',p.code,
        'plan_name',coalesce(p.name,'Plan'),
        'monthly_price',p.monthly_price,
        'discount_percent',private.plan_discount_percent(p.features),
        'billing_months',r.billing_months,
        'quoted_amount',coalesce(r.quoted_amount,case when p.monthly_price is not null
          then round(private.plan_effective_price(p.monthly_price,p.features)*coalesce(r.billing_months,1),2) end),
        'quoted_currency',coalesce(r.quoted_currency,'USD'),
        'payment_method',r.payment_method,
        'payment_provider',r.payment_provider,
        'payer_abroad',r.payer_abroad,
        'terms_version',r.terms_version,
        'requested_at',r.requested_at,
        'approved_at',r.approved_at,
        'note',r.note,
        'contact_phone',coalesce(
          nullif(trim(r.whatsapp_phone),''),
          nullif(trim((select pr.phone from public.profiles pr where pr.id=r.requested_by)),'')
        ),
        'owner_email',(select au.email from auth.users au where au.id=r.requested_by)
      ) as x
      from public.plan_requests r
      left join public.companies c on c.id=r.company_id
      left join public.plans p on p.id=r.requested_plan_id
      where v_status is null or r.status=v_status
      order by r.requested_at desc
      limit v_limit
    ) q
  ),'[]'::jsonb);
end $$;
revoke all on function public.get_pending_plan_requests(text,integer) from public,anon;
grant execute on function public.get_pending_plan_requests(text,integer) to authenticated;

create or replace function public.get_pending_plan_requests()
returns jsonb language sql security definer set search_path=public,private,pg_temp as $$
  select public.get_pending_plan_requests('pending',200);
$$;
revoke all on function public.get_pending_plan_requests() from public,anon;
grant execute on function public.get_pending_plan_requests() to authenticated;

commit;
