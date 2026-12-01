/**
 * Panel "Operaciones pendientes".
 *
 * Existe para que el número de la burbuja de sincronización siempre se pueda
 * explicar: el usuario toca el indicador y ve exactamente qué operaciones
 * guardadas en este equipo faltan por llegar a la nube, desde hace cuánto,
 * cuántos reintentos llevan y por qué alguna está en conflicto. Lee SIEMPRE la
 * misma fuente autoritativa que la burbuja (`getOfflineQueue()` deduplicada por
 * `dedupeOfflineQueueItems` + `getOfflineQueueCounts()`), así que el número del
 * panel y el del sidebar nunca se contradicen.
 */
import { useCallback, useEffect, useState, type ElementType } from 'react';
import { AlertTriangle, CheckCircle2, Clock, Loader2, RefreshCw, Trash2 } from 'lucide-react';
import OperationsDialog from './OperationsDialog';
import { cn } from '../lib/utils';
import {
  getOfflineQueue,
  getOfflineQueueCounts,
  refreshOfflineQueueCounts,
  removeFromOfflineQueue,
  requeueOfflineQueueItem,
  type OfflineQueueCounts
} from '../services/offlineQueue';
import { dedupeOfflineQueueItems, describeOfflineQueueType } from '../services/offline/syncContract';
import type { OfflineQueueItem } from '../services/offlineQueueTypes';
import { useStore } from '../store/useStore';

type StatusMeta = { label: string; chip: string; icon: ElementType };

// Chips de estado en español, con los mismos tonos que usan las fichas del
// resto de la app (amber = espera, sky = en curso, rose = requiere decisión).
const statusMetaByStatus: Record<string, StatusMeta> = {
  pending: {
    label: 'Pendiente',
    chip: 'border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200',
    icon: Clock
  },
  failed: {
    label: 'Reintentando',
    chip: 'border-orange-300 bg-orange-50 text-orange-800 dark:border-orange-900 dark:bg-orange-950/40 dark:text-orange-200',
    icon: RefreshCw
  },
  processing: {
    label: 'Procesando',
    chip: 'border-sky-300 bg-sky-50 text-sky-800 dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-200',
    icon: Loader2
  },
  conflict: {
    label: 'En conflicto',
    chip: 'border-rose-300 bg-rose-50 text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-200',
    icon: AlertTriangle
  }
};
const fallbackStatusMeta = statusMetaByStatus.pending;

const primaryButton = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-violet-600 to-indigo-600 px-4 text-[11px] font-black uppercase tracking-wide text-white shadow-md shadow-violet-600/20 transition-all hover:shadow-lg disabled:cursor-not-allowed disabled:opacity-50';
const secondaryButton = 'inline-flex min-h-11 items-center justify-center gap-1.5 rounded-xl border border-base bg-secondary px-3.5 text-[11px] font-black uppercase tracking-wide text-primary transition-colors hover:bg-subtle disabled:cursor-not-allowed disabled:opacity-50';
const dangerButton = 'inline-flex min-h-11 items-center justify-center gap-1.5 rounded-xl border border-red-300 bg-red-50 px-3.5 text-[11px] font-black uppercase tracking-wide text-red-700 transition-colors hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300 dark:hover:bg-red-950/60';

/** Antigüedad en español sencillo ("hace 3 h"); sin fecha legible lo dice claro. */
function formatQueueAge(queuedAt: string | null | undefined, now: number): string {
  const ms = Date.parse(String(queuedAt || ''));
  if (!Number.isFinite(ms)) return 'sin fecha registrada';
  const diff = Math.max(0, now - ms);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return 'hace instantes';
  if (minutes < 60) return `hace ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `hace ${hours} h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `hace ${days} día${days === 1 ? '' : 's'}`;
  const months = Math.floor(days / 30);
  return `hace ${months} mes${months === 1 ? '' : 'es'}`;
}

function errorDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return message.trim() || 'La aplicación no devolvió un motivo concreto. Inténtalo otra vez.';
}

