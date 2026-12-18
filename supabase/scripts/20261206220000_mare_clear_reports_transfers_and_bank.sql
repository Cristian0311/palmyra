begin;

-- Operación solicitada por el dueño (2026-12-06) para la empresa MARE:
-- limpiar traslados, movimientos bancarios, tarjetas a 0 e historial de
-- reportes (ventas/turnos). El inventario NO se toca: productos y
-- stock_balances quedan exactamente igual (huella previa 3c3951eb…, 418 saldos,
-- 19 579 unidades).
--
-- Alcance estrictamente por company_id; idempotente (repetir no falla).

delete from public.sales_return_items ri
 using public.sales_returns r
 where ri.return_id = r.id
   and r.company_id = 'a359f329-d5ea-4d97-8e42-f1d1a7bdc37a';

delete from public.sales_returns
 where company_id = 'a359f329-d5ea-4d97-8e42-f1d1a7bdc37a';

delete from public.warranties
 where company_id = 'a359f329-d5ea-4d97-8e42-f1d1a7bdc37a';

delete from public.commissions
 where company_id = 'a359f329-d5ea-4d97-8e42-f1d1a7bdc37a';

update public.product_serials
   set sale_item_id = null
 where company_id = 'a359f329-d5ea-4d97-8e42-f1d1a7bdc37a'
   and sale_item_id is not null;

delete from public.payments
 where company_id = 'a359f329-d5ea-4d97-8e42-f1d1a7bdc37a';

delete from public.sale_items si
 using public.sales s
 where si.sale_id = s.id
   and s.company_id = 'a359f329-d5ea-4d97-8e42-f1d1a7bdc37a';

delete from public.sales
 where company_id = 'a359f329-d5ea-4d97-8e42-f1d1a7bdc37a';

delete from public.cash_movements
 where company_id = 'a359f329-d5ea-4d97-8e42-f1d1a7bdc37a';

delete from public.cash_sessions
 where company_id = 'a359f329-d5ea-4d97-8e42-f1d1a7bdc37a';

-- Historial de movimientos de stock ligado a ventas y traslados: solo afecta
-- trazabilidad, nunca los saldos (stock_balances se mantiene aparte).
delete from public.stock_movements
 where company_id = 'a359f329-d5ea-4d97-8e42-f1d1a7bdc37a'
   and reference_type in ('sale', 'sale_void', 'legacy_pos', 'transfer');

-- Los items de traslado caen por ON DELETE CASCADE.
delete from public.transfers
 where company_id = 'a359f329-d5ea-4d97-8e42-f1d1a7bdc37a';

delete from public.bank_transactions
 where company_id = 'a359f329-d5ea-4d97-8e42-f1d1a7bdc37a';

-- Tarjetas/cuentas se conservan; solo el saldo vuelve a cero.
update public.bank_accounts
   set balance = 0,
       updated_at = timezone('utc', now())
 where company_id = 'a359f329-d5ea-4d97-8e42-f1d1a7bdc37a';

commit;
