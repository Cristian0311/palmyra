import type { Branch, CashRegisterSession, Currency, Transaction, User } from '../../../types';
import { getLocalDateYMD, normalizeBusinessDateYMD } from '../../../utils/dateUtils';
import { getSessionTurnLabel } from './sessionTurnLabels';

type TurnSorter = (a: CashRegisterSession, b: CashRegisterSession) => number;

export type DetailedMovement = {
  id: string;
  sessionId: string;
  turnLabel: string;
  branchId: string;
  branchName: string;
  workerName: string;
  type: 'income' | 'expense';
  amount: number;
  currencyCode: string;
  description: string;
  date: string;
  session: CashRegisterSession;
};

export function buildDetailedMovements(
  cashSessions: CashRegisterSession[],
  sessionTurnMap: Map<string, string>,
  branches: Branch[],
  users: User[],
  sortSessionsByTurn: TurnSorter,
): DetailedMovement[] {
  const branchById = new Map(branches.map(b => [b.id, b.name]));
  const userById = new Map(users.map(u => [u.id, u.name]));
  const list: DetailedMovement[] = [];

  cashSessions.forEach(session => {
    const turnLabel = getSessionTurnLabel(session, sessionTurnMap);
    const branchName = branchById.get(session.branchId) || 'Sucursal';
    const workerName = session.workerName || userById.get(session.userId) || 'Cajero';

    (session.movements || []).forEach(m => {
      list.push({
        id: m.id,
        sessionId: session.id,
        turnLabel,
        branchId: m.branchId || session.branchId,
        branchName,
        workerName: m.workerName || workerName,
        type: m.type,
        amount: m.amount,
        currencyCode: m.currencyCode,
        description: m.description,
        date: m.date,
        session,
      });
    });
  });

  return list.sort((a, b) => {
    const turnOrder = sortSessionsByTurn(a.session, b.session);
    return turnOrder !== 0 ? turnOrder : new Date(a.date).getTime() - new Date(b.date).getTime();
  });
}

/**
 * Un `session_id` solo es una atribución si trae un identificador real.
 * Las migraciones y los snapshots heredados escriben cadenas vacías o los
 * literales 'null' / 'undefined'; sin normalizarlos, el ticket quedaba
 * "asignado" a un turno inexistente y desaparecía de todos los listados.
 */
export function normalizeSessionIdValue(value: unknown): string {
  const text = String(value ?? '').trim();
  if (!text || text === 'null' || text === 'undefined') return '';
  return text;
}

function isSellableTransaction(transaction: Transaction): boolean {
  return transaction.status === 'completed' && !transaction.deletedAt &&
    !String(transaction.notes || '').startsWith('AJUSTE_');
}

function transactionWarehouse(transaction: Transaction): string {
  return String(transaction.branchId || transaction.warehouseId || '').trim();
}

function sessionWarehouse(session: CashRegisterSession): string {
  return String(session.branchId || session.warehouseId || '').trim();
}

type SessionWindow = { openedMs: number; closedMs: number };

/**
 * Ventana [apertura, cierre] del turno en instantes absolutos. `null`
 * significa que el turno NO puede heredar tickets heredados por fecha:
 * - apertura ausente o inválida (no hay ventana medible);
 * - turno ya cerrado/anulado sin instante de cierre persistido (snapshot
 *   retrasado o cierre incompleto): la ventana infinita se comía cada ticket
 *   huérfano posterior y el detalle cambiaba entre vistas;
 * - turno anulado: solo muestra los tickets que apuntan a él por session_id.
 */
/** El servidor devuelve `voided` y el dominio, `cancelled`: ambos son anulados. */
function isCancelledSession(session: CashRegisterSession): boolean {
  const status = String(session.status || '').toLowerCase();
  return status === 'cancelled' || status === 'canceled' || status === 'voided';
}

function sessionWindow(session: CashRegisterSession): SessionWindow | null {
  const openedMs = new Date(session.openedAt || '').getTime();
  if (!Number.isFinite(openedMs)) return null;
  if (isCancelledSession(session)) return null;
  const closedRaw = session.closedAt || session.closingDate || '';
  const closedMs = closedRaw ? new Date(closedRaw).getTime() : NaN;
  if (!Number.isFinite(closedMs)) {
    // Solo un turno realmente abierto sigue extendiendo su ventana.
    return String(session.status || '').toLowerCase() === 'closed' ? null : { openedMs, closedMs: Number.POSITIVE_INFINITY };
  }
  // Cascades del antiguo "Editar fecha" dejaron cierres anteriores a la
  // apertura: la ventana se ancla a la apertura (determinista, sin rango).
  return { openedMs, closedMs: Math.max(closedMs, openedMs) };
}

function havanaDayOfMs(ms: number): string {
  return getLocalDateYMD(new Date(ms).toISOString());
}

