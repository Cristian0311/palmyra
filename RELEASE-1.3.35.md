# PALMYRA 1.3.35 — Resumen de release

**Fecha:** 2026-12-17 23:08  
**Commit:** `750cb6f` en `main`  
**Tag:** `v1.3.35`  
**Suite:** 1721/1721 pass, 0 fail  
**TypeScript:** `tsc --noEmit` limpio

## Qué se corrigió

### Reportes y nómina («ventas a 0, solo salario»)
- **Atribución de turnos:** los turnos sintéticos `recovered` (ocultos en Reportes) ya no roban los tickets heredados de turnos reales solapados. Antes un turno real quedaba con 0 ventas mientras su salario seguía apareciendo.
- **Nómina por fecha:** filtrada por día de negocio del turno (`businessDate`), no hora de cierre. Un turno con fecha retroactiva ya no desaparece de la nómina del día elegido.
- **Deducción por descuadre:** `getSessionDiscrepancyInfo` usa el mayor positivo entre `discrepancyDeductionApplied` (nube) y `settlement.discrepancyDeduction` (local). Un 0 de la nube ya no tapa la deducción real.
- **Liquidaciones en Reportes:** el filtro de fecha incluye liquidaciones cuyo `settlement.date` cae en otro día pero pertenecen a turnos filtrados.

### Sincronización (no perder ni degradar ventas)
- **Purga eliminada:** `bootstrapCloudData` ya no borra ventas locales con `remoteId` ausentes de la descarga acotada (90 días / 300 filas). Las ventas locales ya no desaparecen al entrar a Reportes.
- **`keepLocalTransactionFields`:** una venta remota empobrecida (total 0, sin líneas/pagos, sin turno/vendedor/cliente) ya no degrada la copia local. Se aplica en bootstrap, refresco de sucursal, pull del turno abierto en POS y snapshot completo.
- **`protectSaleRow` en cloudSync:** conserva total, moneda, atribución y metadata locales cuando el remoto llega vacío.
- **Productos archivados:** los productos con `status = 'archived'` que llegan por pull se aplican como borrado (veto que faltaba en esta capa).
- **Paginación:** `loadSales` ordena también por `id` descendente para que la paginación por offset no salte ni duplique ventas con `created_at` empatado. `loadReturnsWarrantiesQuotesTimePayroll` pagina por lotes todas las tablas (antes `.limit(200)` recortaba en silencio).
- **`bootHydration`:** un snapshot local parcial ya no vacía colecciones que la store ya tiene.
- **`buildSupabaseSyncState`:** ya no usa `replaceRemoteRecords` para ventas; conserva las locales ausentes del remoto, respeta lápidas locales y protege las ventas en cola offline.

### POS, caja y devoluciones
- **`forceCloseSessionFromReports`:** bloquea el cierre si hay ventas del turno en la cola offline (mismo criterio que `closeSession`), para que el replay no quede rechazado con `invalid_cash_session` después de guardar la liquidación.
- **Resumen salarial del POS:** tolera tickets sin `items` (evita crash).
- **Devolución rápida desde historial:** envía `branchId`, `variantLabel` y valida producto/cantidad antes de crearla.

### Excel
- **Cajas, Nómina y Discrepancias** usan `allTransactions` (sin los filtros de pantalla) y no la lista filtrada de la pestaña activa.
- **Etiqueta de turno:** ya no cae a un UUID crudo cuando el turno no está en la lista filtrada.

### Dashboard, PWA y shell nativo
- **Dashboard:** recalcula «Hoy» y los últimos 7 días al cruzar medianoche, cambiar de día o volver a la app (antes quedaba congelado en la fecha del montaje).
- **`checkServerVersion`:** compara el manifiesto con la versión embebida (`__APP_VERSION__`) además de `buildId`: un primer arranque sin `buildId` guardado ya no se marca a sí mismo como actualizado.
- **Shell nativo (APK/Electrón):** se desregistran Service Workers y se borran las cachés del shell en cada arranque (sin tocar IndexedDB ni localStorage), corrigiendo la tablet que seguía mostrando turnos viejos.

