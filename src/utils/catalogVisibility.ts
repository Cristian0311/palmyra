/**
 * Visibilidad del catálogo tras un borrado.
 *
 * Borrar un producto NO borra la fila en la nube: `palmyra_archive_product`
 * escribe `status = 'archived'` (migración 20261007153500) para que el borrado
 * sea idempotente entre equipos. Por eso la fila sigue llegando en cada pull y
 * cada equipo tiene que descartarla; si no, el producto borrado desde un móvil
 * reaparece en el inventario de los demás, que era la queja medida en producción.
 *
 * La regla es la misma que `deleteProduct` aplica en local: un borrado manda
 * sobre cualquier edición pendiente del mismo id.
 */

const ARCHIVED_STATUS = 'archived';

type StatusCarrier = { status?: string | null } | null | undefined;

/** `true` solo para la marca canónica de borrado; un estado vacío sigue siendo catálogo. */
export function isArchivedProduct(product: StatusCarrier): boolean {
  return String(product?.status || '').trim().toLowerCase() === ARCHIVED_STATUS;
}

/** Ids que la nube reporta archivados, para veto sobre las copias locales. */
export function archivedProductIdSet(rows: readonly StatusCarrier[] | undefined): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(rows)) return ids;
  for (const row of rows) {
    const id = String((row as { id?: unknown })?.id || '');
    if (id && isArchivedProduct(row)) ids.add(id);
  }
  return ids;
}

/** Quita del catálogo visible todo producto archivado por la nube o por sí mismo. */
export function removeArchivedProducts<T extends { id?: unknown; status?: string | null }>(
  products: readonly T[] | undefined,
  archivedIds: ReadonlySet<string>,
): T[] {
  if (!Array.isArray(products)) return [];
  return products.filter(product =>
    !isArchivedProduct(product) && !archivedIds.has(String(product?.id || '')),
  );
}