function legacyTicketFallsInWindow(transaction: Transaction, window: SessionWindow): boolean {
  const transactionAt = new Date(transaction.date || '').getTime();
  if (!Number.isFinite(transactionAt)) return false;
  if (transactionAt < window.openedMs || transactionAt > window.closedMs) return false;
  // Un ticket que ya declara su día de negocio (heredado de un turno o de una
  // migración) solo puede pertenecer a un turno cuya ventana cubra ese día.
  // Esto corta el robo de tickets tras los cascades de «Editar fecha», que
  // desplazaban `created_at` dejando la venta dentro de otra ventana.
  const explicitDay = normalizeBusinessDateYMD(transaction.businessDate);
  if (!explicitDay) return true;
  const dayStart = havanaDayOfMs(window.openedMs);
  const dayEnd = Number.isFinite(window.closedMs) ? havanaDayOfMs(window.closedMs) : '9999-12-31';
  return explicitDay >= dayStart && explicitDay <= dayEnd;
}

type LegacyOwnerResolver = (transaction: Transaction) => CashRegisterSession | null;

/**
 * Constructor del dueño heredado: agrupa los turnos elegibles por almacén y los
 * ordena por apertura descendente. El primer turno cuya ventana contiene el
 * instante del ticket es SU ÚNICO dueño. El orden del array de entrada no
 * afecta al resultado (determinismo frente a refrescos del bootstrap).
 */
function buildLegacyOwnerResolver(sessions: readonly CashRegisterSession[]): LegacyOwnerResolver {
  const byWarehouse = new Map<string, CashRegisterSession[]>();
  const windows = new Map<string, SessionWindow | null>();
  for (const session of sessions) {
    // Los turnos `recovered` son sintéticos (se crean al vuelo para alojar
    // tickets huérfanos) y están ocultos en Reportes. Si fueran dueños
    // heredados robarían los tickets sin `session_id` de los turnos reales
    // solapados: el turno real quedaba con 0 ventas y su salario seguía
    // calculándose. Solo un turno real y visible puede heredar tickets.
    if (!session?.id || session.deletedAt || session.recovered) continue;
    const window = sessionWindow(session);
    windows.set(String(session.id), window);
    if (!window) continue;
    const warehouse = sessionWarehouse(session);
    if (!warehouse) continue;
    const list = byWarehouse.get(warehouse);
    if (list) list.push(session);
    else byWarehouse.set(warehouse, [session]);
  }
  for (const list of byWarehouse.values()) {
    list.sort((a, b) => {
      const wa = windows.get(String(a.id))!;
      const wb = windows.get(String(b.id))!;
      if (wa.openedMs !== wb.openedMs) return wb.openedMs - wa.openedMs;
      if (wa.closedMs !== wb.closedMs) return wa.closedMs - wb.closedMs;
      return String(a.id).localeCompare(String(b.id));
    });
  }
  return transaction => {
    const warehouse = transactionWarehouse(transaction);
    if (!warehouse) return null;
    for (const session of byWarehouse.get(warehouse) || []) {
      const window = windows.get(String(session.id))!;
      if (legacyTicketFallsInWindow(transaction, window)) return session;
    }
    return null;
  };
}

/**
 * Dueño determinista de un ticket SIN session_id: el turno (no anulado, del
 * mismo almacén) cuya ventana [openedAt, closedAt] contiene el instante de la
 * venta y que se abrió más recientemente. Desempate estable: cierre más
 * temprano y luego id. Devuelve null si ningún turno lo cubre.
 */
export function resolveLegacyTransactionOwner(
  transaction: Transaction,
  sessions: readonly CashRegisterSession[],
): CashRegisterSession | null {
  if (normalizeSessionIdValue(transaction.sessionId)) return null;
  if (!isSellableTransaction(transaction)) return null;
  return buildLegacyOwnerResolver(sessions)(transaction);
}

/**
 * Selecciona los tickets del turno. Regla de atribución (única fuente):
 * 1. Solo cuentan ventas completadas, no borradas y no `AJUSTE_*`.
 * 2. Un ticket con `session_id` persistido pertenece SIEMPRE a ese turno y a
 *    ninguno más; su fecha nunca se reinterpreta (los antiguos cascades de
 *    «Editar fecha» desplazaron `created_at` y dejaron tickets fuera de la
 *    ventana del turno al que fueron estancados).
 * 3. Un ticket heredado sin `session_id` se imputa por ventana del almacén.
 *    Si se pasa `allSessions`, la imputación es EXCLUSIVA: el ticket solo
 *    aparece en su dueño determinista (`resolveLegacyTransactionOwner`), de
 *    modo que dos turnos solapados no muestran el mismo producto y el
 *    resultado no cambia entre refrescos del bootstrap. Sin `allSessions` se
 *    aplica la misma ventana endurecida: turnos anulados o cerrados sin
 *    instante de cierre no piden prestado ningún ticket.
 */
/**
 * Predicate de pertenencia con el resolver heredado construido UNA vez: se
 * evalúa contra miles de tickets y reconstruir el índice por ticket convertía
 * la página en O(turnos x tickets^2).
 */
