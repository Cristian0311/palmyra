/**
 * Diagnóstico de integridad de datos en el cliente.
 * 
 * Se ejecuta al cargar Reportes y verifica:
 * 1. Ventas con total=0 que tienen items (deberían tener total>0)
 * 2. Ventas sin sessionId que deberían tener uno
 * 3. Turnos con salario pero sin ventas
 * 4. Inconsistencias de caché
 * 5. Ventas sin sucursal real (branchId vacío o "default")
 * 6. Ventas sin fecha (date vacío)
 * 7. Turnos sin fecha de apertura (openedAt vacío)
 * 8. displayTurnNumber duplicados o inválidos
 * 9. Turnos abiertos huérfanos (abiertos hace >24h sin actividad)
 * 10. Turnos con fecha de apertura posterior al cierre
 * 11. Turnos atribuidos a usuarios inexistentes
 * 
 * Los resultados se loggean en consola y se envían a un endpoint de telemetría
 * (si está configurado) para ayudar a diagnosticar problemas en producción.
 */

import type { Transaction, CashRegisterSession, User } from '../../types';

export interface IntegrityIssue {
  type: 'zero_total_with_items' | 'missing_session_id' | 'session_with_salary_no_sales' | 'cache_mismatch' | 'missing_branch_id' | 'missing_date' | 'missing_opened_at' | 'duplicate_display_turn' | 'invalid_display_turn' | 'orphaned_open_session' | 'open_after_close' | 'session_nonexistent_user';
  severity: 'warning' | 'error' | 'critical';
  message: string;
  details: any;
}

