-- Platform staff visibility: employees directory and staff activity (new hires,
-- invitations, device access links) for the SaaS admin console.
-- Additive: read-only RPCs redefined with the same signatures. No rows touched.
begin;

-- ---------------------------------------------------------------------------
-- 1. Employees of one company (paginated directory)
-- ---------------------------------------------------------------------------
create or replace function public.get_platform_company_employees(
  p_company_id uuid,
  p_limit integer default 200,
  p_offset integer default 0
)
returns jsonb language plpgsql security definer set search_path=public,private,pg_temp as $$
declare
  v_limit integer:=least(greatest(coalesce(p_limit,200),1),500);
  v_offset integer:=greatest(coalesce(p_offset,0),0);
begin
  perform private.assert_platform_admin();
  if not exists(select 1 from public.companies c where c.id=p_company_id) then
    raise exception 'company_not_found';
  end if;
  return jsonb_build_object(
    'employees',coalesce((
      select jsonb_agg(x order by (x->>'active') desc,(x->>'created_at') desc)
      from (
        select jsonb_build_object(
          'id',e.id,
          'employee_code',e.employee_code,
          'full_name',e.full_name,
          'active',e.active,
          'role_id',e.role_id,
          'role_name',r.name,
          'user_id',e.user_id,
          'has_account',e.user_id is not null,
          'login_email',e.login_email,
          'compensation_type',e.compensation_type,
          'base_salary',e.base_salary,
          'sales_percentage',e.sales_percentage,
          'warehouse_ids',coalesce(wa.ids,'{}'::uuid[]),
          'warehouse_names',coalesce(wa.names,'{}'::text[]),
          'has_pos_password',exists(select 1 from private.employee_pos_credentials pc where pc.employee_id=e.id),
          'created_at',e.created_at,
          'updated_at',e.updated_at
        ) as x
        from public.employees e
        left join public.roles r on r.id=e.role_id
        left join lateral (
          select array_agg(a.warehouse_id order by a.is_default desc,a.warehouse_id) as ids,
                 array_agg(w.name order by a.is_default desc,a.warehouse_id) as names
          from public.employee_warehouse_access a
          left join public.warehouses w on w.id=a.warehouse_id and w.active
          where a.employee_id=e.id and w.id is not null
        ) wa on true
        where e.company_id=p_company_id
        order by e.active desc,e.created_at desc
        limit v_limit offset v_offset
      ) q
    ),'[]'::jsonb),
    'total',(select count(*)::int from public.employees e where e.company_id=p_company_id)
  );
end $$;
revoke all on function public.get_platform_company_employees(uuid,integer,integer) from public,anon;
grant execute on function public.get_platform_company_employees(uuid,integer,integer) to authenticated;

