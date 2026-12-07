import type { Product, User, CashRegisterSession } from '../types';

export type CompensationType = 'fixed_product' | 'sales_percentage';

/**
 * Resolve the worker assigned to a cash session without confusing that worker
 * with the authenticated account that opened the register.
 *
 * employeeId is the strongest key because legacy POS employees may not have a
 * linked Supabase auth user. workerName comes next for older cached sessions;
 * userId is the last fallback and must not override an explicit worker.
 */
export function findSessionEmployeeUser(
  session: Pick<CashRegisterSession, 'employeeId' | 'userId' | 'workerName'>,
  users: User[],
  preferredWorkerName?: string,
): User | undefined {
  const employeeId = String(session.employeeId || '').trim();
  if (employeeId) {
    const employee = users.find(user => user.employeeId === employeeId || user.id === employeeId);
    if (employee) return employee;
  }

  const ignoredLabels = new Set(['admin', 'administrador', 'empleado', 'vendedor']);
  const candidateNames = [session.workerName, preferredWorkerName]
    .map(name => String(name || '').trim().toLocaleLowerCase())
    .filter((name, index, values) => name && !ignoredLabels.has(name) && values.indexOf(name) === index);

  for (const name of candidateNames) {
    const employee = users.find(user => String(user.name || '').trim().toLocaleLowerCase() === name);
    if (employee) return employee;
  }

  // If a database employee identity is available but the local employee cache
  // cannot resolve it, never substitute the account that happened to open POS.
  if (employeeId) return undefined;

  const sessionUserId = String(session.userId || '').trim();
  return users.find(user => user.id === sessionUserId || user.employeeId === sessionUserId);
}

/**
 * A turn opened while the device could not resolve the account (offline login)
 * can reach the database with employee_id and opened_by both null, so the
 * server only labels it with the generic "Administrador" text. Such a turn has
 * no worker to authenticate against and must be treated as unassigned.
 */
export function sessionHasOwnerIdentity(
  session: Pick<CashRegisterSession, 'employeeId' | 'userId' | 'workingEmployeeIds'>,
): boolean {
  if (String(session.employeeId || '').trim()) return true;
  if (String(session.userId || '').trim()) return true;
  return (session.workingEmployeeIds || []).some(id => Boolean(String(id || '').trim()));
}

/**
 * Choose the employee identity to persist on a sale. A transaction may carry the
 * shared authenticated account id when its local session cache is stale; in
 * that case the canonical session employee id is the correct fallback.
 */
export function resolveSaleEmployeeAttributionId(
  transactionUserId: string | null | undefined,
  authUserId: string | null | undefined,
  sessionEmployeeId: string | null | undefined,
): string | undefined {
  const transactionId = String(transactionUserId || '').trim();
  const authId = String(authUserId || '').trim();
  const sessionId = String(sessionEmployeeId || '').trim();

  if (sessionId && (!transactionId || (authId && transactionId === authId))) {
    return sessionId;
  }

  return transactionId || authId || undefined;
}

export function getCompensationType(employee?: User | null): CompensationType {
  return employee?.compensationType === 'sales_percentage' ? 'sales_percentage' : 'fixed_product';
}

export function getSalesPercentage(employee?: User | null): number {
  return Math.max(0, Math.min(100, Number(employee?.salesPercentage ?? employee?.commissionRate) || 0));
}

export function getFixedProductCommission(product?: Product | null): number {
  return Math.max(0, Number(product?.commissionValue) || 0);
}

export function getCompensationLabel(employee?: User | null): string {
  return getCompensationType(employee) === 'sales_percentage'
    ? `Porcentaje sobre el total de la venta · ${getSalesPercentage(employee)}%`
    : 'CUP fijo por producto vendido';
}

export function getSalaryBase(employee?: User | null): number {
  if (getCompensationType(employee) === 'sales_percentage') return 0;
  return Math.max(0, Number(employee?.baseSalary) || 0);
}

export function isPercentageCompensation(employee?: User | null) {
  return getCompensationType(employee) === 'sales_percentage';
}
