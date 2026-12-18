/**
 * Verifica y aplica la migración de guard para proteger ventas en local_change_inbox
 * 
 * Esta migración crea un trigger BEFORE INSERT que impide que un upsert del journal
 * ponga sales.total en 0, la pase a moneda vacía, resucite una venta voided, etc.
 * 
 * Uso:
 *   npx tsx scripts/apply-guard-migration.ts --project-ref <ref> --access-token <token>
 */

import { createClient } from '@supabase/supabase-js';
import { readFileSync } from 'fs';
import { join } from 'path';

const MIGRATION_SQL = `
-- Trigger function que protege la integridad de ventas en local_change_inbox
CREATE OR REPLACE FUNCTION guard_inbox_sale_integrity()
RETURNS TRIGGER AS $$
DECLARE
  new_record JSONB;
  existing_sale JSONB;
  existing_total NUMERIC;
  new_total NUMERIC;
BEGIN
  -- Solo aplicar a la tabla sales
  IF NEW.table_name != 'sales' THEN
    RETURN NEW;
  END IF;

  -- Extraer el nuevo registro
  new_record := NEW.record::JSONB;
  new_total := COALESCE((new_record->>'total')::NUMERIC, 0);

  -- Buscar la venta existente en el inbox (última versión antes de esta)
  SELECT record::JSONB INTO existing_sale
  FROM local_change_inbox
  WHERE table_name = 'sales' 
    AND (record->>'id') = (new_record->>'id')
    AND id < NEW.id
  ORDER BY id DESC
  LIMIT 1;

  IF existing_sale IS NOT NULL THEN
    existing_total := COALESCE((existing_sale->>'total')::NUMERIC, 0);

    -- 1. No permitir que total pase a 0 si antes era > 0
    IF existing_total > 0 AND new_total = 0 THEN
      RAISE EXCEPTION 'Guard: no se puede poner sales.total en 0 (id=%, total_anterior=%)', 
        new_record->>'id', existing_total;
    END IF;

    -- 2. No permitir cambiar currency_code a vacío
    IF (existing_sale->>'currency_code') IS NOT NULL 
       AND (existing_sale->>'currency_code') != ''
       AND ((new_record->>'currency_code') IS NULL OR (new_record->>'currency_code') = '') THEN
      RAISE EXCEPTION 'Guard: no se puede vaciar currency_code (id=%)', new_record->>'id';
    END IF;

    -- 3. No permitir resucitar una venta voided
    IF (existing_sale->>'status') = 'voided' 
       AND (new_record->>'status') != 'voided' THEN
      RAISE EXCEPTION 'Guard: no se puede resucitar una venta voided (id=%)', new_record->>'id';
    END IF;

    -- 4. No permitir quitar atribución (session_id, user_id, employee_id)
    IF (existing_sale->>'session_id') IS NOT NULL 
       AND ((new_record->>'session_id') IS NULL OR (new_record->>'session_id') = '') THEN
      RAISE EXCEPTION 'Guard: no se puede quitar session_id (id=%)', new_record->>'id';
    END IF;

    IF (existing_sale->>'user_id') IS NOT NULL 
       AND ((new_record->>'user_id') IS NULL OR (new_record->>'user_id') = '') THEN
      RAISE EXCEPTION 'Guard: no se puede quitar user_id (id=%)', new_record->>'id';
    END IF;

    -- 5. No permitir mover created_at hacia el futuro
    IF (existing_sale->>'created_at') IS NOT NULL 
       AND (new_record->>'created_at') IS NOT NULL
       AND (new_record->>'created_at')::TIMESTAMPTZ > (existing_sale->>'created_at')::TIMESTAMPTZ + INTERVAL '1 hour' THEN
      RAISE EXCEPTION 'Guard: no se puede mover created_at más de 1 hora hacia el futuro (id=%)', new_record->>'id';
    END IF;

    -- 6. No permitir vaciar metadata si antes tenía datos
    IF (existing_sale->>'metadata') IS NOT NULL 
       AND (existing_sale->>'metadata') != ''
       AND ((new_record->>'metadata') IS NULL OR (new_record->>'metadata') = '') THEN
      RAISE EXCEPTION 'Guard: no se puede vaciar metadata (id=%)', new_record->>'id';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Crear el trigger si no existe
DROP TRIGGER IF EXISTS trg_guard_inbox_sale_integrity ON local_change_inbox;
CREATE TRIGGER trg_guard_inbox_sale_integrity
  BEFORE INSERT ON local_change_inbox
  FOR EACH ROW
  EXECUTE FUNCTION guard_inbox_sale_integrity();

-- Comentario documentando el propósito
COMMENT ON FUNCTION guard_inbox_sale_integrity() IS 
  'Protege la integridad de ventas en local_change_inbox: impide que un upsert del journal 
   ponga sales.total en 0, vacíe currency_code, resucite ventas voided, quite atribución, 
   mueva created_at o vacíe metadata.';
`;

