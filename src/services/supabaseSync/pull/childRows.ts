/**
 * Descarga TODAS las filas hijas de un lote de padres (líneas de venta, pagos,
 * líneas de devolución…). PostgREST corta cada consulta en su tope de filas,
 * así que un `limit` por lote devolvía solo las primeras filas globales y
 * dejaba tickets con total correcto pero sin sus productos. Aquí se pagina por
 * `id` hasta agotar las filas del conjunto filtrado.
 *
 * Con paginación por offset y el conjunto mutando en vuelo (un alta offline
 * confirmada entre páginas), la MISMA fila puede llegar en dos páginas: sin
 * desduplicar por `id`, el ticket mostraba líneas repetidas y el total dejaba
 * de cuadrar. Se desduplica SIEMPRE y se corta si el avance se estanca
 * (páginas idénticas repetidas por un cliente que ignora el cursor).
 */
export const CHILD_ROWS_PAGE_SIZE = 1000;

export type FetchChildRowsOptions = {
  /** Filtro de ventana: `created_at >= sinceIso` (movimientos de caja). */
  sinceColumn?: string;
  sinceIso?: string;
  /** Tope duro de páginas como red de seguridad (1000 × páginas filas). */
  maxPages?: number;
};

export async function fetchChildRows(
  supabase: any,
  table: string,
  parentColumn: string,
  parentIds: readonly string[],
  options: FetchChildRowsOptions = {}
): Promise<any[]> {
  if (!parentIds.length) return [];
  const rows: any[] = [];
  const seen = new Set<string>();
  const size = Math.max(1, Math.trunc(CHILD_ROWS_PAGE_SIZE));
  const maxPages = Math.max(1, Math.trunc(options.maxPages ?? 1000));
  for (let page = 0; page < maxPages; page += 1) {
    const from = page * size;
    let query = supabase.from(table).select('*').in(parentColumn, parentIds);
    if (options.sinceIso && options.sinceColumn) {
      query = query.gte(options.sinceColumn, options.sinceIso);
    }
    const { data, error } = await query.order('id', { ascending: true }).range(from, from + size - 1);
    if (error) throw error;
    const chunk = Array.isArray(data) ? data : [];
    if (!chunk.length) break;
    const before = rows.length;
    for (const row of chunk) {
      const id = String(row?.id ?? '');
      if (id) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      rows.push(row);
    }
    if (chunk.length < size) break;
    // El offset no aportó filas nuevas (página repetida por un cliente que no
    // avanza el cursor): mejor quedarse con lo único ya obtenido que girar en
    // falso hasta el tope de páginas.
    if (rows.length === before) break;
  }
  return rows;
}

/**
 * Colapso defensivo de filas hijas duplicadas por contenido. Medido en
 * producción (MARE): 3,051 `sale_items` para 1,232 líneas lógicas — dos
 * generaciones de ids (uuidv4 de la importación + uuidv5 determinista del
 * materializador sobre ids locales POSICIONALES) conviven bajo el mismo
 * `sale_id`, y `sum(lineas) ≠ sales.total` (0.50/0.33/0.25x) mientras el total
 * del ticket SIEMPRE fue correcto. El lado escritor se corrige aparte; aquí la
 * lectura se autofiere: si las filas crudas no cuadran con el total pero una
 * por fila-contento exacta sí cuadra, se entregan las únicas. Cuando el colapso
 * NO reproduce el total (p. ej. dos líneas idénticas legítimas), se conservan
 * todas: nunca se inventa ni se esconde dinero, solo se quita la copia que el
 * propio total desautoriza.
 *
 * Lo consumen el pull (para pintar el ticket) y el recálculo de comisiones del
 * cierre offline sobre `sale_items` de la nube: sin él, un tenant aún no sanado
 * paga la comisión fija tantas veces como copias existan.
 */
export const CHILD_TOTAL_TOLERANCE = 0.5;

export function collapseContentDuplicates(
  rows: any[],
  fingerprint: (row: any) => string,
  amount: (row: any) => number,
  expected: number
): any[] {
  if (rows.length < 2 || !Number.isFinite(expected)) return rows;
  const rawSum = rows.reduce((acc, r) => acc + amount(r), 0);
  if (Math.abs(rawSum - expected) <= CHILD_TOTAL_TOLERANCE) return rows;
  const seen = new Set<string>();
  const unique: any[] = [];
  for (const r of rows) {
    const key = fingerprint(r);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(r);
  }
  if (unique.length === rows.length) return rows;
  const uniqueSum = unique.reduce((acc, r) => acc + amount(r), 0);
  return Math.abs(uniqueSum - expected) <= CHILD_TOTAL_TOLERANCE ? unique : rows;
}

export const saleItemFingerprint = (r: any) => [
  r.product_id ?? '', r.variant_id ?? '', r.quantity ?? '', r.unit_price ?? '',
  r.line_total ?? '', r.serial_number ?? '',
].join('|');

export const paymentFingerprint = (r: any) => [
  r.method ?? '', r.amount ?? '', r.currency_code ?? '', r.exchange_rate ?? '',
].join('|');

/**
 * Deja las líneas de venta sin sus copias espejo, ticket por ticket.
 *
 * `totalOf` devuelve el `sales.total` guardado para un `sale_id`; si no hay
 * total (o no es finito) el grupo se entrega intacto. Se agrupa ANTES de
 * colapsar: el total es por ticket, así que dos tickets con líneas iguales no
 * pueden canibalizarse entre sí.
 */
export function collapseSaleItemEchoes(
  rows: readonly any[],
  totalOf: (saleId: string) => number | undefined | null
): any[] {
  const grouped = new Map<string, any[]>();
  for (const row of rows) {
    const saleId = String(row?.sale_id ?? '');
    if (!saleId) continue;
    const list = grouped.get(saleId);
    if (list) list.push(row);
    else grouped.set(saleId, [row]);
  }
  return Array.from(grouped.entries()).flatMap(([saleId, list]) =>
    collapseContentDuplicates(list, saleItemFingerprint,
      (r: any) => Number(r.line_total) || 0, Number(totalOf(saleId))));
}
