import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Regresión de Proveedores tras el incidente de MARE: eliminar un proveedor
 * debe ser definitivo y jamás debe dejar la fila en `active = false`, porque el
 * arranque solo trae `active = true` y un proveedor archivado desaparece de
 * todos los dispositivos sin pantalla que lo devuelva.
 *
 * Además, borrar un proveedor ya no se bloquea por órdenes cerradas: las
 * órdenes recibidas o canceladas quedan en «Órdenes» y la FK de
 * `purchase_orders.supplier_id` es ON DELETE SET NULL.
 */

const source = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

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

const mutations = source("src/services/supabaseSync/mutations.ts");
const pull = source("src/services/supabaseSync/pull.ts");
const actions = source("src/store/actions/operationsActions.ts");
const storeTypes = source("src/store/storeTypes.ts");
const page = source("src/pages/Suppliers.tsx");
const queueReplay = source("src/services/offline/processQueueItem.ts");

test("eliminar un proveedor borra la fila: nunca se escribe active = false", () => {
  const remove = functionBody(mutations, "export async function deleteSupplierFromSupabase");
  assert.match(remove, /\.from\('suppliers'\)\.delete\(\)/);
  assert.match(remove, /\.eq\('id',id\)/);
  assert.match(remove, /\.eq\('company_id',companyId\)/);
  // Ni el borrado puntual ni el reinicio selectivo pueden archivar proveedores.
  assert.doesNotMatch(mutations, /from\('suppliers'\)\.update\(\{active:false\}\)/);
});

test("el reinicio de datos borra proveedores y reporta el error real", () => {
  // Firma con tipo de retorno con llaves: se delimita por la siguiente función.
  const resetStart = mutations.indexOf("export async function clearSelectedDataFromSupabase");
  assert.notEqual(resetStart, -1);
  const reset = mutations.slice(resetStart, mutations.indexOf("export async function clearHistoryFromSupabase", resetStart));
  const suppliersLine = reset.split("\n").find(line => line.includes("has('suppliers')"));
  assert.ok(suppliersLine, "El reinicio selectivo debe tratar la sección suppliers");
  assert.match(suppliersLine!, /from\('suppliers'\)\.delete\(\)/);
  assert.match(suppliersLine!, /if\(error\)failed\.push\('suppliers: '/);
  // El reinicio completo también los elimina con la misma semántica.
  const wipeStart = mutations.indexOf("export async function clearSupabaseData");
  const wipe = mutations.slice(wipeStart, resetStart);
  assert.match(wipe, /'customers','suppliers'/);
});

test("el replay de la cola usa el mismo borrado definitivo", () => {
  assert.match(queueReplay, /case 'supplier_delete': \{[\s\S]*?deleteSupplierFromSupabase\(id\)/);
  assert.match(queueReplay, /No se pudo sincronizar la eliminación del proveedor\./);
  assert.doesNotMatch(queueReplay, /desactivación del proveedor/);
});

test("el arranque sigue trayendo los proveedores activos y no existe la recuperación de archivados", () => {
  assert.match(functionBody(pull, "async function loadSuppliersOrders"), /\.eq\('active',\s*true\)/);
  assert.doesNotMatch(pull, /loadArchivedSuppliers|mapArchivedSupplierRow|ArchivedSupplier/);
  assert.doesNotMatch(page, /loadArchivedSuppliers|ArchivedSupplier|archivedModal|Recuperar archivados/);
  assert.doesNotMatch(actions, /restoreSupplier/);
  assert.doesNotMatch(storeTypes, /restoreSupplier/);
});

test("la eliminación en pantalla es definitiva y solo bloquean las órdenes sin cerrar", () => {
  // Recibidas y canceladas son historial: no impiden borrar al proveedor.
  assert.match(
    page,
    /const blockingOrdersFor = \(supplierId: string\) => supplierOrders\.filter\(order => order\.supplierId === supplierId && order\.status !== 'received' && order\.status !== 'cancelled'\)/
  );
  assert.ok(!/onClick={openArchived}/.test(page));
  assert.match(page, /Se borrará <strong className="text-primary">definitivamente<\/strong>/);
  assert.match(page, /Sus \{historyOrders === 1 \? 'orden del historial se conserva'/);
  assert.match(page, /disabled=\{blocking > 0\}/);
  // La cola se limpia solo cuando la nube confirmó el borrado.
  assert.match(actions, /removeFromOfflineQueueByAction\('supplier_delete', actionId\)/);
  assert.match(actions, /if \(!ok\) queueDeletion\(\);\s*\n\s*else dropSupersededQueueRows\(\);/);
});
