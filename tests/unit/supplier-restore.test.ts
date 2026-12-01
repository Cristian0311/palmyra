import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Regresión de los dos síntomas que reportaron los usuarios de Proveedores:
 *  1. "No me cargan los proveedores que tenía guardados": el arranque solo pide
 *     `active = true`, así que una fila archivada desaparece de la app sin que
 *     exista ninguna pantalla para volver a verla.
 *  2. "Sale la burbuja de 1 en la cola pero no hay nada": el borrado directo en
 *     la nube no tocaba la cola durable, así que quedaban lápidas y upserts
 *     huérfanos que nadie descartaba.
 *
 * `loadArchivedSuppliers` y `restoreSupplier` no se pueden importar aquí: el
 * grafo de `supabaseSync` necesita `import.meta.env` (Vite). Se verifica el
 * contrato sobre la fuente, igual que `queue-label-coverage.test.ts`.
 */

const source = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

/**
 * Cuerpo de una función declarada con `name(...)` hasta el cierre de su llave.
 * La llave del cuerpo es la primera que aparece con los paréntesis balanceados,
 * porque los valores por defecto (`= {}`) y los tipos de parámetro también llevan
 * llaves y no abren el bloque.
 */
function functionBody(file: string, declaration: string) {
  const start = file.indexOf(declaration);
  assert.notEqual(start, -1, `No se encontró "${declaration}"`);
  let index = start;
  let parens = 0;
  for (; index < file.length; index++) {
    const char = file[index];
    if (char === "(") parens++;
    else if (char === ")") parens--;
    else if (char === "{" && parens === 0) break;
  }
  assert.notEqual(index, file.length, `"${declaration}" no abre un bloque`);
  let depth = 0;
  for (; index < file.length; index++) {
    if (file[index] === "{") depth++;
    else if (file[index] === "}" && --depth === 0) return file.slice(start, index + 1);
  }
  assert.fail(`"${declaration}" no cierra su bloque`);
}

const pull = source("src/services/supabaseSync/pull.ts");
const actions = source("src/store/actions/operationsActions.ts");
const page = source("src/pages/Suppliers.tsx");

test("el arranque sigue ignorando las filas archivadas y la recuperación las pide explícitamente", () => {
  assert.match(functionBody(pull, "async function loadSuppliersOrders"), /\.eq\('active',\s*true\)/);

  const archived = functionBody(pull, "export async function loadArchivedSuppliers");
  assert.match(archived, /\.from\('suppliers'\)/);
  assert.match(archived, /\.eq\('active',\s*false\)/);
  // Sin tenant no hay lectura segura: mejor fallar que traer [].
  assert.match(archived, /if \(!tenant\?\.companyId\) throw/);
  // Un error de red debe distinguirse de "no hay archivados".
  assert.match(archived, /if \(error\) throw error/);
});

test("el mapeo archivado conserva la convención de la lista activa", () => {
  const mapper = functionBody(pull, "export function mapArchivedSupplierRow");
  assert.match(mapper, /typeOfMerchandise:\s*x\.merchandise_type \|\| ''/);
  assert.match(mapper, /rating:\s*Number\(x\.rating\) \|\| 0/);
  assert.match(mapper, /archivedAt:\s*x\.updated_at \|\| ''/);
});

test("restaurar descarta todo lo que volvería a archivar o sobreescribir al proveedor", () => {
  const restore = functionBody(actions, "restoreSupplier: (supplier) =>");
  assert.match(restore, /item\.type === 'supplier_delete' \|\| item\.type === 'supplier'/);
  assert.match(restore, /String\(\(item\.data as any\)\?\.id \?\? ''\) === id/);
  assert.match(restore, /removeFromOfflineQueue\(item\.id\)/);
  // pushSupplierToSupabase envía active:true, así que la vía de alta ya reactiva.
  assert.match(restore, /get\(\)\.updateSupplier\(id, supplier\)/);
  assert.match(restore, /get\(\)\.addSupplier\(supplier\)/);
});

test("el borrado en línea limpia la cola, que es la que dejaba la burbuja en 1", () => {
  const remove = functionBody(actions, "deleteSupplier: (id) =>");
  assert.match(remove, /removeFromOfflineQueueByAction\('supplier_delete', actionId\)/);
  assert.match(remove, /x\.type === 'supplier' && String\(\(x\.data as any\)\?\.id \?\? ''\) === id/);
  // La limpieza solo ocurre cuando la nube confirmó el archivado.
  assert.match(remove, /if \(!ok\) queueDeletion\(\);\s*\n\s*else dropSupersededQueueRows\(\);/);
});

test("la pantalla distingue 'no se pudo cargar' de 'no hay archivados' y avisa antes de eliminar", () => {
  assert.match(page, /onClick={openArchived}/);
  assert.match(page, /Recuperar archivados/);
  // El error se evalúa antes que la lista vacía: si falló, no se dice "no hay".
  assert.match(page, /archived\.error \? \([\s\S]*?\) : archived\.items\.length === 0/);
  assert.match(page, /No se pudieron cargar los proveedores archivados/);
  assert.match(page, /No hay proveedores archivados/);
  assert.match(page, /Se <strong className="text-primary">archivará<\/strong>/);
});