function buildSessionOwnershipPredicate(
  session: CashRegisterSession,
  allSessions?: readonly CashRegisterSession[],
): (transaction: Transaction) => boolean {
  const sessionId = normalizeSessionIdValue(session.id);
  const legacyResolver = allSessions && allSessions.length > 0
    ? buildLegacyOwnerResolver(allSessions)
    : null;
  const window = legacyResolver ? null : sessionWindow(session);
  const warehouse = window ? sessionWarehouse(session) : '';

  return transaction => {
    const assigned = normalizeSessionIdValue(transaction.sessionId);
    if (assigned) return assigned === sessionId;
    if (legacyResolver) {
      const owner = legacyResolver(transaction);
      return !!owner && String(owner.id) === sessionId;
    }
    if (!window) return false;
    return !!warehouse && transactionWarehouse(transaction) === warehouse &&
      legacyTicketFallsInWindow(transaction, window);
  };
}

/**
 * TODOS los tickets del turno, también los anulados, borrados y `AJUSTE_`.
 * Es la única fuente de identidad de un turno: el listado, el detalle, la
 * impresión, la nómina y el cuadro de discrepancias deciden sobre esta misma
 * selección, de modo que ningún ticket pueda cambiar de turno según la pantalla.
 */
export function getSessionTransactions(
  session: CashRegisterSession,
  transactions: Transaction[],
  allSessions?: readonly CashRegisterSession[],
): Transaction[] {
  const owns = buildSessionOwnershipPredicate(session, allSessions);
  return transactions.filter(owns);
}

/**
 * Selecciona los tickets del turno. Regla de atribución (única fuente):
 * 1. Solo cuentan ventas completadas, no borradas y no `AJUSTE_*`.
 * 2. Un ticket con `session_id` persistido pertenece SIEMPRE a ese turno y a
 *    ninguno más; su fecha nunca se reinterpreta (los antiguos cascades de
 *    «Editar fecha» desplazaron `created_at` y dejaron tickets fuera de la
 *    ventana del turno al que fueron estancados).
 * 3. Un ticket heredado sin `session_id` se imputa por ventana del almacén.
 *    Si se pasa `allSessions`, la imputación es EXCLUSIVA: el ticket solo
 *    aparece en su dueño determinista (`resolveLegacyTransactionOwner`), de
 *    modo que dos turnos solapados no muestran el mismo producto y el
 *    resultado no cambia entre refrescos del bootstrap. Sin `allSessions` se
 *    aplica la misma ventana endurecida: turnos anulados o cerrados sin
 *    instante de cierre no piden prestado ningún ticket.
 */
export function getCompletedTransactionsForSession(
  session: CashRegisterSession,
  transactions: Transaction[],
  allSessions?: readonly CashRegisterSession[],
): Transaction[] {
  return getSessionTransactions(session, transactions, allSessions).filter(isSellableTransaction);
}

export function calculatePerfectSessionBalances(
  session: CashRegisterSession,
  deps: { baseCurrencyCode: string; currencies: Currency[]; transactions: Transaction[]; allSessions?: readonly CashRegisterSession[] },
) {
  const { baseCurrencyCode, currencies, transactions, allSessions } = deps;
  const expected: { currencyCode: string; method: 'cash' | 'transfer'; amount: number }[] = [
    { currencyCode: baseCurrencyCode, method: 'cash', amount: session.openingBalance || 0 },
  ];

  const sessionTxs = getCompletedTransactionsForSession(session, transactions, allSessions);

  sessionTxs.forEach(tx => {
    (tx.payments || []).forEach(p => {
      const method = (p.method as string) === 'bank_transfer' ? 'transfer' : p.method;
      const ex = expected.find(item => item.currencyCode === p.currencyCode && item.method === method);
      if (ex) ex.amount += p.amount;
      else expected.push({ currencyCode: p.currencyCode, method: method as 'cash' | 'transfer', amount: p.amount });
    });

    if (tx.changePayments && tx.changePayments.length > 0) {
      tx.changePayments.forEach(cp => {
        const method = (cp.method as string) === 'bank_transfer' ? 'transfer' : cp.method;
        const ex = expected.find(item => item.currencyCode === cp.currencyCode && item.method === method);
        if (ex) ex.amount -= cp.amount;
        else expected.push({ currencyCode: cp.currencyCode, method: method as 'cash' | 'transfer', amount: -cp.amount });
      });
    } else if (tx.changeGiven && tx.changeGiven > 0) {
      const ex = expected.find(item => item.currencyCode === baseCurrencyCode && item.method === 'cash');
      if (ex) ex.amount -= tx.changeGiven;
      else expected.push({ currencyCode: baseCurrencyCode, method: 'cash', amount: -tx.changeGiven });
    }
  });

  (session.movements || []).forEach(m => {
    const amount = m.type === 'income' ? m.amount : -m.amount;
    const ex = expected.find(item => item.currencyCode === m.currencyCode && item.method === 'cash');
    if (ex) ex.amount += amount;
    else expected.push({ currencyCode: m.currencyCode, method: 'cash', amount });
  });

  return expected.map(e => ({
    currencyCode: e.currencyCode as any,
    amount: e.amount,
    method: e.method,
    exchangeRate: currencies.find(c => c.code === e.currencyCode)?.rateToBase || 1,
  }));
}
