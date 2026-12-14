import { useMemo } from 'react';
import type { CashRegisterSession, Transaction, User } from '../../types';
import { getLocalDateYMD, normalizeBusinessDateYMD } from '../../utils/dateUtils';
import { findSessionEmployeeUser } from '../../services/employeeCompensation';
import {
  buildSessionTurnLabelMap,
  compareSessionsChronologically,
  isReportableTurn,
} from './utils/sessionTurnLabels';

export { getSessionTurnLabel } from './utils/sessionTurnLabels';
export { isReportableTurn, isVoidedTurn } from './utils/sessionTurnLabels';

/**
 * Supabase stores a voided turn as `voided` while the POS type and UI speak
 * `cancelled`. Normalizing here keeps the status filter, badges and totals
 * consistent whichever spelling the server returns.
 */
export function normalizeSessionStatus(status: string | null | undefined): CashRegisterSession['status'] {
  const value = String(status || '').toLowerCase();
  if (value === 'open' || value === 'closed') return value;
  if (value === 'cancelled' || value === 'canceled' || value === 'voided') return 'cancelled';
  return 'open';
}

export function buildSessionTurnMap(
  sessions: CashRegisterSession[],
): Map<string, string> {
  // Numeración densa por orden de apertura. El número del servidor no se usa ni
  // para etiquetar ni para derivar uno offline: es global entre empresas.
  return buildSessionTurnLabelMap(sessions);
}

