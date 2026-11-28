import React, { useRef } from "react";
import { Clock, History, Link2, RefreshCw, X } from "lucide-react";
import {
  ACCESS_INVITE_DAY_OPTIONS,
  accessLinkStatus,
  accessLinkWindow,
  describeAccessLink,
  resolveAccessInviteExpiry,
  type DeviceAccessLink
} from "../services/deviceAccess";

interface AccessLinksProps {
  /**
   * Enlaces leídos del servidor. `null` significa que todavía no se pudieron leer
   * (sin red o migración pendiente): la UI no debe inventar que no hay.
   */
  links: DeviceAccessLink[] | null;
  loading?: boolean;
  revoking?: boolean;
  error?: string;
  onRevoke?: (ids: string[]) => void;
}

function formatDate(value: number): string {
  return new Date(value).toLocaleDateString("es-CU", {
    day: "2-digit", month: "short", year: "numeric"
  });
}

function formatDateTime(value: number): string {
  return new Date(value).toLocaleString("es-CU", {
    day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit"
  });
}

/** Cuándo dejó de servir un enlace: al usarlo o al caducar, lo que ocurriera antes. */
function closedAt(link: DeviceAccessLink): number {
  if (link.usedAt && link.expiresAt !== null) return Math.max(link.createdAt, Math.min(link.usedAt, link.expiresAt));
  return Math.max(link.createdAt, link.usedAt ?? link.expiresAt ?? link.createdAt);
}

/** «Último enlace: duró 7 días · caducó 28 nov 2026, 1:22 p. m.» */
function lastClosedLine(link: DeviceAccessLink): string {
  const window = accessLinkWindow(link);
  const lasted = window.days === null ? "sin caducidad" : `duró ${window.label}`;
  if (accessLinkStatus(link) === 'used') return `Último enlace: ${lasted} · se usó ${formatDateTime(link.usedAt as number)}`;
  return `Último enlace: ${lasted} · caducó ${formatDateTime(link.expiresAt as number)}`;
}

/**
 * Enlaces de un trabajador leídos de `list_device_access_links`.
 *
 * Solo se muestra lo que sirve para decidir: el enlace ACTIVO y UNA línea con el
 * último que se cerró y cuánto duró. El resto del historial no pinta aquí, y el
 * token en claro no puede aparecer: se entrega una sola vez, al crearlo.
 */
