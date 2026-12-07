import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = () => readFileSync(join(process.cwd(), "src/pages/ReportsPrintableSession.tsx"), "utf8");

const calculations = () => readFileSync(join(process.cwd(), "src/modules/reports/utils/reportSessionCalculations.ts"), "utf8");

test("el ticket imprimible no desestructura `String` de props (era undefined y reventaba al filtrar AJUSTE_)", () => {
  // `props` nunca trae la clave `String`; la variable local quedaba `undefined`
  // y `!String(t.notes || '').startsWith('AJUSTE_')` lanzaba TypeError con
  // cualquier transacción al imprimir el cierre de turno.
  assert.doesNotMatch(source(), /const \{[^}]*\bString\s*,/);
  assert.match(source(), /Nunca desestructurar `String`/);
});

test("el filtro AJUSTE_ sigue operando: la página imprime vía la autoridad única", () => {
  // 1.3.31: el imprimible dejó de tener su propio filtro. Si la autoridad pierde
  // la regla, el papel vuelve a imprimir los ajustes manuales como ventas.
  assert.match(source(), /getCompletedTransactionsForSession\(printSession, transactions, reconciledSessions\)/);
  assert.match(calculations(), /!String\(transaction\.notes \|\| ''\)\.startsWith\('AJUSTE_'\)/);
});
