import type { Transaction } from '../../types';
import { buildSaleLines, buildSalePayments, resolveSaleCurrencyCode } from '../../modules/pos/utils/checkoutUtils';

/**
 * Payload de registro de venta para el reintento diferido (`pushTransactionTo
 * Supabase`). Comparte con `callProcessTransactionRPC` la misma aritmética de
 * línea (`buildSaleLines`) y la misma identidad de pagos (`buildSalePayments`),
 * para que el ticket que se envía desde la cola offline sea autoconsistente:
 * `p_total === Σ p_items[].line_total` y cada línea cumple
 * `unit_price * quantity - discount + tax = line_total`.
 *
 * `p_currency_code` se deduce de los pagos cobrados a tasa 1; si no aclaran la
 * moneda se envía null y el servidor usa la moneda base de la empresa.
 */
function salePayload(tx:Transaction,companyId:string,authUserId:string){
  const saleId = String(tx.remoteId || tx.id || '');
  const payments = buildSalePayments(tx.payments, String(tx.id || saleId));
  const currencyCode = resolveSaleCurrencyCode(payments, null);
  const { lines, total } = buildSaleLines(tx.items, currencyCode);
  return {
    p_sale_id:saleId,
    p_company_id:companyId,
    p_warehouse_id:tx.branchId,
    p_cash_session_id:tx.sessionId||null,
    p_user_id:tx.userId||authUserId,
    p_total: lines.length ? total : (Number(tx.total)||0),
    p_currency_code:currencyCode,
    p_notes:tx.notes||'',
    p_customer_id:tx.customerId||null,
    p_items:lines,
    p_payments:payments
  };
}
export { salePayload };