export default function AccessLinks({ links, loading, revoking, error, onRevoke }: AccessLinksProps) {
  const rows = links || [];
  const live = rows.filter(link => accessLinkStatus(link) === 'active');
  const lastClosed = rows
    .filter(link => accessLinkStatus(link) !== 'active')
    .sort((a, b) => closedAt(b) - closedAt(a))[0];

  return (
    <div className="rounded-2xl border border-base bg-subtle p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="inline-flex items-center gap-1.5 text-[10px] font-black uppercase tracking-wider text-muted">
          <Link2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Enlaces de este trabajador
        </p>
        <span className="text-[10px] font-black text-muted" aria-live="polite">
          {loading
            ? "Consultando…"
            : `${live.length} ${live.length === 1 ? "enlace activo" : "enlaces activos"}`}
        </span>
      </div>

      {loading ? (
        <p className="mt-2 inline-flex items-center gap-2 text-[11px] font-bold text-muted">
          <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> Consultando el servidor…
        </p>
      ) : rows.length === 0 ? (
        <p className="mt-2 text-[11px] font-bold leading-5 text-muted">
          {links === null
            ? "No se pudo consultar el estado de los enlaces en el servidor."
            : "Este trabajador no tiene enlaces de acceso activos."}
        </p>
      ) : live.length === 0 ? (
        <p className="mt-2 text-[11px] font-bold leading-5 text-muted">
          Ningún enlace activo. Genera uno cuando necesites activar otro dispositivo.
        </p>
      ) : (
        <ul className="mt-2 space-y-1.5">
          {live.map(link => (
            <li key={link.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-violet-200 bg-violet-50 px-2 py-0.5 text-[10px] font-black text-violet-700 dark:border-violet-900/60 dark:bg-violet-950/30 dark:text-violet-300">
                Activo
              </span>
              <span className="min-w-0 flex-1 text-[11px] font-bold leading-5 text-primary">
                {describeAccessLink(link)}
                <span className="block text-[10px] font-bold text-muted">Creado {formatDate(link.createdAt)}</span>
              </span>
              {onRevoke && (
                <button
                  type="button"
                  onClick={() => onRevoke([link.id])}
                  disabled={revoking}
                  aria-label={`Revocar enlace de acceso creado el ${formatDate(link.createdAt)}`}
                  className="inline-flex h-8 shrink-0 items-center gap-1 rounded-xl border border-base bg-secondary px-2.5 text-[10px] font-black uppercase tracking-wider text-[var(--danger)] disabled:opacity-55"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" /> Revocar
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {lastClosed && (
        <p className="mt-2 inline-flex items-start gap-1.5 text-[10px] font-bold leading-4 text-muted">
          <History className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {lastClosedLine(lastClosed)}
        </p>
      )}

      {live.length > 0 && (
        <p className="mt-2 inline-flex items-start gap-1.5 text-[10px] font-bold leading-4 text-amber-700 dark:text-amber-300">
          <Clock className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Solo puede haber un enlace activo. Para generar otro, revoca y elimina este primero.
        </p>
      )}

      {error && (
        <p className="mt-2 text-[11px] font-bold leading-5 text-[var(--danger)]">{error}</p>
      )}
    </div>
  );
}

interface AccessLinkDurationProps {
  /** Días preseleccionados: la preferencia sincronizada de la empresa. */
  days: number;
  busy?: boolean;
  onPick: (days: number) => void;
  onConfirm: () => void;
  onCancel: () => void;
}

/** Etiqueta corta del segmento: «1 d», «30 d», «∞». El texto completo va en aria-label. */
function segmentLabel(option: number): string {
  return option === 0 ? "∞" : `${option} d`;
}

/**
 * Pregunta la duración ANTES de cuajar el token. El dueño elegía «1 día» en un
 * móvil y el otro generaba 7 porque la opción vivía en memoria del componente;
 * ahora el tiempo se elige en el momento de generar y se guarda como preferencia
 * de empresa, así que el selector arranca igual en todos los dispositivos.
 *
 * Es un `radiogroup` de 5 segmentos: la flecha izquierda/derecha mueve la
 * selección y el pie dice la fecha real de caducidad, no solo el número de días.
 */
export function AccessLinkDuration({ days, busy, onPick, onConfirm, onCancel }: AccessLinkDurationProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const expiry = resolveAccessInviteExpiry(days);
  const selected = ACCESS_INVITE_DAY_OPTIONS.some(option => option === days);

  const pick = (option: number) => {
    onPick(option);
    // En un radiogroup el foco sigue a la selección: si no, la flecha mueve el
    // anillo pero la lectura sigue en el segmento anterior.
    trackRef.current?.querySelector<HTMLButtonElement>(`[data-days="${option}"]`)?.focus();
  };

  const move = (step: number) => {
    const options = ACCESS_INVITE_DAY_OPTIONS;
    const from = options.indexOf(days as (typeof options)[number]);
    pick(options[(((from < 0 ? 0 : from) + step) % options.length + options.length) % options.length]);
  };

  const caption = expiry.perpetual
    ? "Sin caducidad: sirve hasta que lo revoques · un solo uso"
    : `${expiry.label} · caduca ${formatDateTime(Date.now() + expiry.days * 86_400_000)} · un solo uso`;

  return (
    <div className="rounded-2xl border border-base bg-secondary p-3">
      <p className="text-[10px] font-black uppercase tracking-wider text-muted">¿Por cuánto tiempo?</p>
      <div
        ref={trackRef}
        role="radiogroup"
        aria-label="Duración del enlace de acceso"
        onKeyDown={event => {
          if (event.key === "ArrowRight" || event.key === "ArrowUp") { event.preventDefault(); move(1); }
          else if (event.key === "ArrowLeft" || event.key === "ArrowDown") { event.preventDefault(); move(-1); }
          else if (event.key === "Home") { event.preventDefault(); pick(ACCESS_INVITE_DAY_OPTIONS[0]); }
          else if (event.key === "End") { event.preventDefault(); pick(ACCESS_INVITE_DAY_OPTIONS[ACCESS_INVITE_DAY_OPTIONS.length - 1]); }
        }}
        className="mt-2 grid grid-cols-5 gap-1 rounded-2xl border border-base bg-subtle p-1"
      >
        {ACCESS_INVITE_DAY_OPTIONS.map(option => {
          const active = option === days;
          return (
            <button
              key={option}
              type="button"
              role="radio"
              aria-checked={active}
              aria-label={resolveAccessInviteExpiry(option).label}
              data-days={option}
              tabIndex={active || (!selected && option === ACCESS_INVITE_DAY_OPTIONS[0]) ? 0 : -1}
              disabled={busy}
              onClick={() => pick(option)}
              className={`h-11 rounded-xl text-xs font-black tabular-nums transition-colors disabled:opacity-55 ${
                active
                  ? "bg-violet-600 text-white shadow-sm shadow-violet-600/25"
                  : "text-primary hover:bg-secondary"
              }`}
            >
              {segmentLabel(option)}
            </button>
          );
        })}
      </div>
      <p className="mt-2 inline-flex items-start gap-1.5 text-[11px] font-bold leading-4 text-muted">
        <Clock className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        {caption}
      </p>
      <div className="mt-2.5 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-end">
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="h-9 rounded-xl border border-base bg-subtle px-3 text-[10px] font-black uppercase tracking-wider text-primary disabled:opacity-55"
        >
          Cancelar
        </button>
        <button
          type="button"
          onClick={onConfirm}
          disabled={busy}
          className="inline-flex h-9 items-center justify-center gap-2 rounded-xl bg-violet-600 px-4 text-[10px] font-black uppercase tracking-wider text-white disabled:opacity-60"
        >
          {busy
            ? <><RefreshCw className="h-4 w-4 animate-spin" /> Generando…</>
            : <><Link2 className="h-4 w-4" /> Generar enlace</>}
        </button>
      </div>
    </div>
  );
}
