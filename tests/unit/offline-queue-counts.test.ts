import test from "node:test";
import assert from "node:assert/strict";
import {
  dedupeOfflineQueueItems,
  describeOfflineQueueType,
  isReplayableOfflineQueueType,
  listPendingOfflineOperations,
  normalizeOfflineQueueItem,
  summarizeOfflineQueue
} from "../../src/services/offline/syncContract";
import type { OfflineActionType, OfflineQueueItem } from "../../src/services/offlineQueueTypes";

function queued(overrides: Partial<OfflineQueueItem> = {}): OfflineQueueItem {
  return {
    id: overrides.id || "q-1",
    actionId: overrides.actionId || "action-1",
    type: (overrides.type || "transaction") as OfflineActionType,
    data: overrides.data || { id: overrides.actionId || "action-1" },
    timestamp: overrides.timestamp || "2026-11-17T10:00:00.000Z",
    retryCount: 0,
    status: "pending",
    ...overrides
  };
}

test("dedupe collapses rows that share the idempotent type+actionId key", () => {
  const duplicate = dedupeOfflineQueueItems([
    queued({ id: "row-a", actionId: "sale-1", timestamp: "2026-11-17T10:00:00.000Z" }),
    queued({ id: "row-b", actionId: "sale-1", timestamp: "2026-11-17T10:05:00.000Z" }),
  ]);

  assert.equal(duplicate.length, 1);
  assert.equal(duplicate[0].id, "row-b");
});

test("dedupe keeps distinct actionIds and prefers the conflict copy", () => {
  const result = dedupeOfflineQueueItems([
    queued({ id: "pending-1", actionId: "sale-1", status: "pending" }),
    queued({ id: "conflict-1", actionId: "sale-1", status: "conflict", lastError: "rechazada" }),
    queued({ id: "pending-2", actionId: "sale-2", status: "pending" }),
  ]);

  assert.equal(result.length, 2);
  assert.equal(result.find(item => item.actionId === "sale-1")?.status, "conflict");
  assert.ok(result.some(item => item.actionId === "sale-2"));
});

test("health summary counts operations, not duplicated IndexedDB rows", () => {
  const health = summarizeOfflineQueue([
    queued({ id: "row-a", actionId: "sale-1", status: "pending" }),
    queued({ id: "row-b", actionId: "sale-1", status: "pending" }),
  ]);

  assert.equal(health.total, 1);
  assert.equal(health.pending, 1);
  assert.equal(health.conflicts, 0);
});

test("queue types get a human-readable Spanish label", () => {
  assert.equal(describeOfflineQueueType("cash_movement"), "Movimiento de caja");
  assert.equal(describeOfflineQueueType("inventory_adjustment"), "Ajuste de inventario");
  assert.equal(describeOfflineQueueType("unknown_type"), "Unknown type");
  assert.equal(describeOfflineQueueType(""), "Operación");
});

test("pending operation list excludes conflicts, orders oldest first and caps the limit", () => {
  const pending = listPendingOfflineOperations([
    queued({ id: "c-1", actionId: "conflict", type: "customer", status: "conflict" }),
    queued({ id: "p-new", actionId: "sale-2", type: "transaction", timestamp: "2026-11-17T12:00:00.000Z" }),
    queued({ id: "p-old", actionId: "move-1", type: "cash_movement", status: "failed", lastError: "network", timestamp: "2026-11-17T08:00:00.000Z" }),
    queued({ id: "p-mid", actionId: "adj-1", type: "inventory_adjustment", timestamp: "2026-11-17T10:00:00.000Z" }),
  ], 2);

  assert.deepEqual(pending.map(op => op.id), ["p-old", "p-mid"]);
  assert.equal(pending[0].label, "Movimiento de caja");
  assert.equal(pending[0].status, "failed");
  assert.equal(pending[0].lastError, "network");
  assert.equal(pending[0].queuedAt, "2026-11-17T08:00:00.000Z");
});

test("replayability follows exactly the types the engine can process", () => {
  assert.equal(isReplayableOfflineQueueType("transaction"), true);
  assert.equal(isReplayableOfflineQueueType("device_access_revoke"), true);
  // El tipo del catálogo público se retiró de la unión: ningún handler lo procesa.
  assert.equal(isReplayableOfflineQueueType("catalog_config"), false);
  assert.equal(isReplayableOfflineQueueType(""), false);
  assert.equal(isReplayableOfflineQueueType("constructor"), false);
});

test("an orphan type stops counting as pending after hydration and counts as a conflict", () => {
  const hydrated = normalizeOfflineQueueItem(
    queued({ id: "orphan-1", type: "catalog_config" as OfflineActionType, status: "pending" })
  );

  assert.equal(hydrated.status, "conflict");
  assert.equal(hydrated.failureKind, "permanent");
  assert.match(String(hydrated.failureReason), /ya no existe en la versi[oó]n actual de PALMYRA/);
  assert.equal(hydrated.lastError, hydrated.failureReason);
  assert.ok(Number.isFinite(Date.parse(String(hydrated.failureAt))));
  assert.equal(hydrated.nextRetryAt, undefined);
  // Un fallo previo conserva su antigüedad real.
  const older = normalizeOfflineQueueItem(
    queued({ id: "orphan-2", type: "catalog_config" as OfflineActionType, status: "failed", failureAt: "2026-11-10T08:00:00.000Z" })
  );
  assert.equal(older.failureAt, "2026-11-10T08:00:00.000Z");
  // El respaldo legible de describeOfflineQueueType sigue intacto.
  assert.equal(describeOfflineQueueType("catalog_config"), "Catalog config");

  const counts = summarizeOfflineQueue([
    hydrated,
    queued({ id: "row-p", actionId: "sale-9", type: "transaction", status: "pending" }),
  ]);
  assert.equal(counts.pending, 1);
  assert.equal(counts.conflicts, 1);
});

test("the deduped counts equal the number of rows the pending-operations panel lists", () => {
  const rows = [
    queued({ id: "a1", actionId: "sale-1", type: "transaction", status: "pending" }),
    queued({ id: "a2", actionId: "sale-1", type: "transaction", status: "failed", retryCount: 2 }),
    queued({ id: "b1", actionId: "cfg-9", type: "catalog_config" as OfflineActionType, status: "pending" }),
    queued({ id: "c1", actionId: "cust-1", type: "customer", status: "conflict" }),
    queued({ id: "d1", actionId: "move-1", type: "cash_movement", status: "pending" }),
  ].map(item => normalizeOfflineQueueItem(item));

  // El panel lista dedupeOfflineQueueItems(...) y anuncia getOfflineQueueCounts(),
  // que comparte la semántica de summarizeOfflineQueue: mismos números, siempre.
  const listed = dedupeOfflineQueueItems(rows);
  const counts = summarizeOfflineQueue(rows);

  assert.equal(listed.length, counts.total);
  assert.equal(listed.length, counts.pending + counts.conflicts);
  assert.equal(counts.pending, listed.filter(item => item.status !== "conflict").length);
  assert.equal(counts.conflicts, listed.filter(item => item.status === "conflict").length);
});