-- ---------------------------------------------------------------------------
-- 2. Staff activity feed (new hires, invitations, device links)
-- ---------------------------------------------------------------------------
create or replace function public.get_platform_company_staff_activity(
  p_company_id uuid,
  p_limit integer default 60
)
returns jsonb language plpgsql security definer set search_path=public,private,pg_temp as $$
declare v_limit integer;
begin
  perform private.assert_platform_admin();
  v_limit:=least(greatest(coalesce(p_limit,60),1),200);
  return jsonb_build_object(
    'events',coalesce((
      select jsonb_agg(ev.x order by (ev.x->>'at') desc)
      from (
        select x from (
        select jsonb_build_object(
          'kind','employee_created','at',e.created_at,
          'label','Alta de empleado: '||e.full_name,
          'detail',e.employee_code
        ) as x
        from public.employees e
        where e.company_id=p_company_id and e.created_at is not null
        union all
        select jsonb_build_object(
          'kind','invitation_created','at',i.created_at,
          'label','Invitación enviada a '||i.email,
          'detail',r.name
        )
        from public.company_invitations i
        left join public.roles r on r.id=i.role_id
        where i.company_id=p_company_id and i.created_at is not null
        union all
        select jsonb_build_object(
          'kind','invitation_accepted','at',i.accepted_at,
          'label','Invitación aceptada por '||coalesce(
            (select au.email from auth.users au where au.id=i.accepted_by),
            i.email),
          'detail',r.name
        )
        from public.company_invitations i
        left join public.roles r on r.id=i.role_id
        where i.company_id=p_company_id and i.accepted_at is not null
        union all
        select jsonb_build_object(
          'kind','invitation_revoked','at',i.updated_at,
          'label','Invitación revocada ('||i.email||')',
          'detail',r.name
        )
        from public.company_invitations i
        left join public.roles r on r.id=i.role_id
        where i.company_id=p_company_id and i.status='revoked' and i.updated_at is not null
        union all
        select jsonb_build_object(
          'kind','device_link_created','at',d.created_at,
          'label','Enlace de acceso generado para '||e.full_name,
          'detail',r.name
        )
        from public.device_access_invites d
        left join public.employees e on e.id=d.employee_id
        left join public.roles r on r.id=d.role_id
        where d.company_id=p_company_id and d.created_at is not null
        union all
        select jsonb_build_object(
          'kind','device_link_used','at',d.used_at,
          'label','Enlace usado en el equipo '||coalesce(d.used_by_device,'desconocido'),
          'detail',e.full_name
        )
        from public.device_access_invites d
        left join public.employees e on e.id=d.employee_id
        where d.company_id=p_company_id and d.used_at is not null
        union all
        select jsonb_build_object(
          'kind','device_revoked','at',dv.revoked_at,
          'label','Equipo revocado: '||coalesce(dv.name,dv.fingerprint,'dispositivo'),
          'detail',dv.revocation_reason
        )
        from public.devices dv
        where dv.company_id=p_company_id and dv.revoked_at is not null
      ) u
      order by (u.x->>'at') desc
      limit v_limit
    ) ev),'[]'::jsonb)
  );
