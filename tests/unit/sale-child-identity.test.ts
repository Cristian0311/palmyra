/**
 * Identidad de las filas hijas de venta (`sale_items`, `sale_payments`).
 *
 * Medido en producción (MARE, 2026-12-06): 3.051 `sale_items` para 1.232 líneas
 * lógicas. El journal enviaba `<ventaUuid>:item:<lineaUuid>` y el servidor
 * derivaba `md5(...)` sobre esa cadena, es decir una PK NUEVA para una línea que
 * ya existía con `<lineaUuid>` — 1.821/1.821 de los ids del journal apuntaban a
 * una hermana ya materializada. Cada vuelta pull→push añadía una generación.
 *
 * Estos tests fijan la contract que corta el bucle: un id con forma de UUID viaja
 * DESNUDO (el materializador lo pasa tal cual y cae en `on conflict (id) do
 * update`); solo los tokens legacy no-UUID se componen, y se componen igual cada
 * vez para no perder filas.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { importLegacyState } from "../../src/services/localDb/importLegacy";
import { createMemoryDriver } from "../../src/services/localDb/memoryDriver";
import { createLegacyShadowWriter } from "../../src/services/localDb/legacyShadow";
import { createMemoryShadowIndexStore } from "../../src/services/localDb/shadowIndex";
import {
  buildSalePayments,
  deriveStableUuid,
  saleLineKey,
} from "../../src/modules/pos/utils/checkoutUtils";
import { collapseSaleItemEchoes } from "../../src/services/supabaseSync/pull/childRows";
import type { ChangeRecord, LocalRow } from "../../src/services/localDb/contract";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const DEVICE = "device-a";
const SALE = "aaaaaaaa-1111-4111-8111-111111111111";
const LINE_A = "bbbbbbbb-2222-4222-8222-222222222222";
const LINE_B = "cccccccc-3333-4333-8333-333333333333";
const PAY_A = "dddddddd-4444-4444-8444-444444444444";
const META = { companyId: COMPANY, originDevice: DEVICE, now: "2026-12-06T10:00:00.000Z" };

function legacyState(items: unknown[], payments: unknown[], saleId = SALE): Record<string, unknown> {
  return {
    transactions: [
      {
        id: saleId,
        branchId: "wh-1",
        userId: "u-1",
        date: "2026-11-20T10:00:00.000Z",
        total: 240,
        status: "completed",
        items,
        payments,
      },
    ],
  };
}

function childIds(batches: Partial<Record<string, LocalRow[]>>, table: string): string[] {
  return (batches[table] || []).map(row => String(row.id)).sort();
}

test("un id de línea con forma de UUID viaja desnudo: el materializador actualiza la fila", () => {
  const { batches } = importLegacyState(
    legacyState(
      [{ id: LINE_A, product: { id: "p-1", name: "Perfume" }, quantity: 2, price: 120, total: 240 }],
      [{ id: PAY_A, currencyCode: "CUP", amount: 240, exchangeRate: 1, method: "cash" }],
    ),
    META,
  );

  assert.deepEqual(childIds(batches, "sale_items"), [LINE_A]);
  assert.deepEqual(childIds(batches, "sale_payments"), [PAY_A]);
});

test("un token legacy sin forma de UUID conserva la clave compuesta estable", () => {
  const { batches } = importLegacyState(
    legacyState([{ id: "line-1", product: { id: "p-1" }, quantity: 1, price: 120, total: 120 }], []),
    META,
  );

  assert.deepEqual(childIds(batches, "sale_items"), [`${SALE}:item:line-1`]);
});

test("una línea sin id se deriva por índice y no choca al reimportar el mismo estado", () => {
  const state = legacyState([{ product: { id: "p-1" }, quantity: 1, price: 120, total: 120 }], []);
  const first = importLegacyState(state, META);
  const second = importLegacyState(state, META);

  assert.deepEqual(childIds(first.batches, "sale_items"), [`${SALE}:item:0`]);
  assert.deepEqual(childIds(second.batches, "sale_items"), childIds(first.batches, "sale_items"));
});

test("un UUID repetido en el lote no pierde la segunda línea: cede a la forma compuesta", () => {
  const { batches, report } = importLegacyState(
    {
      transactions: [
        {
          id: SALE,
          branchId: "wh-1",
          userId: "u-1",
          date: "2026-11-20T10:00:00.000Z",
          total: 240,
          status: "completed",
          items: [
            { id: LINE_A, product: { id: "p-1" }, quantity: 1, price: 120, total: 120 },
            { id: LINE_A, product: { id: "p-2" }, quantity: 1, price: 120, total: 120 },
          ],
          payments: [],
        },
      ],
    },
    META,
  );

  const ids = childIds(batches, "sale_items");
  assert.equal(ids.length, 2, "ninguna línea puede desaparecer del lote");
  assert.ok(ids.includes(LINE_A));
  assert.ok(ids.some(id => id !== LINE_A));
  assert.ok(report.warnings.some(w => w.includes("sale_items")));
});

test("saleLineKey: uuid propio verbatim y derivación determinista para el resto", () => {
  assert.equal(saleLineKey(LINE_A, 0, "seed"), LINE_A);
  assert.equal(saleLineKey(` ${LINE_A.toUpperCase()} `, 3), LINE_A.toLowerCase(), "se normaliza a minúsculas");

  const seedA = `${SALE}|p-1|||2|120|240`;
  const derived = saleLineKey("line-1", 0, seedA);
  assert.equal(derived, saleLineKey("line-1", 0, seedA), "el mismo contenido produce la misma clave");
  assert.notEqual(derived, saleLineKey("line-1", 1, seedA), "la posición separa líneas idénticas");
  assert.match(derived, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

test("los cobros nacen con su PK y la conservan al reenviar el payload", () => {
  const fresh = buildSalePayments([{ method: "cash", currencyCode: "CUP", amount: 240, exchangeRate: 1 }], SALE);
  const again = buildSalePayments([{ method: "cash", currencyCode: "CUP", amount: 240, exchangeRate: 1 }], SALE);
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].id, again[0].id, "sin id propio la clave debe ser determinista, no randomUUID()");
  assert.match(fresh[0].id, /^[0-9a-f]{8}-[0-9a-f]{4}-5/);

  const carried = buildSalePayments([{ id: PAY_A, method: "cash", currencyCode: "CUP", amount: 240, exchangeRate: 1 }], SALE);
  assert.equal(carried[0].id, PAY_A, "un cobro ya materializado conserva su PK");
});

test("deriveStableUuid devuelve un uuid v5 estable", () => {
  assert.equal(deriveStableUuid("palmyra-test"), deriveStableUuid("palmyra-test"));
  assert.notEqual(deriveStableUuid("a"), deriveStableUuid("b"));
  assert.match(deriveStableUuid("palmyra-test"), /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

function setup(now = () => "2026-12-06T10:00:00.000Z") {
  const driver = createMemoryDriver({ now });
  const writer = createLegacyShadowWriter({
    driver,
    companyId: COMPANY,
    originDevice: DEVICE,
    index: createMemoryShadowIndexStore(),
    now,
  });
  return { driver, writer };
}

async function childEvents(driver: ReturnType<typeof createMemoryDriver>): Promise<string[]> {
  const changes = (await driver.changes(0, 10000)) as ChangeRecord[];
  return changes
    .filter(change => change.table === "sale_items" || change.table === ("sale_payments" as ChangeRecord["table"]))
    .map(change => `${change.table}:${change.row_id}`)
    .sort();
}

test("el journal envía la PK de la nube sin envolver: el eco no nace en el push", async () => {
  const { driver, writer } = setup();
  await driver.ready();
  await writer.sync(JSON.stringify({
    state: {
      branches: [{ id: "wh-1", name: "Almacén", isMain: true }],
      ...legacyState(
        [{ id: LINE_A, product: { id: "p-1", name: "Perfume" }, quantity: 2, price: 120, total: 240 }],
        [{ id: PAY_A, currencyCode: "CUP", amount: 240, exchangeRate: 1, method: "cash" }],
      ),
    },
    version: 2,
  }));

  assert.deepEqual(await childEvents(driver), [`sale_items:${LINE_A}`, `sale_payments:${PAY_A}`]);
});

test("propiedad anti-eco: la PK devuelta por la nube vuelve a viajar idéntica, no genera otra", async () => {
  const first = setup();
  await first.driver.ready();
  const stateWith = (lineId: string) => JSON.stringify({
    state: {
      branches: [{ id: "wh-1", name: "Almacén", isMain: true }],
      ...legacyState(
        [{ id: lineId, product: { id: "p-1", name: "Perfume" }, quantity: 2, price: 120, total: 240 }],
        [],
      ),
    },
    version: 2,
  });
  await first.writer.sync(stateWith(LINE_A));
  const published = await childEvents(first.driver);
  assert.deepEqual(published, [`sale_items:${LINE_A}`]);

  // El pull devuelve la fila con ESA PK; el equipo la reimporta y vuelve a sincronizar.
  // Antes esto producía `<venta>:item:<uuid>` -> md5 -> una tercera generación.
  const second = setup();
  await second.driver.ready();
  await second.writer.sync(stateWith(LINE_A));
  await second.writer.sync(stateWith(LINE_A));
  assert.deepEqual(await childEvents(second.driver), published, "una línea ya materializada no puede crear otra fila");
});

/**
 * El recálculo de comisiones del cierre offline lee `sale_items` directamente de
 * la nube. En modo `fixed_product` paga por fila, así que mientras el tenant no
 * tenga aplicada la migración de saneo cada copia espejo multiplica el salario.
 * `collapseSaleItemEchoes` es la defensa en la lectura: quita solo la copia que
 * el propio `sales.total` desautoriza.
 */
