begin;

-- Segunda limpieza solicitada por el dueño para MARE (2026-12-06): dejar la
-- sección de Reportes completamente vacía (nómina incluida) y eliminar la
-- orden de compra creada en Proveedores.
--
-- No toca inventario: productos, stock_balances ni movimientos de stock.
-- Alcance estrictamente por company_id; idempotente (repetir no falla).

delete from public.payroll_items
 where company_id = 'a359f329-d5ea-4d97-8e42-f1d1a7bdc37a'
    or payroll_run_id in (
      select id from public.payroll_runs
       where company_id = 'a359f329-d5ea-4d97-8e42-f1d1a7bdc37a'
    );

delete from public.payroll_runs
 where company_id = 'a359f329-d5ea-4d97-8e42-f1d1a7bdc37a';

delete from public.purchase_items pi
 using public.purchase_orders po
 where pi.purchase_order_id = po.id
   and po.company_id = 'a359f329-d5ea-4d97-8e42-f1d1a7bdc37a';

delete from public.purchase_orders
 where company_id = 'a359f329-d5ea-4d97-8e42-f1d1a7bdc37a';

commit;