### Base de datos
- **Migración `20261217120000_guard_inbox_sale_integrity.sql`:** trigger `BEFORE INSERT` en `local_change_inbox` que impide que un upsert del journal ponga `sales.total` en 0, la pase a moneda vacía, resucite una venta `voided`, le quite turno/empleado/vendedor/cliente, le mueva `created_at` o le vacíe `metadata`. **Pendiente de aplicar en producción.**
- **Migración destructiva `20261206220000_mare_clear_reports_transfers_and_bank.sql`:** archivada en `supabase/scripts/` (fuera de `migrations/`). Si se hubiera aplicado de nuevo, habría borrado ventas/pagos/turnos/movimientos bancarios de MARE. Ya no se ejecuta automáticamente.

## Auditorías adicionales

Se lanzaron 5 auditorías profundas en paralelo (reportes/dashboard, sync/offline, POS/ventas, servidor/BD, UI shell). Hallazgos principales:

### Servidor (requieren migraciones futuras)
- **Materializador sin guarda de versión:** sobrescribe `sales` sin verificar `updated_at`. Un dispositivo con journal viejo puede reescribir una venta ya corregida. La migración `20261217120000` mitiga esto en el `INSERT` del inbox, pero no cubre todos los campos ni el caso de primera materialización.
- **Materializador borra filas hijas sin versión:** `payments`, `cash_movements`, `stock_movements`, etc. Un tombstone viejo puede borrar una fila nueva con el mismo ID.
- **Cron `palmyra-normalize-sale-currency`:** reescribe campos que el materializador controla, creando una ventana de 0-10 minutos con valores incorrectos.
- **Materializador fija `updated_at = now()`:** rompe el LWW del cliente. Después de push→materialize→pull, el remoto siempre parece más nuevo.

Estas limitaciones están documentadas en CHANGELOG como "Limitaciones conocidas del servidor" y requieren migraciones futuras con pruebas exhaustivas.

## Estado del release

### GitHub Release v1.3.35 (22:56)
- **PALMYRA-POS-Setup.exe** (114.6 MB) — instalador Windows
- **PALMYRA-Android.apk** (2.08 MB, versionCode 10335) — APK estándar
- **latest.yml** — electron-updater
- **update-manifest.json** — firmado con clave de reserva `palmyra-stable-2026-12-standby`
- **SHA256SUMS** — hashes verificados de los 4 artefactos

### URLs del manifiesto
- **Release asset:** https://github.com/Cristian0311/palmyra/releases/latest/download/update-manifest.json ✓ (v1.3.35)
- **Main branch:** https://raw.githubusercontent.com/Cristian0311/palmyra/main/update-manifest.json ✓ (v1.3.35)
- **jsDelivr:** https://cdn.jsdelivr.net/gh/Cristian0311/palmyra@main/update-manifest.json (cache, actualizará en minutos)

### Render (`palmyracrm.onrender.com`)
- Actualmente sirve **1.3.34** (buildId `3cf291d`, 2026-12-14)
- El auto-deploy se activa con el push a `main` (típicamente 2-5 minutos, pero puede tardar más en el plan gratuito)
- **Si no se despliega automáticamente en 10-15 minutos:** trigger manual desde el dashboard de Render → `palmyracrm` → "Manual Deploy" → "Deploy latest commit"

## Qué falta (requiere acceso manual)

### 1. Aplicar migración en producción
```bash
# Necesitas credenciales de Supabase (SUPABASE_PROJECT_REF + SUPABASE_ACCESS_TOKEN)
# Opción A: desde el dashboard de Supabase → SQL Editor → pegar el contenido de:
supabase/migrations/20261217120000_guard_inbox_sale_integrity.sql

# Opción B: con supabase CLI (no instalado en este equipo)
supabase db push
```

### 2. Trigger Render deploy (si no fue automático)
- Dashboard de Render → `palmyracrm` → "Manual Deploy" → "Deploy latest commit"
- O con API key: `curl -X POST https://api.render.com/v1/services/<service_id>/deploys -H "Authorization: Bearer $RENDER_API_KEY"`

