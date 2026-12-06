/**
 * Descarga TODAS las filas hijas de un lote de padres (líneas de venta, pagos,
 * líneas de devolución…). PostgREST corta cada consulta en su tope de filas,
 * así que un `limit` por lote devolvía solo las primeras filas globales y
 * dejaba tickets con total correcto pero sin sus productos. Aquí se pagina por
 * `id` hasta agotar las filas del conjunto filtrado.
 */
export const CHILD_ROWS_PAGE_SIZE = 1000;

export async function fetchChildRows(
  supabase: any,
  table: string,
  parentColumn: string,
  parentIds: readonly string[]
): Promise<any[]> {
  if (!parentIds.length) return [];
  const rows: any[] = [];
  for (let from = 0; ; from += CHILD_ROWS_PAGE_SIZE) {
    const { data, error } = await supabase
      .from(table)
      .select('*')
      .in(parentColumn, parentIds)
      .order('id', { ascending: true })
      .range(from, from + CHILD_ROWS_PAGE_SIZE - 1);
    if (error) throw error;
    if (!data?.length) break;
    rows.push(...data);
    if (data.length < CHILD_ROWS_PAGE_SIZE) break;
  }
  return rows;
}
