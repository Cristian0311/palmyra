import { lazy } from "react";
import type { ComponentType } from "react";

// Recuperación de chunks perezosos: una PWA con caché vieja puede pedir un
// archivo JS que ya no existe en el servidor. Sin esto, la navegación queda en
// una pantalla vacía. Se reintenta el import una vez y, si vuelve a fallar, se
// recarga una sola vez (protegido por sessionStorage) para reconciliar shell y
// chunks. Nunca se recarga sin conexión: ahí el módulo no puede descargarse.
const LAZY_RETRY_RELOAD_KEY = "palmyra-lazy-retry-reload";

export function guardedChunkReload() {
  if (typeof window === "undefined") return false;
  if (typeof navigator !== "undefined" && !navigator.onLine) return false;
  try {
    const last = Number(window.sessionStorage.getItem(LAZY_RETRY_RELOAD_KEY) || "0");
    if (last && Date.now() - last < 60000) return false;
    window.sessionStorage.setItem(LAZY_RETRY_RELOAD_KEY, String(Date.now()));
  } catch {
    return false;
  }
  window.location.reload();
  return true;
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Reintenta el import una vez y, si sigue roto, recarga de forma protegida. */
export async function importWithRetry<T>(factory: () => Promise<{ default: T }>): Promise<{ default: T }> {
  try {
    return await factory();
  } catch (firstError) {
    console.warn("[PALMYRA] Sección no cargada; reintentando una vez…", firstError);
  }
  await delay(300);
  try {
    return await factory();
  } catch (retryError) {
    console.error("[PALMYRA] La sección sigue sin cargar tras reintentar.", retryError);
    if (guardedChunkReload()) {
      // Se está recargando: mantener el fallback de Suspense mientras el
      // navegador descarta esta página.
      await delay(1500);
    }
    throw retryError;
  }
}

export function lazyWithRetry<T extends ComponentType<any>>(factory: () => Promise<{ default: T }>) {
  return lazy(() => importWithRetry(factory));
}