export default function OfflineQueueDialog({
  open,
  onClose,
  onSyncNow,
  canSync = true,
  isSyncing = false
}: {
  open: boolean;
  onClose: () => void;
  /** Dispara la misma sincronización manual del botón del sidebar. */
  onSyncNow?: () => void;
  canSync?: boolean;
  isSyncing?: boolean;
}) {
  const addNotification = useStore(state => state.addNotification);
  const [rows, setRows] = useState<OfflineQueueItem[]>(() => dedupeOfflineQueueItems(getOfflineQueue()));
  const [counts, setCounts] = useState<OfflineQueueCounts>(() => getOfflineQueueCounts());
  const [now, setNow] = useState(() => Date.now());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  // Espejo síncrono de la cola ya hidratada. Los números salen del MISMO
  // contador deduplicado que pinta la burbuja del sidebar.
  const syncFromStores = useCallback(() => {
    setCounts(getOfflineQueueCounts());
    setRows(dedupeOfflineQueueItems(getOfflineQueue()));
  }, []);

  // Relee el almacén durable (IndexedDB) y actualiza también la burbuja:
  // `refreshOfflineQueueCounts` emite `offline_queue_updated` al converger.
  const reload = useCallback(async () => {
    try {
      await refreshOfflineQueueCounts();
    } catch {
      // Si IndexedDB no responde, `refreshOfflineQueueCounts` ya conservó la
      // copia en memoria; el espejo sigue siendo la mejor lectura disponible.
    }
    syncFromStores();
  }, [syncFromStores]);

  useEffect(() => {
    if (!open) return;
    void reload();
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    const onQueueEvent = () => syncFromStores();
    window.addEventListener('offline_queue_updated', onQueueEvent);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('offline_queue_updated', onQueueEvent);
    };
  }, [open, reload, syncFromStores]);

  const handleRetry = async (item: OfflineQueueItem) => {
    if (busyId) return;
    setBusyId(item.id);
    try {
      await requeueOfflineQueueItem(item.id);
      await reload();
      // Misma acción que el botón de sincronización manual del sidebar.
      onSyncNow?.();
    } catch (error) {
      addNotification('No se pudo reintentar la operación', 'error', errorDetail(error));
    } finally {
      setBusyId(null);
    }
  };

  const handleRemove = async (item: OfflineQueueItem) => {
    if (busyId) return;
    // Borrar trabajo que aún no llegó a la nube pierde el cambio: por eso solo
    // un conflicto (que ya se sabe que no va a pasar) se quita sin confirmación.
    if (item.status !== 'conflict' && confirmRemoveId !== item.id) {
      setConfirmRemoveId(item.id);
      return;
    }
    setBusyId(item.id);
    try {
      await removeFromOfflineQueue(item.id);
      setConfirmRemoveId(null);
      await reload();
    } catch (error) {
      addNotification('No se pudo quitar la operación de la cola', 'error', errorDetail(error));
    } finally {
      setBusyId(null);
    }
  };

  if (!open) return null;

  return (
    <OperationsDialog title="Operaciones pendientes" onClose={onClose}>
      <div className="space-y-3">
        <p className="text-[12px] font-semibold leading-5 text-secondary">
          Estas operaciones se guardaron en este equipo y todavía no han llegado a la nube.
          PALMYRA las enviará solo cuando haya conexión; aquí puedes ver cuáles son y decidir sobre cada una.
        </p>

        {rows.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-base bg-subtle px-4 py-8 text-center">
            <CheckCircle2 className="h-7 w-7 shrink-0 text-emerald-600" aria-hidden="true" />
            <p className="text-[12px] font-bold leading-5 text-primary">
              No hay operaciones pendientes. Todo lo que hiciste en este equipo ya está en la nube.
            </p>
          </div>
        ) : (
          <ul className="space-y-2.5">
            {rows.map(item => {
              const meta = statusMetaByStatus[String(item.status || 'pending')] || fallbackStatusMeta;
              const StatusIcon = meta.icon;
              const retryCount = Math.max(0, Math.trunc(Number(item.retryCount || 0)));
              const failureReason = String(item.failureReason || '').trim();
              const failureCode = String(item.failureCode || '').trim();
              const rowBusy = busyId === item.id;
              const awaitingConfirm = confirmRemoveId === item.id;
              return (
                <li key={item.id} className="rounded-2xl border border-base bg-secondary p-3">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <p className="min-w-0 flex-1 break-words text-[13px] font-black leading-tight text-primary">
                      {describeOfflineQueueType(item.type)}
                    </p>
                    <span className={cn('inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-black uppercase tracking-wide', meta.chip)}>
                      <StatusIcon size={12} className={item.status === 'processing' ? 'animate-spin' : undefined} aria-hidden="true" />
                      {meta.label}
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-bold tabular-nums text-muted">
                      <Clock size={12} aria-hidden="true" />
                      {formatQueueAge(item.queuedAt || item.timestamp, now)}
                    </span>
                  </div>
                  {retryCount > 0 && (
                    <p className="mt-1 text-[11px] font-bold leading-4 text-muted tabular-nums">
                      Lleva {retryCount} reintento{retryCount === 1 ? '' : 's'}.
                    </p>
                  )}
                  {failureReason && (
                    <p className="mt-1 break-words text-[11px] font-semibold leading-4 text-secondary">
                      {failureReason}
                      {failureCode ? ` Código: ${failureCode}.` : ''}
                    </p>
                  )}
                  {awaitingConfirm ? (
                    <div className="mt-2.5 rounded-xl border border-amber-200 bg-amber-50 p-3 dark:border-amber-900 dark:bg-amber-950/40">
                      <p className="text-[11px] font-bold leading-4 text-amber-800 dark:text-amber-200">
                        Esta operación aún no llega a la nube. Si la quitas de la cola, el cambio hecho en
                        este equipo no se enviará y se perderá. ¿Quitar de todos modos?
                      </p>
                      <div className="mt-2.5 flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => setConfirmRemoveId(null)}
                          disabled={Boolean(busyId)}
                          className={cn(secondaryButton, 'flex-1 sm:flex-none')}
                        >
                          Cancelar
                        </button>
                        <button
                          type="button"
                          onClick={() => { void handleRemove(item); }}
                          disabled={Boolean(busyId)}
                          className={cn(dangerButton, 'flex-1 sm:flex-none')}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                          Quitar de la cola
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-2.5 flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => { void handleRetry(item); }}
                        disabled={Boolean(busyId)}
                        className={secondaryButton}
                      >
                        {rowBusy ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}
                        Reintentar ahora
                      </button>
                      <button
                        type="button"
                        onClick={() => { void handleRemove(item); }}
                        disabled={Boolean(busyId)}
                        className={dangerButton}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                        Quitar de la cola
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {rows.length > 0 && (
          <footer className="rounded-xl border border-base bg-subtle px-3 py-2.5">
            <p className="text-[11px] font-bold leading-4 text-secondary">
              {counts.pending} pendiente{counts.pending === 1 ? '' : 's'} por enviar.{' '}
              {counts.conflicts > 0
                ? `${counts.conflicts} operación${counts.conflicts === 1 ? '' : 'es'} en conflicto: son las que marca la burbuja con “!”. Requieren tu decisión: reintentar o quitar de la cola.`
                : 'Ninguna en conflicto.'}
            </p>
          </footer>
        )}

        <div className="flex flex-col-reverse gap-2 border-t border-base pt-3 sm:flex-row sm:items-center sm:justify-between">
          <button type="button" onClick={onClose} className={cn(secondaryButton, 'sm:order-2')}>
            Cerrar
          </button>
          <button
            type="button"
            onClick={onSyncNow}
            disabled={!canSync || isSyncing || Boolean(busyId)}
            title={!canSync ? 'Necesitas conexión con la nube para sincronizar' : undefined}
            className={cn(primaryButton, 'flex-1 sm:flex-none sm:order-1')}
          >
            {isSyncing ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}
            {isSyncing ? 'Sincronizando…' : 'Sincronizar ahora'}
          </button>
        </div>
      </div>
    </OperationsDialog>
  );
}
