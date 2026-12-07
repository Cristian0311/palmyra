/**
 * La fecha de negocio (`businessDate`, `YYYY-MM-DD`) la elige el cajero al
 * arquear la caja y Supabase guarda solo el instante de creación. Al fusionar
 * un snapshot remoto hay que conservar la elegida en el equipo o la venta
 * volvería a agruparse en el día de creación tras un pull/refresco.
 */
export function keepLocalBusinessDate<T extends Record<string, any>>(
  remoteItem: T | undefined,
  localItem: T | undefined
): T | undefined {
  if (!remoteItem || !localItem) return remoteItem;
  if (remoteItem.businessDate || !localItem.businessDate) return remoteItem;
  return { ...remoteItem, businessDate: localItem.businessDate };
}

const PLACEHOLDER_LINE_NAMES = new Set(['producto', 'desconocido', '']);

/**
 * Snapshot del nombre de una línea de venta. La nube no guarda el nombre del
 * producto en `sale_items`: si el catálogo ya no tiene ese producto (archivado
 * o borrado), el mapper entrega el marcador genérico y el ticket perdía el
 * nombre con el que se vendió. El texto local ya capturado es el único
 * registro, así que se conserva mientras la descarga no traiga uno real.
 */
export function keepLocalItemNames<T extends Record<string, any>>(
  remoteItem: T | undefined,
  localItem: T | undefined
): T | undefined {
  if (!remoteItem || !localItem) return remoteItem;
  const remoteLines = remoteItem.items;
  const localLines = localItem.items;
  if (!Array.isArray(remoteLines) || !Array.isArray(localLines) || localLines.length === 0) return remoteItem;

  const localById = new Map<string, any>();
  for (const line of localLines) if (line?.id != null) localById.set(String(line.id), line);

  let touched = false;
  const items = remoteLines.map((line: any) => {
    const previous = line?.id != null ? localById.get(String(line.id)) : undefined;
    if (!previous) return line;
    const incomingName = String(line?.product?.name ?? '').trim();
    if (!PLACEHOLDER_LINE_NAMES.has(incomingName.toLowerCase())) return line;
    const previousName = String(previous?.product?.name ?? '').trim();
    if (!previousName || PLACEHOLDER_LINE_NAMES.has(previousName.toLowerCase())) return line;
    touched = true;
    return { ...line, product: { ...(line?.product || {}), name: previousName } };
  });
  return touched ? { ...remoteItem, items } : remoteItem;
}

export function replaceRemoteRecords<T extends Record<string, any>>(
  remoteData: T[] | undefined,
  localData: T[],
  pendingIds: Set<string>,
  idKey = 'id'
): T[] {
  if (!Array.isArray(remoteData)) return localData;

  const localById = new Map<string, T>();
  for (const item of localData) {
    const id = item?.[idKey];
    if (id != null) localById.set(String(id), item);
  }

  const byId = new Map<string, T>();
  for (const item of remoteData) {
    const id = item?.[idKey];
    if (id != null) byId.set(String(id), item);
  }

  // El remoto es la autoridad del resto de campos; la fecha de negocio es
  // local y se conserva mientras Supabase no la devuelva.
  for (const [id, remoteItem] of byId) {
    const preserved = keepLocalBusinessDate(remoteItem, localById.get(id));
    if (preserved && preserved !== remoteItem) byId.set(id, preserved);
  }

  for (const item of localData) {
    const id = item?.[idKey];
    if (id != null && pendingIds.has(String(id)) && !byId.has(String(id))) {
      byId.set(String(id), item);
    }
  }

  return Array.from(byId.values());
}
