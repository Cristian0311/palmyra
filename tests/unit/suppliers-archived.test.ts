import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

/**
 * Recuperación de proveedores archivados (bug MARE): el borrado es blando y el
 * arranque solo trae active=true, así que un proveedor archivado desaparece de
 * todos los dispositivos. Este test cubre el mapeo puro de una fila archivada a
 * ArchivedSupplier, reutilizado por loadArchivedSuppliers.
 */

// pull.ts importa saas.ts, que lee import.meta.env en el ámbito del módulo y
// tsx no lo define. El mismo hook mínimo de cloud-bootstrap-window lo neutraliza.
(globalThis as any).__VITE_ENV__ = {};
const LOADER = [
  'export async function load(url, context, nextLoad) {',
  '  const r = await nextLoad(url, context);',
  '  if (url.includes("/src/") && r && r.source) {',
  '    const text = r.source.toString();',
  '    if (text.includes("import.meta.env")) {',
  '      return { ...r, source: text.replaceAll("import.meta.env", "(import.meta.env ?? globalThis.__VITE_ENV__)") };',
  '    }',
  '  }',
  '  return r;',
  '}'
].join('\n');
register('data:text/javascript;charset=utf-8,' + encodeURIComponent(LOADER));

const pullModule = await import(pathToFileURL(resolve(process.cwd(), 'src/services/supabaseSync/pull.ts')).href);
const { mapArchivedSupplierRow, loadArchivedSuppliers } = pullModule;

test("mapArchivedSupplierRow reuses the supplier mapping and carries the archive date", () => {
  const row = mapArchivedSupplierRow({
    id: "sup-1",
    name: "Distribuidora MARE",
    phone: "+53 5555 1234",
    address: "Calle 23 #456",
    email: "ventas@mare.cu",
    rating: "4",
    merchandise_type: "alimentos",
    updated_at: "2026-11-28T01:20:02.666547+00:00",
  });

  assert.deepEqual(row, {
    id: "sup-1",
    name: "Distribuidora MARE",
    phone: "+53 5555 1234",
    address: "Calle 23 #456",
    email: "ventas@mare.cu",
    rating: 4,
    typeOfMerchandise: "alimentos",
    archivedAt: "2026-11-28T01:20:02.666547+00:00",
  });
});

test("mapArchivedSupplierRow fills empty fields and never invents an archive date", () => {
  const bare = mapArchivedSupplierRow({ id: "sup-2" });
  assert.equal(bare.name, "");
  assert.equal(bare.phone, "");
  assert.equal(bare.address, "");
  assert.equal(bare.email, "");
  assert.equal(bare.rating, 0);
  assert.equal(bare.typeOfMerchandise, "");
  assert.equal(bare.archivedAt, "");
  // Rating no numérico y updated_at nulo no deben romperse ni fabricar valores.
  assert.equal(mapArchivedSupplierRow({ id: "sup-3", rating: "x", updated_at: null }).rating, 0);
  assert.equal(mapArchivedSupplierRow({ id: "sup-4", updated_at: null }).archivedAt, "");
});

test("loadArchivedSuppliers is exposed and rejects when there is no tenant (no silent [])", async () => {
  assert.equal(typeof loadArchivedSuppliers, "function");
  // Sin Supabase configurado el error debe propagarse: la UI distingue
  // "no se pudo cargar" de "no hay archivados" precisamente por esto.
  await assert.rejects(() => loadArchivedSuppliers());
});
