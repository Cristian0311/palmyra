import assert from "node:assert/strict";
import test from "node:test";
import { fetchJsonWithRetry, fetchWithTimeout, HttpPayloadError, HttpTimeoutError } from "../../src/lib/http";

function stubFetch(handler: () => Response) {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => handler()) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

test("Una página HTML nunca se entrega como JSON válido", async () => {
  const restore = stubFetch(() => new Response("<html><body>Render despertando</body></html>", {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" }
  }));
  try {
    await assert.rejects(
      () => fetchJsonWithRetry("/api/exchange-rates"),
      (error: unknown) => error instanceof HttpPayloadError && /página web/.test(error.message)
    );
  } finally {
    restore();
  }
});

test("Un JSON mal formado también se reporta con contexto", async () => {
  const restore = stubFetch(() => new Response('{"ok": true', {
    status: 200,
    headers: { "content-type": "application/json" }
  }));
  try {
    await assert.rejects(
      () => fetchJsonWithRetry("/api/context"),
      (error: unknown) => error instanceof HttpPayloadError && /no válida/.test(error.message)
    );
  } finally {
    restore();
  }
});

test("El JSON válido y el cuerpo vacío conservan el contrato actual", async () => {
  let restore = stubFetch(() => new Response('{"ok":true}', {
    status: 200,
    headers: { "content-type": "application/json" }
  }));
  try {
    const { body } = await fetchJsonWithRetry<{ ok: boolean }>("/api/ok");
    assert.deepEqual(body, { ok: true });
  } finally {
    restore();
  }

  restore = stubFetch(() => new Response(null, { status: 204 }));
  try {
    const { body } = await fetchJsonWithRetry("/api/empty");
    assert.equal(body, null);
  } finally {
    restore();
  }
});

/**
 * El motivo del abort debe viajar en la señal. Sin causa, el registro de
 * diagnósticos solo alcanza a leer «signal is aborted without reason» y no se
 * puede distinguir un tiempo de espera agotado de una cancelación del usuario.
 */
function captureAbort(handler: (signal: AbortSignal | null) => void) {
  const original = globalThis.fetch;
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => new Promise((_resolve, reject) => {
    const signal = init?.signal ?? null;
    if (signal?.aborted) { reject(signal.reason); return; }
    signal?.addEventListener("abort", () => { handler(signal.reason); reject(signal.reason); }, { once: true });
  })) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

test("un tiempo de espera aborta con causa TimeoutError", async () => {
  let reason: unknown = null;
  const restore = captureAbort((value) => { reason = value; });
  try {
    await assert.rejects(() => fetchWithTimeout("/api/lento", {}, 20), (error: unknown) => error instanceof HttpTimeoutError);
    assert.equal((reason as DOMException)?.name, "TimeoutError");
    assert.match((reason as DOMException)?.message ?? "", /timeout after 20ms/);
  } finally {
    restore();
  }
});

test("la cancelación externa conserva su propia causa", async () => {
  let reason: unknown = null;
  const restore = captureAbort((value) => { reason = value; });
  const controller = new AbortController();
  try {
    const run = fetchWithTimeout("/api/en-volo", { signal: controller.signal }, 5000);
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort(new DOMException("el usuario cerró la pantalla", "AbortError"));
    await assert.rejects(() => run, (error: unknown) => (error as Error).name === "AbortError");
    assert.equal((reason as DOMException)?.message, "el usuario cerró la pantalla");
  } finally {
    restore();
  }
});