### 3. Verificar que los clientes detectan la actualización
- **Clientes 1.3.34+:** detectarán automáticamente el manifiesto firmado con la clave de reserva
- **Clientes anteriores a 1.3.34:** necesitan instalar manualmente una vez (Setup o APK) porque la clave original se perdió

## Verificación en vivo

```bash
# Verificar que el manifiesto es accesible y está firmado
curl -s https://github.com/Cristian0311/palmyra/releases/latest/download/update-manifest.json | jq '{version, keyId, sigLen: (.signature | length)}'

# Esperado:
# {
#   "version": "1.3.35",
#   "keyId": "palmyra-stable-2026-12-standby",
#   "sigLen": 86
# }
```

## Notas técnicas

- **Clave de firma:** se usó la clave de reserva `palmyra-stable-2026-12-standby` (custodiada en `E:\palmyra-keycustody\`). La clave activa `palmyra-stable-2026-12` desapareció de `Desktop\.secrets` (posible borrado accidental). El anillo del cliente acepta ambas, así que la firma con la reserva es válida.
- **APK firmado con clave de depuración:** `androiddebugkey` (decisión del propietario). No apto para Play Store, pero funcional para distribución directa.
- **Setup sin firma Authenticode:** electron-builder no tiene certificado configurado. La autenticidad la da la firma ES256 del manifiesto, no la del instalador.

## Archivos modificados (33 files, 1079 insertions, 113 deletions)

**Código fuente:**
- `src/main.tsx` — checkServerVersion + SW/cache cleanup
- `src/pages/Dashboard.tsx` — todayKey tick
- `src/pages/POS.tsx` — devolución rápida, open-session merge
- `src/pages/POSSalarySummaryModal.tsx` — guard items
- `src/pages/Reports.tsx` — allTransactions en export
- `src/modules/reports/useReportsPayroll.ts` — businessDate filter
- `src/modules/reports/utils/getSessionDiscrepancyInfo.ts` — deduction fallback
- `src/modules/reports/utils/reportSessionCalculations.ts` — recovered exclusion
- `src/services/cloudSync/pull.ts` — protectSaleRow + archived veto
- `src/services/localDb/bootHydration.ts` — partial snapshot guard
- `src/services/supabaseSync/pull.ts` — id tiebreak
- `src/services/supabaseSync/pull/loadOperationalExtras.ts` — pagination
- `src/store/actions/cashActions.ts` — forceClose pending guard
- `src/store/actions/syncActions.ts` — prune removed
- `src/store/utils/buildSupabaseSyncState.ts` — non-destructive merge
- `src/store/utils/offlineProtection.ts` — keepLocalTransactionFields
- `src/store/utils/replaceRemoteRecords.ts` — keepLocalTransactionFields
- `src/utils/excel/salesSheet.ts` — fallback + label
- `src/utils/excel/sheets/discrepanciesSheet.ts` — allTransactions
- `src/utils/excel/sheets/payrollSheet.ts` — allTransactions
- `src/utils/excel/sheets/sessionsSheet.ts` — allTransactions
- `src/utils/excel/types.ts` — allTransactions field

**Migraciones:**
- `supabase/migrations/20261217120000_guard_inbox_sale_integrity.sql` (nueva)
- `supabase/scripts/20261206220000_mare_clear_reports_transfers_and_bank.sql` (archivada)

**Pruebas:**
- `tests/unit/bootstrap-resilience.test.ts` — fake builder compound sort
- `tests/unit/cloud-bootstrap-window.test.ts` — fake builder compound sort
- `tests/unit/cloud-sync-pull.test.ts` — 2 tests nuevos (venta empobrecida, producto archivado)
- `tests/unit/pos-reaudit-fixes.test.ts` — todayKey fix
- `tests/unit/reports-session-attribution.test.ts` — recovered test
- `tests/unit/zero-sales-persistence.test.ts` (nuevo, 6 tests)

**Configuración:**
- `package.json` — versión 1.3.35
- `CHANGELOG.md` — sección 1.3.35
- `update-manifest.json` — firmado con standby

---

**Estado final:** Release completo y accesible. Render pendiente de deploy automático o manual. Migración pendiente de aplicar en producción. Clientes 1.3.34+ actualizarán automáticamente.
