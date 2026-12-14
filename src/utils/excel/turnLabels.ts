import type { CashRegisterSession } from '../../types';
import {
  buildSessionTurnLabelMap,
  getSessionTurnLabel,
  getTurnOrdinal,
  type TurnLabelMap,
} from '../../modules/reports/utils/sessionTurnLabels';

/**
 * Numeración de turnos para exportaciones. Se construye sobre la lista conciliada
 * completa (`allSessions`), nunca sobre el subconjunto exportado: si cada hoja
 * numerara lo suyo, el mismo turno saldría con números distintos en Excel y en
 * pantalla.
 */
export function buildExcelTurnLabels(
  cashSessions: readonly CashRegisterSession[],
  allSessions?: readonly CashRegisterSession[],
): TurnLabelMap {
  const canonical = allSessions && allSessions.length > 0 ? allSessions : cashSessions;
  return buildSessionTurnLabelMap([...canonical]);
}

/** Celda «Turno»: el ordinal (ordenable en Excel) o la etiqueta si no está numerado. */
export function excelTurnCell(session: CashRegisterSession, labels: TurnLabelMap): number | string {
  return getTurnOrdinal(session, labels) ?? getSessionTurnLabel(session, labels);
}
