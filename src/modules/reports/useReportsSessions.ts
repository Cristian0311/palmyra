import { useMemo } from 'react';
import type { CashRegisterSession, Transaction, User } from '../../types';
import { getLocalDateYMD, normalizeBusinessDateYMD } from '../../utils/dateUtils';
import { findSessionEmployeeUser } from '../../services/employeeCompensation';
import {
  buildSessionTurnLabelMap,
  compareSessionsChronologically,
  isReportableTurn,
} from './utils/sessionTurnLabels';
import { useStore } from '../../store/useStore';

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

/** Orden estable para listados: preferir displayTurnNumber, fallback a cronológico. */
function sortSessionsByTurnFn(a: CashRegisterSession, b: CashRegisterSession): number {
  const da = a.displayTurnNumber;
  const db = b.displayTurnNumber;
  if (da != null && db != null) return da - db;
  return compareSessionsChronologically(a, b);
}

export function buildSessionTurnMap(
  sessions: CashRegisterSession[],
): Map<string, string> {
  // Etiqueta estable basada en `displayTurnNumber` (asignado al abrir).
  // Fallback denso para sesiones antiguas sin displayTurnNumber.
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

    // DEDUPLICACIÓN MULTI-DISPOSITIVO: Si múltiples sesiones tienen el mismo
    // turnNumber + fecha + workerName, conservar solo la más reciente (la que
    // tiene closedAt más reciente o la que tiene deviceId del dispositivo actual).
    // Esto evita que un turno abierto en 3 dispositivos aparezca como 3 turnos
    // separados en los reportes.
    const dedupMap = new Map<string, CashRegisterSession>();
    for (const session of byId.values()) {
      const sessionDate = normalizeBusinessDateYMD(session.businessDate) ||
        getLocalDateYMD(session.closingDate || session.closedAt || session.openedAt);
      const dedupeKey = `${session.turnNumber || ''}|${sessionDate}|${session.workerName || ''}|${session.branchId || ''}`;

      // Solo deduplicar sesiones abiertas (las cerradas ya tienen su propio ID único)
      if (session.status === 'open' && session.turnNumber) {
        const existing = dedupMap.get(dedupeKey);
        if (existing) {
          // Conservar la sesión más reciente (openedAt más reciente)
          const existingTime = new Date(existing.openedAt).getTime();
          const currentTime = new Date(session.openedAt).getTime();
          if (currentTime > existingTime) {
            dedupMap.set(dedupeKey, session);
          }
        } else {
          dedupMap.set(dedupeKey, session);
        }
      }
    }

    // Reemplazar sesiones duplicadas por sus versiones deduplicadas
    if (dedupMap.size > 0) {
      const dedupedIds = new Set(Array.from(dedupMap.values()).map(s => s.id));
      for (const session of Array.from(byId.values())) {
        if (session.status === 'open' && session.turnNumber) {
          const sessionDate = normalizeBusinessDateYMD(session.businessDate) ||
            getLocalDateYMD(session.closingDate || session.closedAt || session.openedAt);
          const dedupeKey = `${session.turnNumber}|${sessionDate}|${session.workerName || ''}|${session.branchId || ''}`;
          const kept = dedupMap.get(dedupeKey);
          if (kept && kept.id !== session.id) {
            // Esta sesión es un duplicado; eliminarla
            byId.delete(session.id);
          }
        }
      }
    }

    // ── Migración de displayTurnNumber para sesiones antiguas ──────────────
    // Las sesiones creadas antes de la introducción de `displayTurnNumber` no
    // tienen este campo. Se les asigna un número denso en orden cronológico
    // para que `buildSessionTurnLabelMap` pueda usar valores estables.
    // Una vez asignado, el número NO cambia aunque se borren otras sesiones.
    const allSessions = Array.from(byId.values());
    const withDisplayTurn = allSessions.filter(s =>
      s.displayTurnNumber != null && Number.isFinite(s.displayTurnNumber)
    );
    const withoutDisplayTurn = allSessions.filter(s =>
      s.displayTurnNumber == null && !s.recovered && isReportableTurn(s)
    );

    if (withoutDisplayTurn.length > 0) {
      // Determinar el máximo displayTurnNumber ya usado para no crear conflictos.
      const maxExisting = withDisplayTurn.reduce(
        (max, s) => Math.max(max, Math.trunc(s.displayTurnNumber!)),
        0
      );

      // Ordenar cronológicamente las sesiones sin displayTurnNumber y asignar
      // números densos a continuación de los ya existentes.
      const sorted = withoutDisplayTurn.sort(compareSessionsChronologically);
      let nextNum = maxExisting > 0 ? maxExisting + 1 : 1;

      // Si no hay sesiones con displayTurnNumber, usar numeración densa desde 1.
      if (maxExisting === 0) {
        nextNum = 1;
      }

      for (const session of sorted) {
        const updated = { ...session, displayTurnNumber: nextNum };
        byId.set(session.id, updated);
        nextNum++;
      }

      // Persistir la migración en el store para que no se repita en cada render.
      const migratedSessions = sorted.map((s, i) => ({
        id: s.id,
        displayTurnNumber: maxExisting > 0 ? maxExisting + 1 + i : i + 1,
      }));
      // Usar queueMicrotask para no bloquear el render.
      queueMicrotask(() => {
        try {
          const state = useStore.getState();
          if (!state?.cashSessions) return;
          const updates = new Map(migratedSessions.map(m => [m.id, m.displayTurnNumber]));
          let changed = false;
          const updatedSessions = state.cashSessions.map((s: CashRegisterSession) => {
            const newNum = updates.get(s.id);
            if (newNum != null && s.displayTurnNumber == null) {
              changed = true;
              return { ...s, displayTurnNumber: newNum };
            }
            return s;
          });
          if (changed) {
            const maxMigrated = Math.max(...migratedSessions.map(m => m.displayTurnNumber));
            useStore.setState({
              cashSessions: updatedSessions,
              lastDisplayTurnNumber: Math.max(Number(state.lastDisplayTurnNumber) || 0, maxMigrated),
            });
          }
        } catch {
          // Si no se puede persistir, la migración se repite en el próximo render (inofensivo).
        }
      });
    }

    return Array.from(byId.values());
  }, [cashSessions, transactions]);

  const reportableSessions = useMemo(
    () => {
      // Filtrar sesiones fantasma: turnos abiertos sin ventas, sin workerName,
      // y que estuvieron abiertos menos de 1 minuto (probablemente creados
      // automáticamente por error o por sync multi-dispositivo).
      return reconciledSessions.filter(session => {
        if (!isReportableTurn(session)) return false;

        // Detectar sesiones fantasma: abiertas, sin ventas asociadas, sin
        // workerName, y con ventana de apertura muy corta (< 60s).
        if (session.status === 'open' && !session.workerName) {
          const sessionTransactions = transactions.filter(tx =>
            !tx.deletedAt && tx.sessionId === session.id
          );
          if (sessionTransactions.length === 0) {
            const openedMs = new Date(session.openedAt).getTime();
            const now = Date.now();
            const openDurationMs = now - openedMs;
            // Si lleva abierta menos de 60s y no tiene ventas ni worker, es fantasma.
            if (Number.isFinite(openedMs) && openDurationMs < 60_000) {
              return false;
            }
          }
        }

        return true;
      });
    },
    [reconciledSessions, transactions],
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

  // El mismo orden que genera la etiqueta: preferir displayTurnNumber estable,
  // fallback a orden cronológico para sesiones antiguas sin número asignado.
  const sortSessionsByTurn = sortSessionsByTurnFn;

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
