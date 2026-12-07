import type { CartItem, Currency, Payment, Transaction } from '../../../types';
import { isCupLikeCurrency } from './paymentMath';

/**
 * CONTRATO DE MONEDA DE UNA VENTA (aplicado por el POS al cobrar y por el
 * payload que registra la venta en Supabase):
 *
 *  - `sales.total`, `sales.subtotal` y `sale_items.unit_price` /
 *    `sale_items.line_total` se escriben SIEMPRE en la moneda base del ticket,
 *    que es la moneda con `exchange_rate = 1` entre los pagos (para MARE y el
 *    resto de tenants cubanos: CUP). Nunca se guarda un importe de línea en una
 *    moneda extranjera: la conversión ya la hizo el cajero al fijar el precio.
 *  - `payments.amount` se guarda en la moneda entregada por el cliente
 *    (`payments.currency_code`) y `payments.exchange_rate` es el factor que la
 *    lleva a la moneda base. Por eso la suma de pagos se compara en base
 *    (`amount * exchange_rate`) contra `sales.total`.
 *  - `sale_items.discount` / `sale_items.tax` son de la misma moneda base y
 *    satisfacen la identidad `unit_price * quantity - discount + tax =
 *    line_total`. Un ticket es autoconsistente cuando
 *    `sales.total === Σ sale_items.line_total`, y así lo exige el RPC
 *    `palmyra_record_sale` (`total_mismatch`).
 */

/** Redondeo de dinero según la moneda: CUP/MN sin centavos, el resto a 2. */
export function roundMoneyForCurrency(value: number, currencyCode?: string | null): number {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return 0;
  if (!currencyCode || isCupLikeCurrency(currencyCode)) return Math.round(amount);
  return Math.round(amount * 100) / 100;
}


/**
 * The cart line price is the sale's price snapshot. The Product object can be
 * stale after an offline catalog refresh; using product.price first can make
 * the checkout total differ from the line total sent to Supabase.
 */
export function getCartLineUnitPrice(item: Pick<CartItem, 'product' | 'price'>): number {
  const capturedPrice = Number(item.price);
  if (Number.isFinite(capturedPrice) && capturedPrice >= 0) return capturedPrice;

  const productPrice = Number(item.product?.price);
  return Number.isFinite(productPrice) && productPrice >= 0 ? productPrice : 0;
}

/** Use the same recorded line total that the sale RPC persists. */
export function getCartLineSubtotal(item: Pick<CartItem, 'product' | 'price' | 'quantity' | 'total'>): number {
  const recordedTotal = Number(item.total);
  if (Number.isFinite(recordedTotal) && recordedTotal >= 0) return recordedTotal;
  return getCartLineUnitPrice(item) * Math.max(0, Number(item.quantity) || 0);
}

/**
 * Suma de importes de línea YA redondeados por línea. Es el subtotal que muestra
 * el POS y el que se registra: si se sumara el importe exacto y se redondeara
 * solo al final, el total en pantalla podría diferir en céntavos de la suma de
 * las líneas que quedan escritas en `sale_items`.
 */
export function sumCartLineTotals(items: any[], currencyCode?: string | null): number {
  return (Array.isArray(items) ? items : []).reduce(
    (sum, item) => sum + roundMoneyForCurrency(getCartLineSubtotal(item), currencyCode),
    0
  );
}

/** Fila de venta normalizada tal y como se escribe en `sale_items`. */
export interface SaleLinePayload {
  id: string;
  product_id: string;
  product_name: string | null;
  product_sku: string | null;
  product_barcode: string | null;
  quantity: number;
  /** Precio unitario capturado en la venta (snapshot), en la moneda base. */
  unit_price: number;
  /** Alias legado del precio unitario; el RPC lee `price` en versiones antiguas. */
  price: number;
  discount: number;
  tax: number;
  /** Importe de la línea en la moneda base: `unit_price*quantity - discount + tax`. */
  line_total: number;
  /** Alias legado de `line_total`. */
  total: number;
  variant_label: string | null;
  variant_id: string | null;
  serial_number: string | null;
}

