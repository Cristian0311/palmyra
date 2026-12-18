/**
 * Script de diagnóstico y recuperación para ventas corruptas (total=0)
 * 
 * Este script:
 * 1. Identifica turnos con salario liquidado pero ventas en $0
 * 2. Busca datos originales en el journal local (local_change_inbox)
 * 3. Genera un reporte de ventas corruptas
 * 4. Opcionalmente recupera los datos desde el journal
 * 
 * Uso:
 *   npx tsx scripts/recover-corrupted-sales.ts --project-ref <ref> --access-token <token>
 *   npx tsx scripts/recover-corrupted-sales.ts --project-ref <ref> --access-token <token> --recover
 */

import { createClient } from '@supabase/supabase-js';
import { writeFileSync } from 'fs';
import { join } from 'path';

interface CorruptedSale {
  id: string;
  session_id: string;
  session_label?: string;
  worker_name?: string;
  original_total?: number;
  current_total: number;
  currency_code?: string;
  items_count?: number;
  date?: string;
  journal_has_data: boolean;
  journal_total?: number;
}

interface SessionWithZeroSales {
  id: string;
  label?: string;
  worker_name?: string;
  business_date?: string;
  closing_date?: string;
  total_salary?: number;
  base_salary?: number;
  commissions?: number;
  sales_count: number;
  total_sales: number;
}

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
  const shouldRecover = args.includes('--recover');

  if (!projectRef || !accessToken) {
    console.log('Uso: npx tsx scripts/recover-corrupted-sales.ts --project-ref <ref> --access-token <token> [--recover]');
    console.log('');
    console.log('Opciones:');
    console.log('  --project-ref    Project ref de Supabase (ej: abcdefghijklmnopqrst)');
    console.log('  --access-token   Access token de Supabase (service_role key)');
    console.log('  --recover        Ejecutar recuperación (sin esta flag solo diagnostica)');
    process.exit(1);
  }

  const supabaseUrl = `https://${projectRef}.supabase.co`;
  const supabase = createClient(supabaseUrl, accessToken, {
    auth: { persistSession: false }
  });

  console.log('=== DIAGNÓSTICO DE VENTAS CORRUPTAS ===\n');
  console.log('Project:', projectRef);
  console.log('Modo:', shouldRecover ? 'RECUPERACIÓN' : 'DIAGNÓSTICO');
  console.log('');

  // 1. Obtener todos los payroll_items (liquidaciones salariales)
  console.log('1. Obteniendo liquidaciones salariales...');
  const { data: payrollItems, error: payrollError } = await supabase
    .from('payroll_items')
    .select('id, session_id, total_salary, base_salary, commissions')
    .gt('total_salary', 0);

  if (payrollError) {
    console.error('Error al consultar payroll_items:', payrollError.message);
    process.exit(1);
  }

  console.log(`   Encontradas ${payrollItems?.length || 0} liquidaciones con salario > 0\n`);

  // 2. Para cada liquidación, obtener el turno y sus ventas
  const corruptedSessions: SessionWithZeroSales[] = [];
  const allCorruptedSales: CorruptedSale[] = [];
  const sessionIds = [...new Set((payrollItems || []).map(p => p.session_id))];

  console.log(`2. Analizando ${sessionIds.length} turnos con liquidación...\n`);

  for (const sessionId of sessionIds) {
    // Obtener datos del turno
    const { data: session } = await supabase
      .from('cash_sessions')
      .select('id, label, worker_name, business_date, closing_date')
      .eq('id', sessionId)
      .single();

    // Obtener liquidación de este turno
    const settlement = (payrollItems || []).find(p => p.session_id === sessionId);

    // Obtener ventas del turno
    const { data: sales, error: salesError } = await supabase
      .from('sales')
      .select('id, total, currency_code, items, date, created_at, session_id')
      .eq('session_id', sessionId);

    if (salesError) {
      console.error(`   Error al consultar ventas del turno ${sessionId}:`, salesError.message);
      continue;
    }

    const totalSales = (sales || []).reduce((sum: number, s: any) => sum + (Number(s.total) || 0), 0);
    const zeroSales = (sales || []).filter((s: any) => Number(s.total) === 0);

    if (zeroSales.length > 0 && totalSales === 0 && settlement && settlement.total_salary > 0) {
      corruptedSessions.push({
        id: session?.id || sessionId,
        label: session?.label,
        worker_name: session?.worker_name,
        business_date: session?.business_date,
        closing_date: session?.closing_date,
        total_salary: settlement.total_salary,
        base_salary: settlement.base_salary,
        commissions: settlement.commissions,
        sales_count: sales?.length || 0,
        total_sales: totalSales
      });

      for (const sale of zeroSales) {
        allCorruptedSales.push({
          id: sale.id,
          session_id: sessionId,
          session_label: session?.label,
          worker_name: session?.worker_name,
          current_total: 0,
          currency_code: sale.currency_code,
          items_count: Array.isArray(sale.items) ? sale.items.length : 0,
          date: sale.date,
          journal_has_data: false
        });
      }
    }
  }

  console.log(`3. Turnos corruptos encontrados: ${corruptedSessions.length}\n`);

  if (corruptedSessions.length === 0) {
    console.log('✓ No se encontraron turnos corruptos');
    process.exit(0);
  }

  // 3. Mostrar resumen de turnos corruptos
  console.log('=== TURNOS CORRUPTOS ===\n');
  for (const session of corruptedSessions) {
    console.log(`Turno: ${session.label || session.id}`);
    console.log(`  ID: ${session.id}`);
    console.log(`  Trabajador: ${session.worker_name || 'N/A'}`);
    console.log(`  Fecha negocio: ${session.business_date || 'N/A'}`);
    console.log(`  Fecha cierre: ${session.closing_date || 'N/A'}`);
    console.log(`  Ventas: ${session.sales_count} (todas en $0)`);
    console.log(`  Salario liquidado: $${session.total_salary || 0}`);
    console.log(`  Base: $${session.base_salary || 0}`);
    console.log(`  Comisiones: $${session.commissions || 0}`);
    console.log('');
  }

  // 4. Buscar datos originales en el journal (local_change_inbox)
  console.log('4. Buscando datos originales en el journal (local_change_inbox)...');
  
  for (const sale of allCorruptedSales) {
    const { data: journalEntries, error: journalError } = await supabase
      .from('local_change_inbox')
      .select('operation, record, created_at')
      .eq('table_name', 'sales')
      .order('created_at', { ascending: false });

    if (journalError) {
      console.error(`   Error al consultar journal:`, journalError.message);
      continue;
    }

    // Filtrar entries para esta venta específica
    const saleEntries = (journalEntries || []).filter((entry: any) => {
      const record = typeof entry.record === 'string' ? JSON.parse(entry.record) : entry.record;
      return record?.id === sale.id;
    });

    // Buscar la versión más reciente con total > 0
    const validEntry = saleEntries.find((entry: any) => {
      if (entry.operation === 'DELETE') return false;
      const record = typeof entry.record === 'string' ? JSON.parse(entry.record) : entry.record;
      return Number(record?.total) > 0;
    });

    if (validEntry) {
      const record = typeof validEntry.record === 'string' ? JSON.parse(validEntry.record) : validEntry.record;
      sale.journal_has_data = true;
      sale.journal_total = Number(record.total);
      sale.original_total = Number(record.total);
    }
  }

  const recoverableSales = allCorruptedSales.filter(s => s.journal_has_data);
  const unrecoverableSales = allCorruptedSales.filter(s => !s.journal_has_data);

  console.log(`   Ventas con datos en journal: ${recoverableSales.length}`);
  console.log(`   Ventas sin datos en journal: ${unrecoverableSales.length}\n`);

  // 5. Generar reporte
  const report = {
    timestamp: new Date().toISOString(),
    projectRef,
    summary: {
      totalCorruptedSessions: corruptedSessions.length,
      totalCorruptedSales: allCorruptedSales.length,
      recoverableSales: recoverableSales.length,
      unrecoverableSales: unrecoverableSales.length,
      totalLostRevenue: unrecoverableSales.length * 0
    },
    corruptedSessions,
    corruptedSales: allCorruptedSales,
    recoverableSales,
    unrecoverableSales
  };

  const reportPath = join(process.cwd(), `corrupted-sales-report-${projectRef}-${Date.now()}.json`);
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`5. Reporte generado: ${reportPath}\n`);

  // 6. Recuperación si se solicitó
  if (shouldRecover) {
    console.log('=== INICIANDO RECUPERACIÓN ===\n');
    
    if (recoverableSales.length === 0) {
      console.log('No hay ventas recuperables (sin datos en journal)');
      process.exit(0);
    }

    console.log(`Recuperando ${recoverableSales.length} ventas desde el journal...\n`);

    let recovered = 0;
    let failed = 0;

    for (const sale of recoverableSales) {
      // Obtener el registro original del journal
      const { data: journalEntries } = await supabase
        .from('local_change_inbox')
        .select('record')
        .eq('table_name', 'sales')
        .order('created_at', { ascending: false });

      const saleEntries = (journalEntries || []).filter((entry: any) => {
        const record = typeof entry.record === 'string' ? JSON.parse(entry.record) : entry.record;
        return record?.id === sale.id;
      });

      const validEntry = saleEntries.find((entry: any) => {
        if (entry.operation === 'DELETE') return false;
        const record = typeof entry.record === 'string' ? JSON.parse(entry.record) : entry.record;
        return Number(record?.total) > 0;
      });

      if (!validEntry) {
        failed++;
        continue;
      }

      const originalRecord = typeof validEntry.record === 'string' ? JSON.parse(validEntry.record) : validEntry.record;

      // Actualizar la venta con los datos originales
      const { error: updateError } = await supabase
        .from('sales')
        .update({
          total: originalRecord.total,
          subtotal: originalRecord.subtotal,
          tax: originalRecord.tax,
          discount: originalRecord.discount,
          items: originalRecord.items,
          payments: originalRecord.payments,
          currency_code: originalRecord.currency_code,
          session_id: originalRecord.session_id,
          branch_id: originalRecord.branch_id,
          user_id: originalRecord.user_id,
          seller_employee_ids: originalRecord.seller_employee_ids,
          metadata: originalRecord.metadata,
          updated_at: new Date().toISOString()
        })
        .eq('id', sale.id);

      if (updateError) {
        console.error(`   ✗ Venta ${sale.id}:`, updateError.message);
        failed++;
      } else {
        console.log(`   ✓ Venta ${sale.id}: $${originalRecord.total} restaurado`);
        recovered++;
      }
    }

    console.log(`\nRecuperación completada: ${recovered} recuperadas, ${failed} fallidas`);
  } else {
    console.log('Para ejecutar la recuperación, añade la flag --recover');
    console.log('Ejemplo: npx tsx scripts/recover-corrupted-sales.ts --project-ref <ref> --access-token <token> --recover');
  }
}

main().catch(error => {
  console.error('Error fatal:', error);
  process.exit(1);
});
