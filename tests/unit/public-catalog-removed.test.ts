/**
 * El Catálogo Digital público quedó cancelado el 28-nov-2026 por orden del dueño.
 * Solo existía código muerto: un modal del sidebar que prometía el plan Ciudadela,
 * el tipo de cola `catalog_config` que nadie encolaba y la tabla `company_catalogs`,
 * borrada en producción por 20261003080000. Estas pruebas evitan que vuelva a
 * aparecer de forma fragmentada y, sobre todo, que el barrido se lleve por delante
 * el catálogo de productos del POS, que no tiene nada que ver.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";

const source = (path: string) => readFileSync(path, "utf8");

const layout = source("src/components/Layout.tsx");
const navAccess = source("src/utils/navAccess.ts");
const app = source("src/App.tsx");
const planAccess = source("src/services/planAccess.ts");
const saasConfig = source("src/config/saas.ts");
const queueTypes = source("src/services/offlineQueueTypes.ts");
const replay = source("src/services/offline/processQueueItem.ts");
const contract = source("src/services/offline/syncContract.ts");
const diagnostics = source("src/services/supabaseSync/diagnostics.ts");

test("the sidebar no longer advertises a catalog that does not exist", () => {
  assert.doesNotMatch(layout, /showOnlineCatalogInfo|comingSoon|Cat[áa]logo (Online|Digital)/);
  assert.doesNotMatch(layout, /href:\s*["']\/catalog["']/);
  // El inventario de secciones vive ahora en navAccess: misma barrera.
  assert.doesNotMatch(navAccess, /showOnlineCatalogInfo|comingSoon|Cat[áa]logo (Online|Digital)/);
  assert.doesNotMatch(navAccess, /href:\s*["']\/catalog["']/);
  assert.doesNotMatch(app, /["']\/catalog["']/);
  assert.ok(!existsSync("src/pages/DigitalCatalog.tsx"));
});

test("the plan gate has no catalog feature on either side", () => {
  assert.doesNotMatch(planAccess, /digital_catalog/);
  assert.doesNotMatch(saasConfig, /Cat[áa]logo digital/i);
  for (const file of readdirSync("supabase/migrations")) {
    assert.doesNotMatch(readFileSync(`supabase/migrations/${file}`, "utf8"), /digital_catalog/);
  }
});

test("the offline queue dropped catalog_config without breaking its siblings", () => {
  assert.doesNotMatch(queueTypes, /catalog_config/);
  assert.doesNotMatch(replay, /catalog_?[Cc]onfig/);
  assert.doesNotMatch(contract, /catalog_config/);
  // `receipt_config` y `store_config` siguen compartiendo el mismo case de replay.
  assert.match(replay, /case 'receipt_config':\s*case 'store_config': \{/);
  assert.match(contract, /store_config: 'Configuración de la empresa'/);
  // `company_catalogs` deja de anunciarse como tabla leíble: ya no existe en el esquema.
  assert.doesNotMatch(diagnostics, /company_catalogs/);
});

test("the POS product catalog survived the sweep", () => {
  assert.ok(existsSync("src/components/POSCatalog.tsx"));
  assert.match(source("src/store/storeTypes.ts"), /refreshGlobalCatalogData/);
  assert.match(source("src/pages/POS.tsx"), /<POSCatalog/);
});