export function diagnoseDataIntegrity(
  transactions: Transaction[],
  cashSessions: CashRegisterSession[],
  salarySettlements: any[],
  users?: User[],
): IntegrityIssue[] {
  const issues: IntegrityIssue[] = [];

  // 1. Ventas con total=0 pero que tienen items (deberían tener total>0)
  const zeroTotalWithItems = transactions.filter(tx => 
    tx.status === 'completed' && 
    !tx.deletedAt && 
    Number(tx.total) === 0 && 
    Array.isArray(tx.items) && 
    tx.items.length > 0
  );

  if (zeroTotalWithItems.length > 0) {
    issues.push({
      type: 'zero_total_with_items',
      severity: 'critical',
      message: `${zeroTotalWithItems.length} venta(s) completadas tienen total=0 pero tienen ${zeroTotalWithItems.reduce((sum, tx) => sum + tx.items.length, 0)} items en total`,
      details: zeroTotalWithItems.map(tx => ({
        id: tx.id,
        sessionId: tx.sessionId,
        itemsCount: tx.items.length,
        date: tx.date
      }))
    });
  }

  // 2. Ventas sin sessionId que podrían necesitar atribución
  const missingSessionId = transactions.filter(tx =>
    tx.status === 'completed' &&
    !tx.deletedAt &&
    !tx.sessionId &&
    Number(tx.total) > 0
  );

  if (missingSessionId.length > 0) {
    issues.push({
      type: 'missing_session_id',
      severity: 'warning',
      message: `${missingSessionId.length} venta(s) completadas no tienen sessionId asignado`,
      details: missingSessionId.map(tx => ({
        id: tx.id,
        total: tx.total,
        date: tx.date
      }))
    });
  }

  // 3. Turnos con liquidación salarial pero sin ventas completadas
  const sessionsWithSalary = cashSessions.filter(session => {
    const settlement = salarySettlements.find(s => s.sessionId === session.id);
    if (!settlement || Number(settlement.totalSalary) === 0) return false;
    
    const sessionTx = transactions.filter(tx => 
      tx.sessionId === session.id && 
      tx.status === 'completed' && 
      !tx.deletedAt
    );
    
    return sessionTx.length === 0;
  });

  if (sessionsWithSalary.length > 0) {
    issues.push({
      type: 'session_with_salary_no_sales',
      severity: 'critical',
      message: `${sessionsWithSalary.length} turno(s) tienen salario liquidado pero 0 ventas completadas`,
      details: sessionsWithSalary.map(session => ({
        id: session.id,
        turnNumber: session.turnNumber,
        workerName: session.workerName,
        salary: salarySettlements.find(s => s.sessionId === session.id)?.totalSalary
      }))
    });
  }

  // 4. Verificar que las ventas con sessionId realmente pertenecen a ese turno
  const mismatchedSessionIds = transactions.filter(tx => {
    if (!tx.sessionId || tx.deletedAt || tx.status !== 'completed') return false;
    const session = cashSessions.find(s => s.id === tx.sessionId);
    if (!session) return true; // sessionId apunta a turno inexistente
    
    // Verificar que la fecha de la venta esté dentro de la ventana del turno
    const txDate = new Date(tx.date || '').getTime();
    const sessionStart = new Date(session.openedAt || '').getTime();
    const sessionEnd = session.closedAt ? new Date(session.closedAt).getTime() : Date.now();
    
    return txDate < sessionStart || txDate > sessionEnd;
  });

  if (mismatchedSessionIds.length > 0) {
    issues.push({
      type: 'cache_mismatch',
      severity: 'warning',
      message: `${mismatchedSessionIds.length} venta(s) tienen fechas fuera de la ventana de su turno`,
      details: mismatchedSessionIds.map(tx => ({
        id: tx.id,
        sessionId: tx.sessionId,
        txDate: tx.date,
        sessionOpen: cashSessions.find(s => s.id === tx.sessionId)?.openedAt
      }))
    });
  }

  // 5. Ventas sin sucursal real (branchId vacío o "default" cuando hay sucursales definidas)
  // Detecta el bug donde protectSaleRow no protegía warehouse_id y una venta
  // pullada con almacén vacío perdía su atribución de sucursal.
  const missingBranchId = transactions.filter(tx =>
    tx.status === 'completed' &&
    !tx.deletedAt &&
    (!tx.branchId || tx.branchId === 'default')
  );

  if (missingBranchId.length > 0) {
    issues.push({
      type: 'missing_branch_id',
      severity: 'critical',
      message: `${missingBranchId.length} venta(s) completadas no tienen sucursal asignada (branchId vacío o "default")`,
      details: missingBranchId.map(tx => ({
        id: tx.id,
        branchId: tx.branchId,
        sessionId: tx.sessionId,
        total: tx.total,
        date: tx.date
      }))
    });
  }

  // 6. Ventas sin fecha (date vacío)
  // Detecta el bug donde transactionFromRow no tenía respaldo createdAt para date.
  const missingDate = transactions.filter(tx =>
    tx.status === 'completed' &&
    !tx.deletedAt &&
    !tx.date
  );

  if (missingDate.length > 0) {
    issues.push({
      type: 'missing_date',
      severity: 'critical',
      message: `${missingDate.length} venta(s) completadas no tienen fecha (date vacío)`,
      details: missingDate.map(tx => ({
        id: tx.id,
        sessionId: tx.sessionId,
        total: tx.total
      }))
    });
  }

  // 7. Turnos sin fecha de apertura (openedAt vacío)
  // Detecta el bug donde cashSessionFromRow no tenía respaldo createdAt para openedAt.
  const missingOpenedAt = cashSessions.filter(session =>
    !session.openedAt
  );

  if (missingOpenedAt.length > 0) {
    issues.push({
      type: 'missing_opened_at',
      severity: 'error',
      message: `${missingOpenedAt.length} turno(s) no tienen fecha de apertura (openedAt vacío)`,
      details: missingOpenedAt.map(session => ({
        id: session.id,
        status: session.status,
        userId: session.userId,
        branchId: session.branchId
      }))
    });
  }

  // 8. displayTurnNumber duplicados: dos turnos reportables con el mismo número.
  const reportableSessions = cashSessions.filter(s =>
    !s.deletedAt && !s.recovered &&
    !['cancelled', 'canceled', 'voided'].includes(String(s.status || '').toLowerCase()) &&
    !s.cloudVoided
  );
  const displayTurnGroups = new Map<number, CashRegisterSession[]>();
  for (const session of reportableSessions) {
    const dt = session.displayTurnNumber;
    if (dt == null || !Number.isFinite(dt)) continue;
    const key = Math.trunc(dt);
    const group = displayTurnGroups.get(key);
    if (group) group.push(session);
    else displayTurnGroups.set(key, [session]);
  }
  const duplicateDisplayTurns = Array.from(displayTurnGroups.entries())
    .filter(([, sessions]) => sessions.length > 1);

  if (duplicateDisplayTurns.length > 0) {
    issues.push({
      type: 'duplicate_display_turn',
      severity: 'error',
      message: `${duplicateDisplayTurns.length} grupo(s) de turnos comparten el mismo displayTurnNumber`,
      details: duplicateDisplayTurns.map(([num, sessions]) => ({
        displayTurnNumber: num,
        sessionIds: sessions.map(s => s.id),
        openedAts: sessions.map(s => s.openedAt),
      }))
    });
  }

  // 9. displayTurnNumber inválidos: cero o negativo.
  const invalidDisplayTurns = reportableSessions.filter(s =>
    s.displayTurnNumber != null && Number.isFinite(s.displayTurnNumber) && Math.trunc(s.displayTurnNumber) <= 0
  );

  if (invalidDisplayTurns.length > 0) {
    issues.push({
      type: 'invalid_display_turn',
      severity: 'error',
      message: `${invalidDisplayTurns.length} turno(s) tienen displayTurnNumber <= 0`,
      details: invalidDisplayTurns.map(s => ({
        id: s.id,
        displayTurnNumber: s.displayTurnNumber,
        status: s.status,
      }))
    });
  }

  // 10. Turnos abiertos huérfanos: abiertos hace más de 24h sin actividad reciente.
  const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const orphanedOpenSessions = cashSessions.filter(session => {
    if (session.status !== 'open' || session.deletedAt || session.recovered) return false;
    const openedMs = new Date(session.openedAt || '').getTime();
    if (!Number.isFinite(openedMs)) return false;
    if (now - openedMs < TWENTY_FOUR_HOURS_MS) return false;
    // Verificar si hay actividad reciente (ventas o movimientos en las últimas 24h).
    const recentTx = transactions.some(tx =>
      tx.sessionId === session.id &&
      !tx.deletedAt &&
      tx.status === 'completed' &&
      (now - new Date(tx.date || '').getTime()) < TWENTY_FOUR_HOURS_MS
    );
    return !recentTx;
  });

  if (orphanedOpenSessions.length > 0) {
    issues.push({
      type: 'orphaned_open_session',
      severity: 'warning',
      message: `${orphanedOpenSessions.length} turno(s) abierto(s) desde hace más de 24h sin actividad reciente`,
      details: orphanedOpenSessions.map(s => ({
        id: s.id,
        displayTurnNumber: s.displayTurnNumber,
        openedAt: s.openedAt,
        userId: s.userId,
        workerName: s.workerName,
        hoursOpen: Math.round((now - new Date(s.openedAt).getTime()) / 3600000),
      }))
    });
  }

  // 11. Turnos con fecha de apertura posterior a la de cierre.
  const openAfterClose = cashSessions.filter(session => {
    if (!session.openedAt || !session.closedAt) return false;
    const openedMs = new Date(session.openedAt).getTime();
    const closedMs = new Date(session.closedAt).getTime();
    return Number.isFinite(openedMs) && Number.isFinite(closedMs) && openedMs > closedMs;
  });

  if (openAfterClose.length > 0) {
    issues.push({
      type: 'open_after_close',
      severity: 'error',
      message: `${openAfterClose.length} turno(s) tienen fecha de apertura posterior al cierre`,
      details: openAfterClose.map(s => ({
        id: s.id,
        openedAt: s.openedAt,
        closedAt: s.closedAt,
        displayTurnNumber: s.displayTurnNumber,
      }))
    });
  }

  // 12. Turnos atribuidos a usuarios inexistentes.
  if (users && users.length > 0) {
    const userIdSet = new Set(users.map(u => u.id));
    const sessionsWithBadUser = cashSessions.filter(session =>
      session.userId && !userIdSet.has(session.userId) && !session.recovered
    );

    if (sessionsWithBadUser.length > 0) {
      issues.push({
        type: 'session_nonexistent_user',
        severity: 'warning',
        message: `${sessionsWithBadUser.length} turno(s) atribuidos a usuarios que no existen`,
        details: sessionsWithBadUser.map(s => ({
          id: s.id,
          userId: s.userId,
          displayTurnNumber: s.displayTurnNumber,
          workerName: s.workerName,
        }))
      });
    }
  }

  return issues;
}

/**
 * Log de diagnóstico en consola con formato legible.
 */
export function logIntegrityIssues(issues: IntegrityIssue[]): void {
  if (issues.length === 0) {
    console.log('[Integrity] ✓ No se encontraron problemas de integridad');
    return;
  }

  console.warn(`[Integrity] ⚠ Se encontraron ${issues.length} problema(s):`);
  
  for (const issue of issues) {
    const icon = issue.severity === 'critical' ? '🔴' : issue.severity === 'error' ? '🟠' : '🟡';
    console.warn(`${icon} [${issue.severity.toUpperCase()}] ${issue.type}: ${issue.message}`);
    if (process.env.NODE_ENV === 'development') {
      console.warn('   Details:', issue.details);
    }
  }
}
