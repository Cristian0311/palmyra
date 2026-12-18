# Recuperación de Ventas Corruptas - MARE y otras empresas

## Problema

Ventas que estaban registradas correctamente (con productos, totales, etc.) aparecieron de un día para otro con total=$0, pero el salario liquidado de los turnos seguía apareciendo correctamente.

**Causa raíz:** Bug en la sincronización que permitía que datos remotos empobrecidos (total=0, sin líneas/pagos) degradaran las copias locales. Corregido en PALMYRA 1.3.35.

## Solución en dos pasos

### Paso 1: Diagnosticar y recuperar datos (URGENTE)

Este paso identifica las ventas corruptas y las recupera desde el journal local si es posible.

**Requisitos:**
- Project ref de Supabase de la empresa afectada
- Service role key de Supabase (acceso completo)

**Ejecución:**

```bash
# 1. Solo diagnóstico (genera reporte sin modificar datos)
npx tsx scripts/recover-corrupted-sales.ts \
  --project-ref <PROJECT_REF> \
  --access-token <SERVICE_ROLE_KEY>

# 2. Con recuperación automática
npx tsx scripts/recover-corrupted-sales.ts \
  --project-ref <PROJECT_REF> \
  --access-token <SERVICE_ROLE_KEY> \
  --recover
```

**Salida:**
- Reporte JSON con lista de turnos y ventas corruptas
- Identifica cuántas ventas son recuperables (tienen datos en el journal)
- Si usas `--recover`, restaura los totales originales desde el journal

### Paso 2: Aplicar migración de guard (PREVENCIÓN)

Esta migración crea un trigger que impide que el bug vuelva a ocurrir.

**Ejecución:**

```bash
npx tsx scripts/apply-guard-migration.ts \
  --project-ref <PROJECT_REF> \
  --access-token <SERVICE_ROLE_KEY>
```

**Qué protege:**
- ✓ No permite poner `sales.total` en 0 si antes era > 0
- ✓ No permite vaciar `currency_code`
- ✓ No permite resucitar ventas `voided`
- ✓ No permite quitar `session_id`, `user_id`
- ✓ No permite mover `created_at` más de 1 hora hacia el futuro
- ✓ No permite vaciar `metadata` si antes tenía datos

## Información necesaria de cada empresa afectada

Para cada empresa (MARE, etc.) necesito:

1. **Project ref de Supabase**
   - Formato: `abcdefghijklmnopqrst` (20 caracteres)
   - Se encuentra en: Dashboard de Supabase → Settings → API → Project ref

2. **Service role key**
   - Se encuentra en: Dashboard de Supabase → Settings → API → Service role key
   - ⚠️ Esta clave tiene acceso completo, no compartirla públicamente

3. **Lista de dispositivos POS afectados** (opcional pero recomendado)
   - Si los dispositivos aún tienen la app instalada, pueden tener datos originales en IndexedDB
   - Podemos exportar los datos directamente del dispositivo si es necesario

## Alternativa: Aplicar migración manualmente desde el dashboard

Si no quieres ejecutar scripts, puedes aplicar la migración manualmente:

1. Ve a https://app.supabase.com/project/<PROJECT_REF>/sql/new
2. Pega el contenido de `supabase/migrations/20261217120000_guard_inbox_sale_integrity.sql`
3. Ejecuta el SQL

## Verificación post-recuperación

Después de recuperar los datos, verifica en la app:

1. Abre Reportes → Turnos de Caja
2. Busca los turnos afectados (ej: Turno-2, Turno-3 de VERONICA en MARE)
3. Confirma que "Venta Total" ya no es $0
4. Confirma que los productos vendidos aparecen correctamente

## Prevención futura

- **Actualiza todos los clientes a PALMYRA 1.3.35 o superior**
- La versión 1.3.35 incluye protecciones en el cliente que previenen este bug:
  - `keepLocalTransactionFields`: venta remota empobrecida no degrada copia local
  - `protectSaleRow` en cloudSync: conserva total, moneda, atribución
  - `bootstrapCloudData` ya no purga ventas locales
- **Aplica la migración de guard en TODAS las bases de datos de clientes**

## Soporte

Si necesitas ayuda con la recuperación, proporciona:
- Project ref de Supabase
- Service role key (por canal seguro)
- Lista de turnos afectados (si la tienes)

Yo ejecutaré los scripts y te daré el reporte de recuperación.