function finiteNonNegative(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function optionalText(value: unknown): string | null {
  const text = typeof value === 'string' ? value.trim() : '';
  return text || null;
}
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Clave pagada de una línea de venta.
 *
 * Un id con forma de UUID ya está materializado, así que viaja tal cual: es la
 * misma clave que `childRowId` del journal reenvía desnudo, por lo que el RPC y
 * la bandeja de cambios caen sobre una única fila. Si el carrito llegara sin
 * uuid no se manda el valor cru: el RPC inserta `id::uuid` y un índice de
 * carrito ("0") aborta la venta entera con `invalid input syntax for type uuid`.
 * Se deriva entonces un uuid determinista del contenido de la línea.
 */
export function saleLineKey(rawId: unknown, index: number, contentSeed = ''): string {
  const value = String(rawId ?? '').trim();
  if (UUID_TEXT.test(value)) return value.toLowerCase();
  return deriveStableUuid(`line|${contentSeed}|${value}|${index}`);
}

/**
 * Convierte una fila del carrito en la fila canónica de `sale_items`.
 *
 * El carrito captura el precio final que vio el cajero (`item.price`) y su
 * importe (`item.total`). Si ese importe difiere de `precio × cantidad` no se
 * descarta la diferencia: se expresa como descuento o impuesto de la línea, de
 * modo que `unit_price * quantity - discount + tax = line_total` se cumpla
 * siempre. Antes se escribía `discount = 0, tax = 0` de forma fija, así que una
 * línea repriceada quedaba con un `line_total` que no se deducía de su precio.
 */
export function buildSaleLine(item: any, index: number, currencyCode?: string | null): SaleLinePayload {
  const product = typeof item?.product === 'string' ? null : item?.product;
  const productId = typeof item?.product === 'string' ? item.product : product?.id;
  const quantity = finiteNonNegative(item?.quantity);
  const unitPrice = roundMoneyForCurrency(finiteNonNegative(item?.price ?? product?.price), currencyCode);
  const gross = roundMoneyForCurrency(unitPrice * quantity, currencyCode);
  const recorded = Number(item?.total);
  const lineBase = Number.isFinite(recorded) && recorded >= 0
    ? roundMoneyForCurrency(recorded, currencyCode)
    : gross;
  const explicitDiscount = finiteNonNegative(item?.discount);
  const explicitTax = finiteNonNegative(item?.tax);
  const hasExplicitBreakdown = explicitDiscount > 0 || explicitTax > 0;
  let discount = hasExplicitBreakdown ? explicitDiscount : Math.max(0, gross - lineBase);
  let tax = hasExplicitBreakdown ? explicitTax : Math.max(0, lineBase - gross);
  // Ajuste de un centavo: con desglose explícito el total capturado por el cajero
  // puede no cuadrar con `precio × cantidad - descuento + impuesto`. Se absorbe la
  // diferencia en el componente que no distorsiona el precio base, así el contrato
  // de la línea y el importe cobrado conviven sin romper la suma del ticket.
  let lineTotal = roundMoneyForCurrency(gross - discount + tax, currencyCode);
  if (lineTotal !== lineBase) {
    const drift = lineTotal - lineBase;
    if (drift > 0) discount = roundMoneyForCurrency(discount + drift, currencyCode);
    else tax = roundMoneyForCurrency(tax - drift, currencyCode);
    if (discount < 0 || tax < 0) {
      // No hay margen para cuadrar sin negativos: manda el importe cobrado.
      discount = Math.max(0, roundMoneyForCurrency(discount, currencyCode));
      tax = Math.max(0, roundMoneyForCurrency(tax, currencyCode));
      lineTotal = lineBase;
    } else {
      lineTotal = roundMoneyForCurrency(gross - discount + tax, currencyCode);
    }
  }
  discount = Math.max(0, discount);
  tax = Math.max(0, tax);

  const variantLabel = optionalText(item?.variantLabel ?? item?.selectedSize ?? item?.selectedColor);
  const serialNumber = optionalText(item?.serialNumber);

  return {
    id: saleLineKey(
      item?.id,
      index,
      `${productId}|${variantLabel ?? ''}|${serialNumber ?? ''}|${quantity}|${unitPrice}|${lineTotal}`
    ),
    product_id: String(productId || ''),
    product_name: optionalText(product?.name),
    product_sku: optionalText(product?.sku),
    product_barcode: optionalText(product?.barcode),
    quantity,
    unit_price: unitPrice,
    price: unitPrice,
    discount,
    tax,
    line_total: lineTotal,
    total: lineTotal,
    variant_label: variantLabel,
    // La variante se resuelve por etiqueta en el servidor (ver resolveVariantId y
    // el RPC); el carrito local no conoce el UUID cloud de la variante.
    variant_id: optionalText(item?.variantId),
    serial_number: serialNumber,
  };
}

/**
 * Todas las líneas de una venta y su total. El total ES la suma de las líneas
 * ya redondeadas: nunca un número independiente calculado en otra pantalla.
 * Así `sales.total === Σ sale_items.line_total` queda garantizado en el payload,
 * sin depender de que el servidor lo valide después.
 */
export function buildSaleLines(items: any[], currencyCode?: string | null): { lines: SaleLinePayload[]; subtotal: number; total: number } {
  const lines = (Array.isArray(items) ? items : []).map((item, index) => buildSaleLine(item, index, currencyCode));
  const subtotal = lines.reduce((sum, line) => sum + line.line_total, 0);
  const total = roundMoneyForCurrency(subtotal, currencyCode);
  return { lines, subtotal, total };
}

/**
 * UUID determinista y síncrono a partir de una semilla de texto.
 *
 * No es criptográfico (expansión FNV-1a de 128 bits): sirve solo para dar una
 * clave primaria estable a las filas hijas de una venta, de modo que un mismo
 * pago no pueda escribirse dos veces con identificadores distintos. Con
 * `crypto.subtle` habría que hacer asíncrono el constructores del payload.
 */
export function deriveStableUuid(seed: string): string {
  const bytes: number[] = [];
  for (let round = 0; round < 2; round++) {
    let hash = 0xcbf29ce484222325n ^ BigInt(round * 0x9e3779b97f4a7c15);
    for (let i = 0; i < seed.length; i++) {
      hash ^= BigInt(seed.charCodeAt(i) & 0xff);
      hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
    }
    for (let shift = 56; shift >= 0; shift -= 8) bytes.push(Number((hash >> BigInt(shift)) & 0xffn));
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface SalePaymentPayload {
  id: string;
  method: string;
  currency_code: string | null;
  amount: number;
  exchange_rate: number;
  reference: string | null;
}

/**
 * Pagos de la venta con clave primaria estable.
 *
 * `payments.id` se deriva de `venta + posición`, salvo que el pago ya traiga un
 * id. Antes el payload de sync generaba `crypto.randomUUID()` en cada llamada y
 * el RPC generaba `gen_random_uuid()` cuando no venía id: cada reintento o
 * republicación creaba filas de pago nuevas en lugar de actualizar las suyas.
 */
/** Clave pagada del cobro: uuid propio si lo tiene; si no, derivada del contenido. */
function salePaymentKey(payment: any, saleId: string, index: number): string {
  const value = String(payment?.id ?? '').trim();
  if (UUID_TEXT.test(value)) return value.toLowerCase();
  const content = [
    payment?.method,
    payment?.currencyCode ?? payment?.currency_code,
    payment?.amount,
    payment?.exchangeRate ?? payment?.exchange_rate,
    payment?.reference,
    payment?.bankCardId,
  ].join('|');
  return deriveStableUuid(`pay|${saleId}|${content}|${index}`);
}

export function buildSalePayments(payments: any[], saleId: string): SalePaymentPayload[] {
  return (Array.isArray(payments) ? payments : []).map((payment, index) => {
    const code = optionalText(payment?.currencyCode ?? payment?.currency_code);
    const rate = Number(payment?.exchangeRate ?? payment?.exchange_rate);
    const amount = finiteNonNegative(payment?.amount);
    return {
      id: salePaymentKey(payment, saleId, index),
      method: payment?.method === 'transfer' ? 'bank_transfer' : payment?.method || 'cash',
      currency_code: code,
      amount: roundMoneyForCurrency(amount, code),
      exchange_rate: Number.isFinite(rate) && rate > 0 ? rate : 1,
      reference: optionalText(payment?.reference),
    };
  });
}

/**
 * Moneda real del ticket. `sales.total` está expresado en la moneda base, y la
 * moneda base del ticket es la que se entrega con tasa 1. Si los pagos no
 * aclaran la moneda se conserva la del tenant.
 *
 * Esto corrige el etiquetado: con el contexto SaaS en caché incompleto,
 * `getActiveTenant()` devuelve 'USD' como último recurso y el ticket se
 * guardaba marcado en USD aunque cada línea y cada pago estuvieran en CUP.
 * Un ticket cobrado íntegramente en CUP (o MN) a tasa 1 se etiqueta CUP.
 */
export function resolveSaleCurrencyCode(payments: SalePaymentPayload[], fallback?: string | null): string | null {
  const baseCodes = Array.from(
    new Set(
      payments
        .filter((payment) => Number(payment.exchange_rate) === 1)
        .map((payment) => payment.currency_code)
        .filter((code): code is string => Boolean(code))
    )
  );
  if (baseCodes.length === 1) return baseCodes[0];
  if (baseCodes.length > 1 && baseCodes.every((code) => isCupLikeCurrency(code))) return 'CUP';
  const text = typeof fallback === 'string' ? fallback.trim() : '';
  return text || null;
}

export type CheckoutPaymentLine = {
  code: string;
  amount: number;
  method: Payment['method'];
  bankCardId?: string;
};

export function finalizeCheckoutPayments(
  paymentLines: CheckoutPaymentLine[],
  currencies: Currency[],
  baseCurrency: Currency,
): Payment[] {
  return paymentLines
    .filter(payment => Number.isFinite(payment.amount) && payment.amount > 0)
    .map(payment => {
      const currency = currencies.find(item => item.code === payment.code);
      const isBase = payment.code === baseCurrency.code ||
        (payment.code === 'MN' && baseCurrency.code === 'CUP');
      const configuredRate = Number(currency?.rateToBase);
      const exchangeRate = isBase
        ? 1
        : (Number.isFinite(configuredRate) && configuredRate > 0 ? configuredRate : null);

      if (exchangeRate === null) {
        throw new Error(
          `No existe una tasa de cambio válida para ${payment.code}. Actualiza las monedas antes de cobrar.`,
        );
      }

      let amount = payment.amount;
      if (payment.code === 'CUP') {
        amount = Math.round(amount);
      } else if (payment.code === 'USD' && payment.method === 'cash') {
        amount = Math.round(amount * 100) / 100;
      }

      return {
        // Identidad del cobro desde su nacimiento: el journal y el RPC reenvían
        // este mismo uuid, así una fila hija ya no nace dos veces.
        id: crypto.randomUUID(),
        currencyCode: payment.code as Payment['currencyCode'],
        amount,
        exchangeRate,
        method: payment.method,
        bankCardId: payment.bankCardId,
      };
    });
}

export function buildTransactionTicketId(transactions: Transaction[], randomUuid = crypto.randomUUID()): string {
  const maxTicketNum = transactions.reduce((max, transaction) => {
    const source = `${transaction.ticketNumber || ''} ${transaction.id || ''}`;
    const match = source.match(/(?:PALMYRA-)?TK(\d+)/i);
    return match ? Math.max(max, parseInt(match[1], 10)) : max;
  }, 0);

  const nextTicketNum = Math.max(transactions.length, maxTicketNum) + 1;
  // Código corto y legible (TK13-AABBCC). La unicidad real la da el UUID del
  // registro; el sufijo evita colisiones entre cajas que reinician la serie.
  const serial = randomUuid.replace(/-/g, '').slice(0, 6).toUpperCase();
  return `TK${nextTicketNum.toString().padStart(2, '0')}-${serial}`;
}

export function aggregateTransferPayments(payments: Payment[]): Map<string, number> {
  const totals = new Map<string, number>();
  for (const payment of payments) {
    if (payment.method !== 'transfer' || !payment.bankCardId) continue;
    totals.set(
      payment.bankCardId,
      (totals.get(payment.bankCardId) || 0) + payment.amount,
    );
  }
  return totals;
}