export function useReportsSessions(params: {
  cashSessions: CashRegisterSession[];
  transactions: Transaction[];
  userById: Map<string, User>;
  userByName: Map<string, User>;
  statusFilter: 'all' | 'open' | 'closed' | 'cancelled';
  selectedBranchFilter: string;
  selectedWorkerFilter: string;
  selectedFilterDate: string;
  sessionFilter: 'all' | 'today' | 'yesterday' | 'custom';
}) {
  const {
    cashSessions,
    transactions,
    userById,
    statusFilter,
    selectedBranchFilter,
    selectedWorkerFilter,
    selectedFilterDate,
    sessionFilter,
  } = params;

  const reconciledSessions = useMemo(() => {
    // Un turno anulado o borrado sigue siendo el dueño de sus tickets. Sacarlo
    // de la lista obligaba a Reportes a inventar un turno de apoyo con la fecha
    // del primer ticket que pasaba: el mismo turno X mostraba productos
    // distintos en cada refresco (medido en MARE: 71 turnos anulados con 149
    // tickets = 9.038.890 CUP reensamblados como fantasma en cada arranque).
    // Esta lista se conserva COMPLETA para la atribución; lo que se oculta es la
    // fila en pantalla, no el dueño del dinero.
    const anchored = new Set<string>();
    for (const transaction of transactions) {
      if (!transaction.deletedAt && transaction.sessionId) anchored.add(transaction.sessionId);
    }

    const byId = new Map<string, CashRegisterSession>();
    for (const session of cashSessions) {
      if (session.deletedAt && !anchored.has(session.id)) continue;
      byId.set(session.id, { ...session, status: normalizeSessionStatus(session.status) });
    }

    // Solo si el turno no existe en ninguna parte se crea una fila de apoyo, y
    // con valores deterministas (primero/último ticket por fecha, nunca el
    // orden en que llegaron) para que la pantalla no cambie entre refrescos.
    const orphans = new Map<string, Transaction[]>();
    for (const transaction of transactions) {
      if (transaction.deletedAt || !transaction.sessionId || byId.has(transaction.sessionId)) continue;
      const group = orphans.get(transaction.sessionId);
      if (group) group.push(transaction);
      else orphans.set(transaction.sessionId, [transaction]);
    }
    // Recover a display-only session when a sale still references a missing
    // cash session. Never invent a persistent turn number for this case.
    for (const [sessionId, group] of orphans) {
      const ordered = [...group].sort(
        (a, b) => String(a.date).localeCompare(String(b.date)) || a.id.localeCompare(b.id)
      );
      const first = ordered[0];
      const last = ordered[ordered.length - 1];
      byId.set(sessionId, {
        id: sessionId,
        userId: first.userId || 'recovered',
        workerName: first.cashierName || 'Vendedor',
        branchId: first.branchId || 'b1',
        openedAt: first.date,
        openingBalance: 0,
        openingAmount: 0,
        status: 'closed',
        closedAt: last.date,
        closingDate: last.date,
        recovered: true,
      });
    }

    return Array.from(byId.values());
  }, [cashSessions, transactions]);

  const reportableSessions = useMemo(
    () => reconciledSessions.filter(isReportableTurn),
    [reconciledSessions],
  );

  /** Turnos anulados, eliminados o reconstruidos: sostienen dinero pero no se numeran ni se listan. */
  const excludedSessions = useMemo(
    () => reconciledSessions.filter(session => !isReportableTurn(session)),
    [reconciledSessions],
  );

  const sessionTurnMap = useMemo(
    () => buildSessionTurnMap(reconciledSessions),
    [reconciledSessions],
  );

  // El mismo orden que genera la etiqueta: el turno 1 es el primero abierto.
  const sortSessionsByTurn = compareSessionsChronologically;

  const closedSessions = useMemo(
    () =>
      reportableSessions
        .filter(session => session.status === 'closed')
        .sort(sortSessionsByTurn),
    [reportableSessions, sortSessionsByTurn]
  );

  const filteredSessions = useMemo(() => {
    const todayYMD = getLocalDateYMD(new Date().toISOString());
    const yesterdayDate = new Date();
    yesterdayDate.setDate(yesterdayDate.getDate() - 1);
    const yesterdayYMD = getLocalDateYMD(yesterdayDate.toISOString());

    // «Anulados» es el único filtro que los muestra; por defecto la sección de
    // turnos no puede contener un turno anulado ni eliminado.
    const source = statusFilter === 'cancelled' ? excludedSessions : reportableSessions;

    return [...source]
      .filter(session => {
        if (statusFilter === 'open' || statusFilter === 'closed') {
          if (session.status !== statusFilter) return false;
        }
        if (selectedBranchFilter !== 'all' && session.branchId !== selectedBranchFilter) return false;

        if (selectedWorkerFilter !== 'all') {
          const employee = findSessionEmployeeUser(session, Array.from(userById.values()));
          if (
            employee?.id !== selectedWorkerFilter &&
            employee?.employeeId !== selectedWorkerFilter &&
            session.userId !== selectedWorkerFilter &&
            session.employeeId !== selectedWorkerFilter &&
            session.workerName !== selectedWorkerFilter
          ) {
            return false;
          }
        }

        // El día de negocio elegido al cerrar manda sobre la hora de cierre.
        const sessionDate = normalizeBusinessDateYMD(session.businessDate) || getLocalDateYMD(
          session.closingDate || session.closedAt || session.openedAt
        );

        if (selectedFilterDate) return sessionDate === selectedFilterDate;
        if (sessionFilter === 'today') return sessionDate === todayYMD;
        if (sessionFilter === 'yesterday') return sessionDate === yesterdayYMD;
        return true;
      })
      .sort(sortSessionsByTurn);
  }, [
    reportableSessions,
    excludedSessions,
    statusFilter,
    selectedBranchFilter,
    selectedWorkerFilter,
    selectedFilterDate,
    sessionFilter,
    userById,
    sortSessionsByTurn,
  ]);

  const filteredClosedSessions = useMemo(
    () => filteredSessions.filter(session => session.status === 'closed'),
    [filteredSessions]
  );

  return {
    reconciledSessions,
    reportableSessions,
    excludedSessions,
    sessionTurnMap,
    sortSessionsByTurn,
    closedSessions,
    filteredSessions,
    filteredClosedSessions,
  };
}
