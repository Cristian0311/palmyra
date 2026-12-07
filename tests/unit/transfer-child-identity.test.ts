import assert from "node:assert/strict";
import test from "node:test";
import type { LocalRow } from "../../src/services/localDb/contract";
import { canonicalTransferId, importLegacyState } from "../../src/services/localDb/importLegacy";
import { createMemoryDriver } from "../../src/services/localDb/memoryDriver";
import { hydrateFromLocalDb } from "../../src/services/localDb/bootHydration";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const DEVICE = "device-a";
const AT = "2026-12-06T12:00:00.000Z";
const OP = "606c97bb-83ec-4649-8ab3-e78b5d1912cc";

const META = { companyId: COMPANY, originDevice: DEVICE, now: AT };

test("la línea de traslado apunta a la OPERACIÓN, que es el id con que la nube creó el documento", () => {
  // Medido en producción: el documento se crea con `palmyra_transfer_inventory`
  // (id = uuid de la operación) mientras la fila local conserva el id legado.
  // Con la línea apuntando al id legado el materializador la descartaba para
  // siempre (`parent_not_materialized:transfers`, 75 filas en un lote).
  const { batches } = importLegacyState(
    {
      state: {
        transfers: [
          {
            id: "9838a6ed-2b66-5500-a6ea-58b33fc4a61d",
            operationId: OP,
            productId: "p-1",
            productName: "Paraguas",
            fromBranchId: "wh-1",
            toBranchId: "wh-2",
            variants: [{ variantLabel: "M", quantity: 2 }]
          }
        ]
      }
    },
    META
  );

  assert.equal(batches.transfers!.length, 1);
  assert.equal(batches.transfers![0].id, "9838a6ed-2b66-5500-a6ea-58b33fc4a61d");
  assert.equal(batches.transfer_items!.length, 1);
  const item = batches.transfer_items![0];
  assert.equal(item.transfer_id, OP);
  // La clave de la línea no cambia: el materializador actualiza en vez de duplicar.
  assert.equal(item.id, "9838a6ed-2b66-5500-a6ea-58b33fc4a61d:item:0");
});

test("sin operación la línea conserva el id de la fila (no se inventa identidad)", () => {
  const { batches } = importLegacyState(
    {
      state: {
        transfers: [
          { id: "tr-1", productId: "p-1", quantity: 1, fromBranchId: "wh-1", toBranchId: "wh-2" }
        ]
      }
    },
    META
  );
  assert.equal(batches.transfer_items![0].transfer_id, "tr-1");
});

test("canonicalTransferId quita el prefijo legado y normaliza a minúsculas", () => {
  assert.equal(canonicalTransferId({ operation_id: `invrec:${OP.toUpperCase()}` }), OP);
  assert.equal(canonicalTransferId({ operationId: OP, id: "legacy-doc" }), OP);
  assert.equal(canonicalTransferId({ id: "Legacy-Doc" }), "legacy-doc");
  assert.equal(canonicalTransferId(null), "");
});

test("las filas selladas con otra empresa no contaminan al inquilino activo", () => {
  // Medido: 2 almacenes y 3 turnos empujados bajo la empresa activa con un id
  // que la nube ya tenía de OTRA empresa → `company_id_immutable` y cascada
  // `cash_register_required`, sin posibilidad de reintento.
  const { batches, report } = importLegacyState(
    {
      state: {
        branches: [
          { id: "wh-1", name: "Propio", companyId: COMPANY },
          { id: "wh-foreign", name: "Ajeno", companyId: "22222222-2222-4222-8222-222222222222" }
        ]
      }
    },
    META
  );
  assert.deepEqual(batches.warehouses!.map((row) => row.id), ["wh-1"]);
  assert.ok(report.warnings.some((line) => line.includes("otra empresa")));
});

test("hidratación: un detalle sellado por la operación se une a su padre legado", async () => {
  const driver = createMemoryDriver({ now: () => AT });
  await driver.ready();
  const base = {
    company_id: COMPANY,
    version: 1,
    updated_at: AT,
    origin_device: DEVICE,
    deleted_at: null
  };
  const parent: LocalRow = {
    ...base,
    id: "9838a6ed-2b66-5500-a6ea-58b33fc4a61d",
    operation_id: OP,
    product_id: "p-1",
    product_name: "Paraguas",
    quantity: 2,
    from_branch_id: "wh-1",
    to_branch_id: "wh-2",
    date: AT,
    status: "completed"
  };
  const child: LocalRow = {
    ...base,
    id: "9838a6ed-2b66-5500-a6ea-58b33fc4a61d:item:0",
    transfer_id: OP,
    product_id: "p-1",
    quantity: 2,
    variant_label: "M"
  };
  await driver.transaction(async (tx) => {
    await tx.put("transfers", [parent]);
    await tx.put("transfer_items", [child]);
  });

  const snapshot = await hydrateFromLocalDb(COMPANY, { driver });
  assert.equal(snapshot?.transfers.length, 1);
  const [transfer] = snapshot!.transfers;
  assert.equal(transfer.productName, "Paraguas");
  assert.deepEqual(transfer.variants?.map((v) => [v.variantLabel, v.quantity]), [["M", 2]]);
});
