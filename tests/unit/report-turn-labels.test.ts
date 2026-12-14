import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSessionTurnMap } from '../../src/modules/reports/useReportsSessions';
import {
  buildSessionTurnLabelMap,
  getSessionTurnLabel,
  getTurnOrdinal,
  isReportableTurn,
  isVoidedTurn,
} from '../../src/modules/reports/utils/sessionTurnLabels';
import { buildExcelTurnLabels } from '../../src/utils/excel/turnLabels';

// Reclamo del dueño (2026-12-13, MARE): la caja tenía 9 turnos (7 cerrados y 2
// abiertos) y Reportes listaba «Turno-450» y compañía. `turn_number` lo asigna
// Supabase desde `settings.id = 'global'` — un contador compartido por TODAS las
// empresas de la plataforma (migración 20260928213000) — y solo se recompacta
// cuando alguien toca `deleted_at`. No puede ser la etiqueta del negocio.
const MARE_LIKE = [
  { id: 't-441', turnNumber: 441, openedAt: '2026-12-01T09:00:00Z', status: 'closed' },
  { id: 't-442', turnNumber: 442, openedAt: '2026-12-02T09:00:00Z', status: 'closed' },
  { id: 't-443', turnNumber: 443, openedAt: '2026-12-03T09:00:00Z', status: 'cancelled' },
  { id: 't-447', turnNumber: 447, openedAt: '2026-12-04T09:00:00Z', status: 'closed' },
  { id: 't-450', turnNumber: 450, openedAt: '2026-12-05T09:00:00Z', status: 'open' },
] as any;

test('los turnos se numeran 1..N por orden de apertura, ignorando el contador de la nube', () => {
  const map = buildSessionTurnLabelMap(MARE_LIKE);
  assert.equal(map.get('t-441'), 'Turno-1');
  assert.equal(map.get('t-442'), 'Turno-2');
  // El anulado no consume número: el siguiente sigue la serie visible.
  assert.equal(map.has('t-443'), false);
  assert.equal(map.get('t-447'), 'Turno-3');
  assert.equal(map.get('t-450'), 'Turno-4');
  assert.equal(getTurnOrdinal(MARE_LIKE[4], map), 4);
});

test('ninguna etiqueta visible arrastra el número global del servidor', () => {
  const labels = [...buildSessionTurnLabelMap(MARE_LIKE).values()];
  assert.deepEqual(labels, ['Turno-1', 'Turno-2', 'Turno-3', 'Turno-4']);
  labels.forEach(label => assert.match(label, /^Turno-\d+$/));
  assert.equal(labels.some(label => /44[0-9]|45[0-9]/.test(label)), false);
});

test('turno anulado, borrado o reconstruido queda fuera de la numeración', () => {
  const voided = { id: 'v', openedAt: '2026-12-01T09:00:00Z', status: 'cancelled' };
  const serverVoided = { id: 'v2', openedAt: '2026-12-01T10:00:00Z', status: 'voided' };
  const tombstone = { id: 'v3', turnNumber: 12, openedAt: '2026-12-01T11:00:00Z', status: 'closed', cloudVoided: true };
  const deleted = { id: 'd', openedAt: '2026-12-01T12:00:00Z', status: 'closed', deletedAt: '2026-12-02T00:00:00Z' };
  const recovered = { id: 'r', openedAt: '2026-12-01T13:00:00Z', status: 'closed', recovered: true };

  [voided, serverVoided, tombstone].forEach(session => {
    assert.equal(isVoidedTurn(session as any), true, `${session.id} llega anulado del servidor`);
    assert.equal(isReportableTurn(session as any), false);
  });
  assert.equal(isReportableTurn(deleted as any), false);
  assert.equal(isReportableTurn(recovered as any), false);
  assert.equal(isReportableTurn({ id: 'ok', openedAt: '2026-12-01T09:00:00Z', status: 'open' } as any), true);

  const map = buildSessionTurnLabelMap([voided, serverVoided, tombstone, deleted, recovered] as any);
  assert.equal(map.size, 0);
  assert.equal(getSessionTurnLabel(voided as any, map), 'Turno anulado');
  assert.equal(getSessionTurnLabel(tombstone as any, map), 'Turno anulado');
  // Sin número y sin UUID: una fila de apoyo no es un turno que el dueño abrió.
  assert.equal(getSessionTurnLabel(deleted as any, map), 'Turno');
  assert.equal(getSessionTurnLabel(recovered as any, map), 'Turno');
});

test('la numeración es determinista sin importar el orden en que llegó el snapshot', () => {
  const forward = buildSessionTurnLabelMap(MARE_LIKE);
  const reversed = buildSessionTurnLabelMap([...MARE_LIKE].reverse());
  assert.deepEqual([...forward.entries()], [...reversed.entries()]);
});

test('Excel numera desde la lista conciliada, no desde el subconjunto exportado', () => {
  const exported = [MARE_LIKE[3]];
  // La hoja del 04-12 exportada sola diría «Turno-1»; con `allSessions` conserva
  // el número que el dueño ve en pantalla.
  assert.equal(getSessionTurnLabel(MARE_LIKE[3], buildExcelTurnLabels(exported, MARE_LIKE)), 'Turno-3');
  assert.equal(getSessionTurnLabel(MARE_LIKE[3], buildExcelTurnLabels(exported)), 'Turno-1');
});

test('getSessionTurnLabel siempre devuelve una etiqueta legible', () => {
  assert.equal(getSessionTurnLabel({ id: 'uuid', status: 'open' } as any), 'Turno');
  assert.equal(getSessionTurnLabel({ id: 'uuid' } as any, new Map([['uuid', 'Turno-9']])), 'Turno-9');
  assert.equal(getSessionTurnLabel({ id: 'uuid', turnNumber: 450, status: 'closed' } as any), 'Turno');
  assert.notEqual(getSessionTurnLabel({ id: 'uuid' } as any), 'uuid');
});

test('getTurnOrdinal expone el entero para Excel y para el badge del POS', () => {
  const map = buildSessionTurnLabelMap(MARE_LIKE);
  assert.equal(getTurnOrdinal(MARE_LIKE[0], map), 1);
  assert.equal(getTurnOrdinal(MARE_LIKE[2], map), null);
  assert.equal(getTurnOrdinal(MARE_LIKE[0], new Map([['t-441', 7]])), 7);
  assert.equal(getTurnOrdinal(MARE_LIKE[0], new Map()), null);
});

test('buildSessionTurnMap aplica la misma regla que la etiqueta suelta', () => {
  assert.deepEqual(
    [...buildSessionTurnMap(MARE_LIKE).values()],
    ['Turno-1', 'Turno-2', 'Turno-3', 'Turno-4'],
  );
  assert.deepEqual(
    [...buildSessionTurnMap([{ id: 'solo', openedAt: '2026-11-18T10:00:00Z' } as any]).values()],
    ['Turno-1'],
  );
});
