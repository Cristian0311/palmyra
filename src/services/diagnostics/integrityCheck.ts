/**
 * Diagnóstico de integridad de datos en el cliente.
 * 
 * Se ejecuta al cargar Reportes y verifica:
 * 1. Ventas con total=0 que tienen items (deberían tener total>0)
 * 2. Ventas sin sessionId que deberían tener uno
 * 3. Turnos con salario pero sin ventas
 * 4. Inconsistencias de caché
 * 
 * Los resultados se loggean en consola y se envían a un endpoint de telemetría
 * (si está configurado) para ayudar a diagnosticar problemas en producción.
 */

import type { Transaction, CashRegisterSession } from '../../types';

export interface IntegrityIssue {
  type: 'zero_total_with_items' | 'missing_session_id' | 'session_with_salary_no_sales' | 'cache_mismatch';
  severity: 'warning' | 'error' | 'critical';
  message: string;
  details: any;
}

export function diagnoseDataIntegrity(
  transactions: Transaction[],
  cashSessions: CashRegisterSession[],
  salarySettlements: any[]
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
        label: session.label,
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
    const txDate = new Date(tx.date || tx.created_at || '').getTime();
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