end $$;
revoke all on function public.get_platform_company_staff_activity(uuid,integer) from public,anon;
grant execute on function public.get_platform_company_staff_activity(uuid,integer) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Company console: same keys plus staff visibility
-- ---------------------------------------------------------------------------
create or replace function public.get_platform_company_console(p_company_id uuid)
returns jsonb language plpgsql security definer set search_path=public,private,pg_temp as $$
declare v_company jsonb; v_owner jsonb; v_members jsonb;
begin
  perform private.assert_platform_admin();

  select jsonb_build_object(
    'id',c.id,'name',c.name,'slug',c.slug,'account_status',c.account_status,
    'active',c.active,'created_at',c.created_at,'updated_at',c.updated_at,
    'currency',trim(c.default_currency_code)
  ) into v_company
  from public.companies c where c.id=p_company_id;
  if v_company is null then raise exception 'company_not_found'; end if;

  select jsonb_build_object(
    'user_id',cm.user_id,
    'full_name',coalesce(nullif(trim(p.full_name),''),au.email),
    'email',au.email,
    'phone',coalesce(nullif(trim(p.phone),''),au.phone)
  ) into v_owner
  from public.company_memberships cm
  left join public.profiles p on p.id=cm.user_id
  left join auth.users au on au.id=cm.user_id
  where cm.company_id=p_company_id and cm.is_owner
  order by (cm.status='active') desc
  limit 1;

  select coalesce(jsonb_agg(x order by (x->>'is_owner') desc, lower(x->>'full_name')), '[]'::jsonb)
  into v_members
  from (
    select jsonb_build_object(
      'user_id',cm.user_id,
      'full_name',coalesce(nullif(trim(p.full_name),''),au.email),
      'email',au.email,
      'phone',coalesce(nullif(trim(p.phone),''),au.phone),
      'is_owner',cm.is_owner,
      'status',cm.status,
      'joined_at',cm.joined_at,
      'last_sign_in_at',au.last_sign_in_at,
      'roles',(
        select string_agg(distinct r.name, ', ')
        from public.user_roles ur
        join public.roles r on r.id=ur.role_id
        where ur.company_id=cm.company_id and ur.user_id=cm.user_id
      )
    ) as x
    from public.company_memberships cm
    left join public.profiles p on p.id=cm.user_id
    left join auth.users au on au.id=cm.user_id
    where cm.company_id=p_company_id
    order by cm.is_owner desc
    limit 100
  ) q;

  return jsonb_build_object(
    'company',v_company,
    'subscription',(
      select jsonb_build_object(
        'plan_code',p.code,'plan_name',p.name,'monthly_price',p.monthly_price,
        'status',s.status,'starts_at',s.starts_at,
        'current_period_start',s.current_period_start,'current_period_end',s.current_period_end,
        'trial_ends_at',s.trial_ends_at,'grace_ends_at',s.grace_ends_at,'cancelled_at',s.cancelled_at
      )
      from public.subscriptions s left join public.plans p on p.id=s.plan_id
      where s.company_id=p_company_id
    ),
    'plan',(
      select jsonb_build_object('code',p.code,'name',p.name,'limits',p.limits,'features',p.features)
      from public.subscriptions s join public.plans p on p.id=s.plan_id
      where s.company_id=p_company_id
    ),
    'counts',jsonb_build_object(
      'products',(select count(*) from public.products pr where pr.company_id=p_company_id and pr.status is distinct from 'archived'),
      'employees',(select count(*) from public.employees e where e.company_id=p_company_id and e.active),
      'warehouses',(select count(*) from public.warehouses w where w.company_id=p_company_id and w.active),
      'devices',(select count(*) from public.devices d where d.company_id=p_company_id and d.active),
      'employees_total',(select count(*) from public.employees e where e.company_id=p_company_id),
      'employees_new_30d',(select count(*) from public.employees e where e.company_id=p_company_id and e.created_at>now()-interval '30 days'),
      'invitations_pending',(select count(*) from public.company_invitations i where i.company_id=p_company_id and i.status='pending' and i.expires_at>now()),
      'device_links_active',(select count(*) from public.device_access_invites d where d.company_id=p_company_id and d.used_at is null and d.expires_at>now())
    ),
    'owner',v_owner,
    'members',v_members,
    'invitations',coalesce((
      select jsonb_agg(x order by (x->>'created_at') desc)
      from (
        select jsonb_build_object(
          'id',i.id,
          'email',i.email,
          'status',i.status,
          'role_name',r.name,
          'created_at',i.created_at,
          'expires_at',i.expires_at,
          'accepted_at',i.accepted_at,
          'accepted_email',(select au.email from auth.users au where au.id=i.accepted_by),
          'employee_name',e.full_name
        ) as x
        from public.company_invitations i
        left join public.roles r on r.id=i.role_id
        left join public.employees e on e.id=i.employee_id
        where i.company_id=p_company_id
        order by i.created_at desc
        limit 20
      ) q
    ),'[]'::jsonb),
    'device_links',coalesce((
      select jsonb_agg(x order by (x->>'created_at') desc)
      from (
        select jsonb_build_object(
          'id',d.id,
          'employee_id',d.employee_id,
          'employee_name',e.full_name,
          'created_at',d.created_at,
          'expires_at',d.expires_at,
          'used_at',d.used_at,
          'used_by_device',d.used_by_device,
          'active',d.used_at is null and d.expires_at>now()
        ) as x
        from public.device_access_invites d
        left join public.employees e on e.id=d.employee_id
        where d.company_id=p_company_id
        order by d.created_at desc
        limit 20
      ) q
    ),'[]'::jsonb),
    'devices_detail',coalesce((
      select jsonb_agg(x order by (x->>'last_seen_at') desc nulls last)
      from (
        select jsonb_build_object(
          'id',dv.id,
          'name',dv.name,
          'user_id',dv.user_id,
          'user_email',(select au.email from auth.users au where au.id=dv.user_id),
          'last_seen_at',dv.last_seen_at,
          'active',dv.active,
          'revoked_at',dv.revoked_at,
          'revocation_reason',dv.revocation_reason
        ) as x
        from public.devices dv
        where dv.company_id=p_company_id
        order by dv.last_seen_at desc nulls last
        limit 20
      ) q
    ),'[]'::jsonb),
    'leases',coalesce((
      select jsonb_agg(x order by (x->>'issued_at') desc)
      from (
        select x from (
          select distinct on (l.device_id) jsonb_build_object(
          'device_id',l.device_id,
          'plan_code',l.plan_code,
          'billing_months',l.billing_months,
          'issued_at',l.issued_at,
          'expires_at',l.expires_at,
          'revoked_at',l.revoked_at,
          'revoked_reason',l.revoked_reason,
          'active',l.revoked_at is null and l.expires_at>now()
        ) as x
        from public.license_leases l
        where l.company_id=p_company_id
        order by l.device_id,l.issued_at desc
        ) d
        order by (x->>'issued_at') desc
        limit 20
      ) q
    ),'[]'::jsonb),
    'note',(
      select jsonb_build_object(
        'text',n.note,'updated_at',n.updated_at,
        'updated_by',(select au.email from auth.users au where au.id=n.updated_by)
      )
      from public.platform_company_notes n where n.company_id=p_company_id
    )
  );
