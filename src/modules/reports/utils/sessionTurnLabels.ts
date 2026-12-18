import type { CashRegisterSession } from '../../../types';

const TURN_LABEL_PREFIX = 'Turno-';
/** Etiqueta de último recurso: nunca se muestra el UUID de la sesión. */
const TURN_LABEL_FALLBACK = 'Turno';
const VOIDED_TURN_LABEL = 'Turno anulado';

export type TurnLabelMap = ReadonlyMap<string, string | number>;

const VOIDED_STATUSES = new Set(['cancelled', 'canceled', 'voided']);

function openedAtTime(session: CashRegisterSession): number {
  const value = Date.parse(session.openedAt || session.closedAt || '');
  return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
}

/** Orden cronológico estable: los turnos sin fecha van al final y desempatan por id. */
export function compareSessionsChronologically(a: CashRegisterSession, b: CashRegisterSession): number {
  const timeA = openedAtTime(a);
  const timeB = openedAtTime(b);
  if (timeA !== timeB) return timeA - timeB;
  return String(a.id).localeCompare(String(b.id));
}

/**
 * Un turno está anulado aunque la fila siga viva. El servidor escribe `voided`,
 * el dominio `cancelled`, y una lápida descargada de la nube marca `cloudVoided`
 * sobre una fila que todavía dice `closed`.
 */
export function isVoidedTurn(session: Pick<CashRegisterSession, 'status' | 'cloudVoided'>): boolean {
  if (session?.cloudVoided) return true;
  return VOIDED_STATUSES.has(String(session?.status || '').toLowerCase());
}

/**
 * Turnos que reciben número y aparecen en los listados de Reportes.
 *
 * Quedan fuera los anulados, los borrados y las filas de apoyo (`recovered`)
 * reconstruidas desde tickets huérfanos: el dueño no debe leer un turno que su
 * caja nunca registró. `turn_number` del servidor tampoco sirve como etiqueta —
 * es un contador global de la plataforma (`settings.id = 'global'`), compartido
 * por todas las empresas, y solo se recompacta cuando alguien toca `deleted_at`.
 * Un negocio con 9 turnos reales llegó a mostrar «Turno-450» por esa razón.
 */
export function isReportableTurn(session: CashRegisterSession): boolean {
  if (!session?.id) return false;
  if (session.deletedAt || session.recovered) return false;
  return !isVoidedTurn(session);
}

/**
 * Etiqueta visible: numeración estable basada en `displayTurnNumber` (asignado
 * UNA SOLA VEZ al abrir la sesión). Los turnos sin `displayTurnNumber` (sesiones
 * antiguas migradas) reciben numeración densa como fallback, en orden
 * cronológico. No depende del orden del array de entrada ni del filtro activo,
 * así la misma lista numera igual en pantalla, en Excel y en el ticket impreso.
 *
 * La diferencia clave frente a la numeración 100% densa anterior es que borrar
 * turnos antiguos NO cambia la etiqueta de los turnos restantes: cada sesión
 * conserva su número para siempre.
 */
export function buildSessionTurnLabelMap(sessions: CashRegisterSession[]): Map<string, string> {
  const labels = new Map<string, string>();
  const reportable = sessions.filter(isReportableTurn);

  // Fallback denso solo para sesiones antiguas sin displayTurnNumber.
  const withoutDisplayTurn = reportable
    .filter(s => s.displayTurnNumber == null)
    .sort(compareSessionsChronologically);
  withoutDisplayTurn.forEach((session, index) => {
    labels.set(session.id, `${TURN_LABEL_PREFIX}${index + 1}`);
  });

  // Sesiones con displayTurnNumber: usan su número permanente y estable.
  for (const session of reportable) {
    if (session.displayTurnNumber != null && Number.isFinite(session.displayTurnNumber)) {
      labels.set(session.id, `${TURN_LABEL_PREFIX}${Math.trunc(session.displayTurnNumber)}`);
    }
  }

  return labels;
}

/**
 * Entero del turno para superficies que no llevan el prefijo: columnas de Excel
 * (ordenable) y el badge «T12» del POS. `null` si el turno no está numerado.
 */
export function getTurnOrdinal(session: CashRegisterSession, labels?: TurnLabelMap): number | null {
  const label = labels?.get(session.id);
  if (label === undefined || label === null || label === '') return null;
  if (typeof label === 'number') return Number.isFinite(label) && label > 0 ? Math.trunc(label) : null;
  const value = Number(String(label).replace(TURN_LABEL_PREFIX, '').trim());
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
}

const STATUS_LABELS: Record<string, string> = {
  open: 'Abierto',
  closed: 'Cerrado',
  cancelled: 'Anulado',
  voided: 'Anulado',
};

/**
 * Estado visible de un turno. Distingue los dos orígenes que antes se pintaban
 * iguales: un turno anulado en la nube (`cloudVoided`, lápida descargada) y un
 * turno cuya fila no existe y se reconstruyó desde sus tickets (`recovered`).
 * Sin la distinción, el dueño leía «Cancelado» en un turno que nadie canceló en
 * su caja y reclamaba productos que no recordaba.
 */
export function getSessionStatusLabel(session: Pick<CashRegisterSession, 'status' | 'cloudVoided' | 'recovered'>): string {
  if (session.recovered) return 'Recuperado';
  const base = STATUS_LABELS[String(session.status || '').toLowerCase()] || String(session.status || '-');
  return session.cloudVoided ? `${base} (nube)` : base;
}

/** Etiqueta para una sesión suelta; nunca devuelve el id/UUID de la sesión. */
export function getSessionTurnLabel(session: CashRegisterSession, labels?: TurnLabelMap): string {
  const mapped = labels?.get(session.id);
  if (mapped !== undefined && String(mapped).trim()) return String(mapped);
  if (isVoidedTurn(session)) return VOIDED_TURN_LABEL;
  return TURN_LABEL_FALLBACK;
}