const line = (id: string, saleId: string, over: Record<string, unknown> = {}) => ({
  id, sale_id: saleId, product_id: "p-1", quantity: 2, unit_price: 120, line_total: 240, ...over,
});

test("collapseSaleItemEchoes: la copia que desautoriza el total no paga comisión", () => {
  const rows = [line("a", SALE), line("b", SALE)];
  const kept = collapseSaleItemEchoes(rows, () => 240);
  assert.deepEqual(kept.map(r => r.id), ["a"], "queda una sola línea y su suma vale el total del ticket");
});

test("collapseSaleItemEchoes: dos líneas idénticas legítimas se conservan", () => {
  const rows = [line("a", SALE), line("b", SALE)];
  assert.equal(collapseSaleItemEchoes(rows, () => 480).length, 2, "el total las respalda a ambas");
});

test("collapseSaleItemEchoes: si el total no cuadra de ninguna forma no se esconde dinero", () => {
  const rows = [line("a", SALE), line("b", SALE)];
  assert.equal(collapseSaleItemEchoes(rows, () => 700).length, 2);
  assert.equal(collapseSaleItemEchoes(rows, () => undefined).length, 2, "sin total de referencia la lista viaja intacta");
});

test("collapseSaleItemEchoes: cada ticket colapsa con su propio total", () => {
  const other = "eeeeeeee-5555-4555-8555-555555555555";
  const rows = [line("a", SALE), line("b", SALE), line("c", other, { line_total: 100, quantity: 1, unit_price: 100 }), line("d", other, { line_total: 100, quantity: 1, unit_price: 100 })];
  const kept = collapseSaleItemEchoes(rows, saleId => (saleId === SALE ? 240 : 100));
  assert.deepEqual(kept.map(r => r.id), ["a", "c"]);
});
