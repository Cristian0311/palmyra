import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// These three paths used to fail in total silence: the user pressed a button,
// nothing happened, and the only trace was an unhandled rejection in the
// console. `printThermalReceipt` never returns falsy — it throws — so any
// caller that only checks the return value can never report the cause.

const read = (rel: string) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");

/** Extrae el cuerpo de un manejador JSX buscando llaves balanceadas. */
function handlerBody(source: string, anchor: string, marker: string) {
  const at = source.indexOf(marker);
  assert.ok(at > 0, `no se encontró ${marker}`);
  const open = source.indexOf("{", source.lastIndexOf(anchor, at));
  assert.ok(open > 0 && open < at, `no se encontró el inicio de ${anchor}`);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}" && (depth -= 1) === 0) return source.slice(open, i);
  }
  assert.fail(`no se cerró el bloque de ${marker}`);
}

test("el ticket de prueba captura el fallo y muestra la causa", () => {
  const modal = read("src/components/POSPrinterSetupModal.tsx");
  const body = handlerBody(modal, "onClick={async () =>", "printThermalReceipt({");
  assert.match(body, /\btry\s*\{/, "la impresión de prueba debe capturar la excepción");
  assert.match(body, /catch \(error: any\) \{\s*reportFailure\(error\?\.message/, "el fallo debe mostrarse con su causa real");
  assert.doesNotMatch(body, /const printed = await printThermalReceipt/, "el retorno nunca es falso: no depende de él");
});

test("cada impresión de Reportes informa el fallo, no solo lo registra", () => {
  const hook = read("src/modules/reports/hooks/useReportsPrinting.ts");
  const catches = [...hook.matchAll(/catch \(e\w*:? ?\w*\) \{([\s\S]*?)\n    \}/g)].map(m => m[1]);
  assert.equal(catches.length, 4, "se esperan los cuatro comprobantes térmicos");
  for (const block of catches) {
    assert.match(block, /addNotification\?\.\(/, `falta aviso de fallo en: ${block.trim().slice(0, 60)}`);
  }
});

test("cancelSession nunca devuelve falso en silencio", () => {
  const posActions = read("src/store/actions/posActions.ts");
  const start = posActions.indexOf("cancelSession: async");
  assert.ok(start > 0, "no se encontró cancelSession");
  const head = posActions.slice(start, start + 900);
  assert.doesNotMatch(head, /if \(!session \|\| cancellingSessions\.has\(sessionId\)\) return false;/);
  assert.match(head, /El turno ya no está en la lista/);
  assert.match(head, /Este turno ya se está anulando/);
});