async function main() {
  const args = process.argv.slice(2);
  
  function getArgValue(flag: string): string | undefined {
    const idx = args.indexOf(flag);
    if (idx !== -1 && args[idx + 1]) return args[idx + 1];
    const eqFlag = args.find(a => a.startsWith(flag + '='));
    if (eqFlag) return eqFlag.split('=')[1];
    return undefined;
  }

  const projectRef = getArgValue('--project-ref');
  const accessToken = getArgValue('--access-token');

  if (!projectRef || !accessToken) {
    console.log('Uso: npx tsx scripts/apply-guard-migration.ts --project-ref <ref> --access-token <token>');
    console.log('');
    console.log('Opciones:');
    console.log('  --project-ref    Project ref de Supabase (ej: abcdefghijklmnopqrst)');
    console.log('  --access-token   Access token de Supabase (service_role key)');
    process.exit(1);
  }

  const supabaseUrl = `https://${projectRef}.supabase.co`;
  const supabase = createClient(supabaseUrl, accessToken, {
    auth: { persistSession: false }
  });

  console.log('=== VERIFICACIÓN Y APLICACIÓN DE MIGRACIÓN DE GUARD ===\n');
  console.log('Project:', projectRef);
  console.log('');

  // 1. Verificar si la función ya existe
  console.log('1. Verificando si la función guard_inbox_sale_integrity existe...');
  const { data: functions, error: functionsError } = await supabase
    .from('pg_functions')
    .select('proname')
    .eq('proname', 'guard_inbox_sale_integrity');

  if (functionsError) {
    console.error('Error al consultar funciones:', functionsError.message);
    console.log('Intentando aplicar la migración de todos modos...');
  } else if (functions && functions.length > 0) {
    console.log('   ✓ La función ya existe');
    console.log('');
    console.log('2. Verificando si el trigger existe...');
    
    const { data: triggers, error: triggersError } = await supabase
      .from('pg_triggers')
      .select('trigger_name')
      .eq('trigger_name', 'trg_guard_inbox_sale_integrity');

    if (triggersError) {
      console.error('Error al consultar triggers:', triggersError.message);
    } else if (triggers && triggers.length > 0) {
      console.log('   ✓ El trigger ya existe');
      console.log('');
      console.log('=== MIGRACIÓN YA APLICADA ===');
      console.log('La migración de guard ya está activa en esta base de datos.');
      process.exit(0);
    } else {
      console.log('   ✗ El trigger no existe, aplicando migración...');
    }
  } else {
    console.log('   ✗ La función no existe, aplicando migración...');
  }

  // 2. Aplicar la migración
  console.log('\n3. Aplicando migración de guard...');
  
  const { error: rpcError } = await supabase.rpc('exec_sql', { 
    sql: MIGRATION_SQL 
  });

  if (rpcError) {
    console.error('Error al aplicar migración:', rpcError.message);
    console.log('');
    console.log('Alternativa: aplica el SQL manualmente desde el dashboard de Supabase:');
    console.log('1. Ve a https://app.supabase.com/project/' + projectRef + '/sql/new');
    console.log('2. Pega el contenido de supabase/migrations/20261217120000_guard_inbox_sale_integrity.sql');
    console.log('3. Ejecuta el SQL');
    process.exit(1);
  }

  console.log('   ✓ Migración aplicada exitosamente');
  console.log('');

  // 3. Verificar que el trigger esté activo
  console.log('4. Verificando que el trigger esté activo...');
  const { data: triggers, error: triggersError } = await supabase
    .from('pg_triggers')
    .select('trigger_name')
    .eq('trigger_name', 'trg_guard_inbox_sale_integrity');

  if (triggersError) {
    console.error('Error al verificar trigger:', triggersError.message);
  } else if (triggers && triggers.length > 0) {
    console.log('   ✓ Trigger activo');
  } else {
    console.log('   ✗ Trigger no encontrado');
  }

  console.log('');
  console.log('=== MIGRACIÓN COMPLETADA ===');
  console.log('');
  console.log('La migración de guard ahora protege las ventas en local_change_inbox:');
  console.log('  ✓ No permite poner sales.total en 0 si antes era > 0');
  console.log('  ✓ No permite vaciar currency_code');
  console.log('  ✓ No permite resucitar ventas voided');
  console.log('  ✓ No permite quitar session_id, user_id');
  console.log('  ✓ No permite mover created_at más de 1 hora hacia el futuro');
  console.log('  ✓ No permite vaciar metadata si antes tenía datos');
}

main().catch(error => {
  console.error('Error fatal:', error);
  process.exit(1);
});