end $$;
revoke all on function public.get_platform_company_console(uuid) from public,anon;
grant execute on function public.get_platform_company_console(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Company detail: same keys plus staff counters
-- ---------------------------------------------------------------------------
create or replace function public.get_platform_company_detail(p_company_id uuid)
returns jsonb language plpgsql security definer set search_path=public,private,pg_temp as $$
declare v_user uuid:=auth.uid(); v_company jsonb;
begin
  if v_user is null or not exists(select 1 from public.platform_admins where user_id=v_user) then
    raise exception 'permission_denied';
  end if;
  select jsonb_build_object(
    'id',c.id,'name',c.name,'slug',c.slug,'account_status',c.account_status,
    'active',c.active,'created_at',c.created_at,'currency',trim(c.default_currency_code)
  ) into v_company
  from public.companies c where c.id=p_company_id;
  if v_company is null then raise exception 'company_not_found'; end if;
  return jsonb_build_object(
    'company',v_company,
    'subscription',(
      select jsonb_build_object(
        'plan_code',p.code,'plan_name',p.name,'monthly_price',p.monthly_price,
        'status',s.status,'starts_at',s.starts_at,
        'current_period_start',s.current_period_start,'current_period_end',s.current_period_end,
        'trial_ends_at',s.trial_ends_at,'grace_ends_at',s.grace_ends_at,'cancelled_at',s.cancelled_at
      )
      from public.subscriptions s left join public.plans p on p.id=s.plan_id
      where s.company_id=p_company_id
    ),
    'counts',jsonb_build_object(
      'products',(select count(*) from public.products pr where pr.company_id=p_company_id and pr.status is distinct from 'archived'),
      'employees',(select count(*) from public.employees e where e.company_id=p_company_id and e.active),
      'warehouses',(select count(*) from public.warehouses w where w.company_id=p_company_id and w.active),
      'employees_total',(select count(*) from public.employees e where e.company_id=p_company_id),
      'employees_new_30d',(select count(*) from public.employees e where e.company_id=p_company_id and e.created_at>now()-interval '30 days'),
      'invitations_pending',(select count(*) from public.company_invitations i where i.company_id=p_company_id and i.status='pending' and i.expires_at>now()),
      'device_links_active',(select count(*) from public.device_access_invites d where d.company_id=p_company_id and d.used_at is null and d.expires_at>now())
    ),
    'requests',coalesce((
      select jsonb_agg(x order by (x->>'requested_at') desc)
      from (
        select jsonb_build_object(
          'id',r.id,'status',r.status,'plan_code',p.code,'plan_name',coalesce(p.name,'Plan'),
          'billing_months',r.billing_months,'quoted_amount',r.quoted_amount,
          'quoted_currency',r.quoted_currency,'payment_method',r.payment_method,
          'requested_at',r.requested_at,'approved_at',r.approved_at,'note',r.note
        ) as x
        from public.plan_requests r left join public.plans p on p.id=r.requested_plan_id
        where r.company_id=p_company_id order by r.requested_at desc limit 20
      ) q
    ),'[]'::jsonb),
    'invoices',coalesce((
      select jsonb_agg(x order by (x->>'created_at') desc)
      from (
        select jsonb_build_object(
          'invoice_number',i.invoice_number,'amount',i.amount,'currency',trim(i.currency_code),
          'status',i.status,'period_start',i.period_start,'period_end',i.period_end,
          'paid_at',i.paid_at,'created_at',i.created_at
        ) as x
        from public.billing_invoices i where i.company_id=p_company_id
        order by i.created_at desc limit 20
      ) q
    ),'[]'::jsonb),
    'payments',coalesce((
      select jsonb_agg(x order by (x->>'created_at') desc)
      from (
        select jsonb_build_object(
          'id',bp.id,'amount',bp.amount,'currency',trim(bp.currency_code),'status',bp.status,
          'payment_method',bp.payment_method,'reference',bp.external_reference,
          'paid_at',bp.paid_at,'created_at',bp.created_at
        ) as x
        from public.billing_payments bp where bp.company_id=p_company_id
        order by bp.created_at desc limit 20
      ) q
    ),'[]'::jsonb)
  );
end $$;
revoke all on function public.get_platform_company_detail(uuid) from public,anon;
grant execute on function public.get_platform_company_detail(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 5. Global overview: platform totals plus staff visibility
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
    'mrr_usd',(select coalesce(sum(p.monthly_price),0) from public.subscriptions s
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
-- 6. User detail: same keys plus employee role/login enrichment
-- ---------------------------------------------------------------------------
create or replace function public.get_platform_user_detail(p_user_id uuid)
returns jsonb language plpgsql security definer set search_path=public,private,pg_temp as $$
declare v_user uuid:=auth.uid(); v_target jsonb;
begin
  if v_user is null or not exists(select 1 from public.platform_admins where user_id=v_user) then
    raise exception 'permission_denied';
  end if;
  select jsonb_build_object(
    'user_id',au.id,
    'email',au.email,
    'full_name',nullif(trim(pr.full_name),''),
    'phone',coalesce(nullif(trim(pr.phone),''),nullif(trim(au.phone),'')),
    'locale',pr.locale,
    'created_at',au.created_at,
    'last_sign_in_at',au.last_sign_in_at,
    'email_confirmed',au.email_confirmed_at is not null,
    'is_platform_admin',exists(select 1 from public.platform_admins pa where pa.user_id=au.id),
    'company_id',pr.active_company_id,
    'company_name',(select c.name from public.companies c where c.id=pr.active_company_id),
    'membership_status',null,
    'is_owner',coalesce((select cm.is_owner from public.company_memberships cm where cm.user_id=au.id and cm.company_id=pr.active_company_id),false),
    'active_company_id',pr.active_company_id
  ) into v_target
  from auth.users au
  left join public.profiles pr on pr.id=au.id
  where au.id=p_user_id;
  if v_target is null then raise exception 'user_not_found'; end if;
  return jsonb_build_object(
    'user',v_target,
    'memberships',coalesce((
      select jsonb_agg(x order by (x->>'joined_at') desc nulls last)
      from (
        select jsonb_build_object(
          'company_id',cm.company_id,
          'company_name',c.name,
          'account_status',c.account_status,
          'is_owner',cm.is_owner,
          'status',cm.status::text,
          'joined_at',cm.joined_at
        ) as x
        from public.company_memberships cm
        left join public.companies c on c.id=cm.company_id
        where cm.user_id=p_user_id
      ) q
    ),'[]'::jsonb),
    'employees',coalesce((
      select jsonb_agg(x order by (x->>'created_at') desc)
      from (
        select jsonb_build_object(
          'id',e.id,
          'company_name',c.name,
          'employee_code',e.employee_code,
          'full_name',e.full_name,
          'active',e.active,
          'role_name',r.name,
          'login_email',e.login_email,
          'has_account',e.user_id is not null,
          'created_at',e.created_at
        ) as x
        from public.employees e
        left join public.companies c on c.id=e.company_id
        left join public.roles r on r.id=e.role_id
        where e.user_id=p_user_id
      ) q
    ),'[]'::jsonb)
  );
end $$;
revoke all on function public.get_platform_user_detail(uuid) from public,anon;
grant execute on function public.get_platform_user_detail(uuid) to authenticated;

commit;
