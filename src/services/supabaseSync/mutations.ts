import { salePayload } from './salePayload';
import { getSupabase } from '../../lib/supabase';
import { enqueueOfflineItem, setOfflineQueueItemLastError } from '../offlineQueue';
import { getActiveTenant, getEmployeeForIdentity } from '../tenant';
import { callAdjustInventoryRPC, callProcessBankTransactionRPC, callRecordReturnRefundRPC, stableLegacySaleUuid } from './rpc';
export { pushCashMovementToSupabase, deleteCashMovementFromSupabase, pushCashSessionMetadataToSupabase } from './cashMutations';
export type ResetSection =
  | 'inventory' | 'reports' | 'catalog' | 'customers' | 'suppliers'
  | 'purchases' | 'cash' | 'bank' | 'users' | 'branches' | 'quotes' | 'settings';

import type {
  Product, Category, Branch, InventoryLevel, User, BankCard, Customer, Transaction, CashRegisterSession,
  Warranty, ReturnItem, InventoryTransfer, TimeShift, Quote, BankTransaction, SupplierOrder, Supplier,
  InventoryAudit, SalarySettlement, Currency, ReceiptConfig, StoreConfig
} from '../../types';

async function onlineClient() {
  const supabase=getSupabase();
  if(!supabase)throw new Error('Supabase no está configurado.');
  if(typeof navigator!=='undefined'&&!navigator.onLine)throw new Error('offline');
  return supabase;
}
const queue=async(type:any,data:any,id:string)=>{await enqueueOfflineItem(type,data,id);};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export async function stableOfflineEntityUuid(companyId: string, entityType: string, localId: string): Promise<string> {
  if (UUID_RE.test(localId)) return localId;
  const digest = await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(`palmyra-offline-entity-v1:${companyId}:${entityType}:${localId}`));
  const bytes = Array.from(new Uint8Array(digest).slice(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.map(b => b.toString(16).padStart(2, '0')).join('');
  return hex.slice(0,8)+'-'+hex.slice(8,12)+'-'+hex.slice(12,16)+'-'+hex.slice(16,20)+'-'+hex.slice(20);
}

export async function pushProductToSupabase(product:Product, options?: { queueOnTransientFailure?: boolean }){
  try{
    const supabase=await onlineClient();
    const {companyId,defaultCurrencyCode}=await getActiveTenant();
    const sizes=(Array.isArray(product.availableSizes)?product.availableSizes:[]).map(name=>({name:String(name).trim(),type:'size'})).filter(v=>v.name);
    const colors=(Array.isArray(product.availableColors)?product.availableColors:[]).map(name=>({name:String(name).trim(),type:'color'})).filter(v=>v.name);
    const result=await supabase.rpc('sync_product_secure',{
      p_company_id:companyId,
      p_product_id:product.id,
      p_category_id:product.categoryId||null,
      p_brand_id:null,
      p_sku:product.sku||product.id.slice(0,12),
      p_name:product.name,
      p_description:null,
      p_base_unit:product.unit||'unidad',
      p_cost:Number(product.costPrice)||0,
      p_price:Number(product.price)||0,
      p_commission_fixed:product.commissionType==='fixed'?Number(product.commissionValue)||0:0,
      p_commission_percent:product.commissionType==='percentage'?Number(product.commissionValue)||0:0,
      p_track_stock:true,
      p_minimum_stock:Number(product.minStockAlert)||0,
      p_barcode:product.barcode?String(product.barcode).trim():null,
      p_track_serial:Boolean(product.hasSerial),
      p_is_kit:Boolean(product.isKit),
      p_available_sizes:sizes,
      p_available_colors:colors,
      p_kit_components:Array.isArray(product.kitComponents)?product.kitComponents.map(c=>({productId:c.productId,quantity:Number(c.quantity)||0})):[],
      p_image_path:product.image||null
    });
    if(result.error) throw result.error;
    if(result.data?.success===false) throw new Error(result.data?.message||'La sincronización del producto fue rechazada.');
    // Garantía: el RPC sync_product_secure no la recibe; se sincroniza aparte.
    // Si la migración aún no está aplicada, el aviso queda registrado y la
    // garantía local se conserva (el pull no la pisa gracias a warranty_days).
    try {
      const warranty = Number(product.warrantyDays) || 0;
      await supabase.rpc('sync_product_warranty_secure', {
        p_company_id: companyId,
        p_product_id: product.id,
        p_warranty_days: warranty,
      });
    } catch (warrantyError: any) {
      console.warn('[PALMYRA] warranty sync skipped', {
        code: String(warrantyError?.code || ''),
        message: String(warrantyError?.message || warrantyError || ''),
        productId: product.id,
      });
    }
    return true;
  }catch(e:any){
    const code=String(e?.code||'').toUpperCase();
    const message=String(e?.message||e||'Error desconocido al sincronizar producto');
    const hint=String(e?.hint||'');
    const transient =
      !navigator.onLine ||
      code === 'OFFLINE' ||
      code.startsWith('08') ||
      code.startsWith('53') ||
      code === 'PGRST000' ||
      code === 'PGRST001' ||
      code === 'PGRST002' ||
      code === 'PGRST003' ||
      /failed to fetch|network|timeout|timed out|connection/i.test(message) ||
      /permission denied for function plan_entity_limit_ok/i.test(message) ||
      /permission denied for table compensation_settings/i.test(message) ||
      /no unique or exclusion constraint matching the ON CONFLICT specification/i.test(message);
    const diagnostic = new Error(
      `No se pudo guardar el producto en Supabase.${code ? ` [${code}]` : ''} ${message}${hint ? ` · ${hint}` : ''}`
    );
    (diagnostic as any).code = code;
    (diagnostic as any).hint = hint;
    (diagnostic as any).permanent = !transient;
    console.warn('[PALMYRA] product sync failed', { code, message, hint, productId: product.id, transient });
    if(transient){
      if(options?.queueOnTransientFailure !== false){
        await queue('product',product,product.id);
        return false;
      }
      throw diagnostic;
    }
    throw diagnostic;
  }
}

async function resolveVariantId(supabase:any,companyId:string,productId:string,variantLabel?:string){
  if(!variantLabel?.trim())return null;
  const {data,error}=await supabase.from('product_variants').select('id').eq('company_id',companyId).eq('product_id',productId).eq('name',variantLabel.trim()).eq('active',true).maybeSingle();
  if(error)throw error;
  if(!data?.id)throw new Error(`No se encontró la variante activa "${variantLabel.trim()}" para este producto. No se modificó el inventario.`);
  return data.id;
}

export async function applyInventoryAdjustmentToSupabase(params:{operationId:string;productId:string;branchId:string;variantLabel?:string;delta:number;minQuantity?:number;userId?:string;movementType?:string}): Promise<{success:true;conflict:false;data:{quantity:number};error?:string}|{success:false;conflict?:boolean;error:string;data?:never}>{
  try{
    const supabase=await onlineClient();
    const {companyId}=await getActiveTenant();
    const vid=await resolveVariantId(supabase,companyId,params.productId,params.variantLabel);
    const result=await callAdjustInventoryRPC({
      operationId:params.operationId,
      warehouseId:params.branchId,
      productId:params.productId,
      variantId:vid,
      delta:Number(params.delta)||0,
      minQuantity:params.minQuantity,
      notes:params.movementType || 'Ajuste de inventario'
    });
    if(result.success === false){
      if(result.conflict) return {success:false,conflict:true,error:result.error};
      throw new Error(result.error);
    }
    return {success:true,conflict:false,data:{quantity:Number(result.data?.quantity)||0}};
  }catch(e:any){
    await queue('inventory_adjustment',params,params.operationId);
    return {success:false,error:e?.message||'Error de inventario'};
  }
}

export async function reconcileInventoryToSupabase(params:{operationId:string;productId:string;branchId:string;variantLabel?:string;expectedQuantity:number;newQuantity:number;minQuantity?:number;userId?:string}): Promise<{success:true;conflict:false;data:{quantity:number};error?:string}|{success:false;conflict?:boolean;error:string;data?:never}>{
  try{
    const supabase=await onlineClient();
    const {companyId}=await getActiveTenant();
    const vid=await resolveVariantId(supabase,companyId,params.productId,params.variantLabel);
    const delta=Number(params.newQuantity)-Number(params.expectedQuantity);
    const result=await callAdjustInventoryRPC({
      operationId:params.operationId,
      warehouseId:params.branchId,
      productId:params.productId,
      variantId:vid,
      delta,
      expectedQuantity:Number(params.expectedQuantity),
      minQuantity:params.minQuantity,
      notes:'Reconciliación de inventario'
    });
    if(result.success === false){
      if(result.conflict) return {success:false,conflict:true,error:result.error};
      throw new Error(result.error);
    }
    return {success:true,conflict:false,data:{quantity:Number(result.data?.quantity)||0}};
  }catch(e:any){
    await queue('inventory_reconcile',params,params.operationId);
    return {success:false,error:e?.message||'Error de reconciliación'};
  }
}

export async function pushInventoryToSupabase(level:InventoryLevel){
  // Stock balances are intentionally read-only for authenticated clients.
  // All mutations must pass through the company/warehouse-authorized,
  // idempotent RPC rather than a direct PostgREST upsert.
  const operationId = String((level as any).__syncOperationId || crypto.randomUUID());
  const queuedLevel = { ...(level as any), __syncOperationId: operationId };
  try{
    const supabase=await onlineClient();
    const {companyId}=await getActiveTenant();
    const vid=await resolveVariantId(supabase,companyId,level.productId,level.variantLabel);
    const table=vid?'variant_stock_balances':'stock_balances';
    let query=supabase.from(table).select('quantity')
      .eq('company_id',companyId)
      .eq('warehouse_id',level.branchId)
      .eq('product_id',level.productId);
    if(vid) query=query.eq('variant_id',vid);
    const {data:currentRow,error:readError}=await query.maybeSingle();
    if(readError) throw readError;
    const currentQuantity=Math.max(0,Number(currentRow?.quantity)||0);
    const targetQuantity=Math.max(0,Number(level.quantity)||0);
    const result=await callAdjustInventoryRPC({
      operationId,
      companyId,
      warehouseId:level.branchId,
      productId:level.productId,
      variantId:vid,
      delta:targetQuantity-currentQuantity,
      expectedQuantity:currentQuantity,
      minQuantity:Math.max(0,Number((level as any).minQuantity)||0),
      notes:'Sincronización de existencia desde dispositivo'
    });
    if(!result.success) throw Object.assign(new Error(result.error||'No se pudo actualizar la existencia.'),{code:result.errorCode});
    return true;
  }catch(e:any){
    await queue('inventory',queuedLevel,level.productId+'_'+level.branchId+'_'+(level.variantLabel||''));
    return false;
  }
}

export async function pushTransactionToSupabase(tx:Transaction):Promise<boolean>{
  try{const supabase=await onlineClient();const {companyId,authUserId}=await getActiveTenant();const {data,error}=await supabase.rpc('palmyra_record_sale',salePayload(tx,companyId,authUserId));if(error)throw error;if(data?.success===false)throw new Error(data?.message||'La venta fue rechazada.');return true;}
  catch(e:any){await queue('transaction',tx,tx.id);return false;}
}

export { pushCashSessionToSupabase } from './cashMutations';

export async function pushBranchToSupabase(branch:Branch){
  try{
    const supabase=await onlineClient();const {companyId}=await getActiveTenant();const {data:existing,error:ee}=await supabase.from('warehouses').select('code').eq('company_id',companyId).eq('id',branch.id).maybeSingle();if(ee)throw ee;
    let code=existing?.code;
    if(!code){const {count,error:ce}=await supabase.from('warehouses').select('id',{count:'exact',head:true}).eq('company_id',companyId);if(ce)throw ce;code='ALM-'+String((count||0)+1).padStart(2,'0');}
    const {error}=await supabase.from('warehouses').upsert({id:branch.id,company_id:companyId,code,name:branch.name,active:branch.isActive!==false},{onConflict:'id'});if(error)throw error;return true;
  }catch(e:any){
    const errorText = `${e?.code || ''} ${e?.message || ''}`.toLowerCase();
    // A plan limit is an entitlement denial, not an offline/network failure.
    // Never place a rejected warehouse creation into the offline outbox.
    if (/plan_warehouse_limit|plan_warehouses_limit|plan_warehouse_limit_reached/.test(errorText)) {
      return false;
    }
    await queue('branch',branch,branch.id);
    return false;
  }
}
/**
 * Baja lógica de un almacén: `warehouses.active = false` significa «dado de
 * baja / oculto», nunca «inactivo». La fila NO se borra porque ventas, turnos
 * y traslados históricos referencian su id; el pull de la lista operativa la
 * filtra (`pull.ts` → `selectOperationalWarehouseRows`) y las consultas de
 * nombres históricos la conservan.
 *
 * Se comprueba `data` para no informar éxito a una UPDATE que RLS devolvió
 * vacía (almacén de otra empresa o inexistente): ese `true` silencioso era la
 * raíz del aviso «eliminado» sin eliminado real.
 */
export async function deleteBranchFromSupabase(id:string):Promise<boolean>{
  try{
    const supabase=await onlineClient();const {companyId}=await getActiveTenant();
    const {data,error}=await supabase.from('warehouses').update({active:false}).eq('id',id).eq('company_id',companyId).select('id');
    if(error)throw error;
    if(!Array.isArray(data)||data.length===0)return false;
    return true;
  }catch{return false;}
}

export async function pushCategoryToSupabase(category:Category){
  try{const supabase=await onlineClient();const {companyId}=await getActiveTenant();const {error}=await supabase.from('categories').upsert({id:category.id,company_id:companyId,name:category.name,parent_id:null,active:true},{onConflict:'id'});if(error)throw error;return true;}catch(e:any){await queue('category',category,category.id);return false;}
}
export async function deleteCategoryFromSupabase(id:string):Promise<boolean>{try{const supabase=await onlineClient();const {companyId}=await getActiveTenant();const {error}=await supabase.from('categories').update({active:false}).eq('id',id).eq('company_id',companyId);if(error)throw error;return true;}catch{return false;}}

export async function deleteProductFromSupabase(id:string):Promise<boolean>{
  try{
    const supabase=await onlineClient();
    const {companyId}=await getActiveTenant();
    const {data,error}=await supabase.rpc('palmyra_archive_product',{
      p_company_id:companyId,
      p_product_id:id
    });
    if(error)throw error;
    return data?.success === true;
  }catch(error:any){
    console.warn('[PALMYRA] No se pudo archivar el producto en Supabase:', error);
    return false;
  }
}

export async function pushUserToSupabase(user:User){
  try{
    const supabase=await onlineClient();const {companyId}=await getActiveTenant();if(user.role==='admin')return true;
    const warehouses=(user.allowedBranches||[user.branchId]).filter(Boolean) as string[];
    const {data:role,error:roleErr}=await supabase.from('roles').select('id').eq('key','employee').is('company_id',null).maybeSingle();if(roleErr)throw roleErr;if(!role?.id)throw new Error('Rol empleado no disponible');
    let targetWarehouses=warehouses;
    if(!targetWarehouses.length){const {data:w}=await supabase.from('warehouses').select('id').eq('company_id',companyId).eq('active',true).order('created_at').limit(1).maybeSingle();if(w?.id)targetWarehouses=[w.id];}
    if(!targetWarehouses.length)throw new Error('La empresa no tiene almacenes activos.');
    const {data,error}=await supabase.rpc('create_employee_secure',{p_company_id:companyId,p_employee_id:user.id,p_employee_code:(user as any).employeeCode||('EMP-'+user.id.slice(0,6).toUpperCase()),p_full_name:user.name,p_base_salary:Number(user.baseSalary)||0,p_role_id:role.id,p_warehouse_ids:targetWarehouses});if(error)throw error;if(data?.success===false)throw new Error(data?.message||data?.error||'El empleado fue rechazado por Supabase.');return true;
  }catch(e:any){await queue('user',user,user.id);return false;}
}
export async function deleteUserFromSupabase(id:string):Promise<boolean>{
  try{
    const supabase=await onlineClient();
    const {companyId}=await getActiveTenant();
    const {error}=await supabase.from('employees').update({active:false}).eq('id',id).eq('company_id',companyId);
    if(error)throw error;
    return true;
  }catch{
    return false;
  }
}

export async function pushCustomerToSupabase(customer:Customer):Promise<{success:boolean;pending:boolean;error?:string}>{
  try{
    const supabase=await onlineClient();
    const {companyId}=await getActiveTenant();
    const {error}=await supabase.from('customers').upsert({
      id:customer.id,company_id:companyId,name:customer.name,
      phone:customer.phone||null,email:customer.email||null,
      tax_id:customer.taxId||null,active:true
    },{onConflict:'id'});
    if(error) throw error;
    return {success:true,pending:false};
  }catch(e:any){
    const message=String(e?.message||e||'No se pudo guardar el cliente.');
    const offline=typeof navigator!=='undefined' && !navigator.onLine;
    const transportError=offline || /failed to fetch|network|timeout|fetch error|load failed/i.test(message);
    if(transportError){
      await queue('customer',{...customer},customer.id);
      return {success:false,pending:true,error:message};
    }
    return {success:false,pending:false,error:message};
  }
}
export async function deleteCustomerFromSupabase(id:string):Promise<boolean>{try{const supabase=await onlineClient();const {companyId}=await getActiveTenant();const {error}=await supabase.from('customers').update({active:false}).eq('id',id).eq('company_id',companyId);if(error)throw error;return true;}catch{return false;}}

async function deriveTransferVariantOperationId(baseOperationId:string,variantLabel:string,index:number){
  const seed=new TextEncoder().encode(`${baseOperationId}:variant:${index}:${String(variantLabel||'')}`);
  const digest=await crypto.subtle.digest('SHA-256',seed);
  const bytes=new Uint8Array(digest).slice(0,16);
  bytes[6]=(bytes[6]&0x0f)|0x50;
  bytes[8]=(bytes[8]&0x3f)|0x80;
  return Array.from(bytes).map((b,i)=>[4,6,8,10].includes(i)?'-'+b.toString(16).padStart(2,'0'):b.toString(16).padStart(2,'0')).join('');
}

export async function pushInventoryTransferToSupabase(transfer:InventoryTransfer){
  try{
    const supabase=await onlineClient();const {companyId}=await getActiveTenant();
    if(Array.isArray(transfer.variants)&&transfer.variants.length){
      const baseOperationId=String(transfer.operationId||transfer.id);
      for(let index=0;index<transfer.variants.length;index++){
        const v=transfer.variants[index];
        const opId=transfer.variants.length===1?baseOperationId:await deriveTransferVariantOperationId(baseOperationId,v.variantLabel,index);
        const vid=await resolveVariantId(supabase,companyId,transfer.productId,v.variantLabel);
        const {error}=await supabase.rpc('palmyra_transfer_inventory',{p_operation_id:opId,p_company_id:companyId,p_from_warehouse_id:transfer.fromBranchId,p_to_warehouse_id:transfer.toBranchId,p_product_id:transfer.productId,p_variant_id:vid,p_quantity:Number(v.quantity)||0,p_notes:transfer.productName||''});
        if(error)throw error;
      }
      return true;
    }
    const vid=await resolveVariantId(supabase,companyId,transfer.productId,transfer.variantLabel);
    const {error}=await supabase.rpc('palmyra_transfer_inventory',{p_operation_id:transfer.operationId||transfer.id,p_company_id:companyId,p_from_warehouse_id:transfer.fromBranchId,p_to_warehouse_id:transfer.toBranchId,p_product_id:transfer.productId,p_variant_id:vid,p_quantity:Number(transfer.quantity)||0,p_notes:transfer.productName||''});
    if(error)throw error;
    return true;
  }catch(e:any){await queue('transfer',transfer,transfer.id);return false;}
}

export async function pushWarrantyToSupabase(warranty:Warranty){
  try{const supabase=await onlineClient();const {companyId}=await getActiveTenant();const {data:saleItems,error:se}=await supabase.from('sale_items').select('id').eq('sale_id',warranty.transactionId).eq('product_id',warranty.productId).limit(1);if(se)throw se;const {error}=await supabase.from('warranties').upsert({id:warranty.id,company_id:companyId,sale_item_id:saleItems?.[0]?.id||null,code:warranty.id,starts_at:warranty.purchaseDate,expires_at:warranty.expiryDate,status:warranty.status,notes:warranty.productName},{onConflict:'id'});if(error)throw error;return true;}catch(e:any){await queue('warranty',warranty,warranty.id);return false;}
}
export async function pushCurrencyToSupabase(currency:Currency, options?: { queueOnFailure?: boolean }){
  try {
    const supabase = await onlineClient();
    const { companyId, authUserId } = await getActiveTenant();
    const { data: company, error: companyError } = await supabase.from('companies').select('default_currency_code').eq('id', companyId).single();
    if (companyError) throw companyError;
    const baseCode = company?.default_currency_code || 'CUP';
    if (currency.code === baseCode) return true;
    const rate = Number(currency.rateToBase);
    if (!Number.isFinite(rate) || rate <= 0) throw new Error('La tasa de cambio debe ser mayor que 0.');
    const seed = new TextEncoder().encode(`currency-rate:${companyId}:${currency.code}`);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', seed)).slice(0, 16);
    digest[6] = (digest[6] & 0x0f) | 0x50;
    digest[8] = (digest[8] & 0x3f) | 0x80;
    const stableId = Array.from(digest).map((b,i)=>[4,6,8,10].includes(i)?'-'+b.toString(16).padStart(2,'0'):b.toString(16).padStart(2,'0')).join('');
    const { error } = await supabase.from('exchange_rates').upsert({
      id: stableId, company_id: companyId, base_currency: baseCode,
      quote_currency: currency.code, rate, effective_at: new Date().toISOString(), created_by: authUserId || null
    }, {onConflict:'id'});
    if (error) throw error;
    return true;
  } catch (e:any) {
    const code = String(e?.code || '').trim();
    const message = String(e?.message || e || 'Error desconocido al guardar la tasa de cambio');
    const hint = String(e?.hint || '');
    const details = String(e?.details || '');
    const diagnostic = new Error(
      `No se pudo guardar la tasa ${currency.code} en Supabase.${code ? ` [${code}]` : ''} ${message}${details ? ` · ${details}` : ''}${hint ? ` · ${hint}` : ''}`
    );
    (diagnostic as any).code = code;
    (diagnostic as any).hint = hint;
    console.warn('[PALMYRA] currency rate sync failed', { code, message, hint, details, currency: currency.code });
    if (options?.queueOnFailure === false) throw diagnostic;

    const actionId = 'currency-rate:' + currency.code;
    await queue('currency_rate', currency, actionId);
    await setOfflineQueueItemLastError('currency_rate', actionId, diagnostic.message);
    return false;
  }
}

export async function pushReturnToSupabase(item:ReturnItem):Promise<boolean>{
  try{
    const supabase=await onlineClient();const {companyId}=await getActiveTenant();
    if(item.status==='pending' || item.status==='approved'){
      // Legacy DEV-... IDs are not UUIDs. Map them deterministically so retries
      // and the subsequent completion RPC target the same server return.
      const remoteReturnId = item.serverReturnId || await stableOfflineEntityUuid(companyId, 'return', String(item.id || 'legacy-return'));
      const {data,error}=await supabase.rpc('palmyra_create_return',{p_return_id:remoteReturnId,p_company_id:companyId,p_sale_id:(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(item.transactionId || '')) ? item.transactionId : await stableLegacySaleUuid(companyId, String(item.transactionId || 'legacy-sale'))),p_product_id:item.productId,p_quantity:Number(item.quantity)||0,p_reason:item.reason||'',p_amount:Number(item.refundAmount)||0,p_type:item.type||'refund'});
      if(error)throw error;
      return Boolean(data?.success);
    }
    return true;
  }catch(e:any){await queue('return',item,item.id);return false;}
}

// El reembolso monetario es un evento aparte del retorno físico: se registra en
// sales_returns mediante RPC autenticada (montos, medio y egreso asociado).
export async function pushReturnRefundToSupabase(item:ReturnItem):Promise<boolean>{
  const status=item.refundStatus;
  if(!status) return true;
  try{
    await onlineClient();
    const {companyId}=await getActiveTenant();
    const remoteReturnId=item.serverReturnId||await stableOfflineEntityUuid(companyId,'return',String(item.id||'legacy-return'));
    const asUuid=(value?:string)=>value&&UUID_RE.test(value)?value:null;
    const res=await callRecordReturnRefundRPC({
      returnId:remoteReturnId,
      status,
      amount:Number(item.refundAmount)||0,
      currency:item.refundCurrencyCode||null,
      method:item.refundMethod||null,
      bankCardId:asUuid(item.refundBankCardId),
      transactionId:asUuid(item.refundTransactionId),
    });
    if(!res.success)throw new Error(res.error||'No se pudo registrar el reembolso.');
    return true;
  }catch(e:any){
    await queue('return',item,item.id);
    await setOfflineQueueItemLastError('return',item.id,String(e?.message||e||'')).catch(()=>{});
    return false;
  }
}

export async function pushTimeShiftToSupabase(shift:TimeShift){
  try{const supabase=await onlineClient();const {companyId,authUserId}=await getActiveTenant();const employee=await getEmployeeForIdentity(shift.userId);if(!employee)throw new Error('Empleado no encontrado');const {data:loc}=await supabase.from('employee_warehouse_access').select('warehouse_id').eq('employee_id',employee.id).eq('company_id',companyId).eq('is_default',true).maybeSingle();const {error}=await supabase.from('employee_time_shifts').upsert({id:shift.id,company_id:companyId,employee_id:employee.id,warehouse_id:loc?.warehouse_id||null,clock_in:shift.clockIn,clock_out:shift.clockOut||null,notes:shift.notes||null,created_by:authUserId,updated_at:new Date().toISOString()},{onConflict:'id'});if(error)throw error;return true;}catch(e:any){await queue('time_shift',shift,shift.id);return false;}
}

export async function pushQuoteToSupabase(quote:Quote){
  try{const supabase=await onlineClient();const {companyId,authUserId}=await getActiveTenant();const {error}=await supabase.from('quotes').upsert({id:quote.id,company_id:companyId,quote_number:quote.id,customer_id:quote.customerId||null,warehouse_id:quote.branchId,currency_code:quote.currencyCode||'USD',status:quote.status,total:Number(quote.total)||0,valid_until:quote.validUntil||null,notes:quote.notes||null,created_by:authUserId},{onConflict:'id'});if(error)throw error;const {error:de}=await supabase.from('quote_items').delete().eq('quote_id',quote.id);if(de)throw de;if(quote.items?.length){const {error:ie}=await supabase.from('quote_items').insert(quote.items.map(i=>({id:crypto.randomUUID(),quote_id:quote.id,product_id:typeof i.product==='string'?i.product:i.product.id,quantity:Number(i.quantity)||0,unit_price:Number(i.price)||0,discount:0,tax:0,line_total:Number(i.total)||0})));if(ie)throw ie;}return true;}catch(e:any){await queue('quote',quote,quote.id);return false;}
}

export async function deleteQuoteFromSupabase(id:string):Promise<boolean>{
  try{
    const supabase=await onlineClient();
    const {companyId}=await getActiveTenant();
    const {error:itemsError}=await supabase.from('quote_items').delete().eq('quote_id',id);
    if(itemsError)throw itemsError;
    const {error}=await supabase.from('quotes').delete().eq('id',id).eq('company_id',companyId);
    if(error)throw error;
    return true;
  }catch{
    return false;
  }
}


export async function pushBankTransactionToSupabase(tx:BankTransaction){
  try{
    const { callProcessBankTransactionRPC } = await import('./rpc');
    const res=await callProcessBankTransactionRPC({
      id:tx.id,cardId:tx.cardId,type:tx.type,amount:Number(tx.amount)||0,date:tx.date,
      reference:tx.reference,description:tx.description,transactionId:tx.transactionId
    });
    if(!res.success)throw new Error(res.error||'No se pudo registrar el movimiento bancario.');
    return true;
  }catch(e:any){await queue('bank_transaction',tx,tx.id);return false;}
}
export async function deleteBankTransactionFromSupabase(id:string){try{const supabase=await onlineClient();const {companyId}=await getActiveTenant();const {error}=await supabase.from('bank_transactions').delete().eq('id',id).eq('company_id',companyId);if(error)throw error;}catch{}}

export async function pushBankCardToSupabase(card:BankCard){
  try{const supabase=await onlineClient();const {companyId}=await getActiveTenant();const {error}=await supabase.from('bank_accounts').upsert({id:card.id,company_id:companyId,name:card.name||card.bankName||'Cuenta bancaria',bank_name:card.bankName||card.bank||'Banco',last_four:(card.lastFour||card.lastFourDigits||'').slice(-4),currency_code:card.currency||'USD',balance:Number(card.balance)||0,active:card.isActive!==false,updated_at:new Date().toISOString()},{onConflict:'id'});if(error)throw error;return true;}catch(e:any){await queue('bank_card',card,card.id);return false;}
}
export async function setBankCardBalanceToSupabase(cardId:string,expectedBalance:number,newBalance:number):Promise<boolean>{try{const supabase=await onlineClient();const {companyId}=await getActiveTenant();const {data,error}=await supabase.from('bank_accounts').update({balance:Number(newBalance)||0,updated_at:new Date().toISOString()}).eq('id',cardId).eq('company_id',companyId).eq('balance',Number(expectedBalance)||0).select('id');if(error)throw error;return Boolean(data?.length);}catch{return false;}}
// Editar nombre/últimos dígitos/estado no debe escribir el saldo: el llamador
// quita `balance` del payload y antes el upsert lo convertía en 0, borrando el
// saldo real de la cuenta.
export async function updateBankCardMetadataToSupabase(card:BankCard):Promise<boolean>{
  try{
    const supabase=await onlineClient();
    const {companyId}=await getActiveTenant();
    const {data,error}=await supabase.from('bank_accounts').update({
      name:card.name||card.bankName||'Cuenta bancaria',
      bank_name:card.bankName||card.bank||'Banco',
      last_four:(card.lastFour||card.lastFourDigits||'').slice(-4),
      currency_code:card.currency||'USD',
      active:card.isActive!==false,
      updated_at:new Date().toISOString()
    }).eq('id',card.id).eq('company_id',companyId).select('id');
    if(error)throw error;
    // Si la cuenta aún no existe en el servidor, se crea con el saldo completo.
    if(!data?.length) return pushBankCardToSupabase(card);
    return true;
  }catch(e:any){await queue('bank_card',{...card,__metadata_only:true},'bank-metadata:'+card.id);return false;}
}
export async function deleteBankCardFromSupabase(id:string):Promise<boolean>{
  try{
    const supabase=await onlineClient();
    const {companyId}=await getActiveTenant();
    const {error}=await supabase.from('bank_accounts').update({active:false}).eq('id',id).eq('company_id',companyId);
    if(error) throw error;
    return true;
  }catch{
    return false;
  }
}

export async function pushSupplierToSupabase(supplier:Supplier){
  try{const supabase=await onlineClient();const {companyId}=await getActiveTenant();const {error}=await supabase.from('suppliers').upsert({id:supplier.id,company_id:companyId,name:supplier.name,phone:supplier.phone||null,address:supplier.address||null,email:supplier.email||null,rating:Number(supplier.rating)||0,merchandise_type:supplier.typeOfMerchandise||null,active:true},{onConflict:'id'});if(error)throw error;return true;}catch(e:any){await queue('supplier',supplier,supplier.id);return false;}
}
export async function deleteSupplierFromSupabase(id:string):Promise<boolean>{try{const supabase=await onlineClient();const {companyId}=await getActiveTenant();const {error}=await supabase.from('suppliers').delete().eq('id',id).eq('company_id',companyId);if(error)throw error;return true;}catch{return false;}}

export async function pushSupplierOrderToSupabase(order:SupplierOrder){
  try{const supabase=await onlineClient();const {companyId,authUserId}=await getActiveTenant();
    // Los importes de la orden están expresados en la moneda base de la
    // empresa; fijar USD descuadraba compañías cuya base es CUP.
    const { data: company } = await supabase.from('companies').select('default_currency_code').eq('id', companyId).maybeSingle();
    const currencyCode = company?.default_currency_code || 'CUP';
    // La UI usa "pending" para "Pendiente", pero Postgres purchase_status usa
    // "ordered". Nunca enviamos el valor de presentación directamente a la BD.
    const dbStatus = order.status === 'pending' ? 'ordered' : order.status;
    const status = dbStatus === 'draft' || dbStatus === 'ordered' || dbStatus === 'received' || dbStatus === 'cancelled'
      ? dbStatus
      : 'ordered';
    const {error}=await supabase.from('purchase_orders').upsert({
      id:order.id,company_id:companyId,supplier_id:order.supplierId,warehouse_id:order.branchId,status,
      order_number:order.id,currency_code:currencyCode,subtotal:Number(order.total)||0,total:Number(order.total)||0,
      created_by:authUserId,expected_delivery_date:order.expectedDeliveryDate||null,transport_cost:Number(order.transportCost)||0,
      transport_details:order.transportDetails||null
    },{onConflict:'id'});
    if(error)throw error;
    const { error:de } = await supabase.from('purchase_items').delete().eq('purchase_order_id',order.id);
    if(de) throw de;
    if(order.items?.length){
      const {error:ie}=await supabase.from('purchase_items').insert(order.items.map(i=>({
        id:crypto.randomUUID(),purchase_order_id:order.id,product_id:i.productId,quantity:Number(i.quantity)||0,
        unit_cost:Number(i.cost)||0,line_total:(Number(i.quantity)||0)*(Number(i.cost)||0)
      })));
      if(ie)throw ie;
    }
    return true;
  }catch(e:any){await queue('supplier_order',order,order.id);return false;}
}

export async function pushInventoryAuditToSupabase(audit:InventoryAudit){
  try{const supabase=await onlineClient();const {companyId,authUserId}=await getActiveTenant();const {error}=await supabase.from('inventory_audits').upsert({id:audit.id,company_id:companyId,warehouse_id:audit.branchId,status:audit.status==='completed'?'approved':'counting',blind_count:Boolean(audit.blindCount),notes:audit.notes||null,created_by:authUserId,submitted_at:audit.submittedAt||null,reviewed_by:audit.reviewedBy||null,reviewed_at:audit.reviewedAt||null},{onConflict:'id'});if(error)throw error;const {error:de}=await supabase.from('inventory_audit_items').delete().eq('audit_id',audit.id);if(de)throw de;if(audit.items?.length){const {error:ie}=await supabase.from('inventory_audit_items').insert(audit.items.map(i=>({id:crypto.randomUUID(),audit_id:audit.id,product_id:i.productId,expected_quantity:Number(i.expected)||0,counted_quantity:i.counted==null?null:Number(i.counted),difference:Number(i.difference)||0,notes:null})));if(ie)throw ie;}return true;}catch(e:any){await queue('inventory_audit',audit,audit.id);return false;}
}

type PayrollSettlementIdentity = Pick<SalarySettlement, 'sessionId' | 'userId'>;

async function payrollEmployeeExistsOnClient(
  supabase: any,
  companyId: string,
  settlement: PayrollSettlementIdentity
): Promise<boolean> {
  // A cash session can identify an employee independently from the POS login.
  // The company creator/admin is intentionally not required to have an employees row.
  const sessionId = String(settlement.sessionId || '').trim();
  if (sessionId) {
    const { data: session, error: sessionError } = await supabase
      .from('cash_sessions')
      .select('employee_id')
      .eq('id', sessionId)
      .eq('company_id', companyId)
      .maybeSingle();
    if (sessionError) throw sessionError;

    const sessionEmployeeId = String(session?.employee_id || '').trim();
    if (sessionEmployeeId) {
      const { data: sessionEmployee, error: sessionEmployeeError } = await supabase
        .from('employees')
        .select('id')
        .eq('company_id', companyId)
        .eq('id', sessionEmployeeId)
        .maybeSingle();
      if (sessionEmployeeError) throw sessionEmployeeError;
      if (sessionEmployee?.id) return true;
    }
  }

  const identityId = String(settlement.userId || '').trim();
  if (!identityId) return false;

  // Match the database RPC's fallback: employee ID or linked auth user ID.
  const [byEmployeeId, byAuthUserId] = await Promise.all([
    supabase.from('employees').select('id')
      .eq('company_id', companyId).eq('id', identityId).maybeSingle(),
    supabase.from('employees').select('id')
      .eq('company_id', companyId).eq('user_id', identityId).maybeSingle()
  ]);
  if (byEmployeeId.error) throw byEmployeeId.error;
  if (byAuthUserId.error) throw byAuthUserId.error;
  return Boolean(byEmployeeId.data?.id || byAuthUserId.data?.id);
}

/**
 * Returns whether this close belongs to an actual employee record and can
 * therefore produce a payroll item. Admin-only sessions should close normally
 * without manufacturing an employee or blocking the durable offline queue.
 */
export async function hasPayrollEmployeeForSettlement(
  settlement: PayrollSettlementIdentity
): Promise<boolean> {
  const supabase = await onlineClient();
  const { companyId } = await getActiveTenant();
  return payrollEmployeeExistsOnClient(supabase, companyId, settlement);
}

export async function pushSalarySettlementToSupabase(
  settlement: SalarySettlement,
  options: { employeeEligibilityChecked?: boolean } = {}
) {
  try {
    const supabase = await onlineClient();
    const { companyId } = await getActiveTenant();

    if (
      !options.employeeEligibilityChecked &&
      !(await payrollEmployeeExistsOnClient(supabase, companyId, settlement))
    ) {
      // No employee record means this session is admin-owned, not a payroll run.
      return true;
    }

    const { data, error } = await supabase.rpc('palmyra_record_salary_settlement', {
      p_company_id: companyId,
      p_settlement: {
        id: settlement.id,
        sessionId: settlement.sessionId,
        userId: settlement.userId,
        date: settlement.date,
        baseSalary: Number(settlement.baseSalary) || 0,
        commissions: Number(settlement.commissions) || 0,
        discrepancyDeduction: Math.abs(Number(settlement.discrepancyDeduction) || 0),
        total: Math.max(0, Number(settlement.total) || 0),
        status: settlement.status
      }
    });
    if (error) throw error;
    if (data?.success === false) throw new Error(data?.message || data?.error || 'La liquidación salarial fue rechazada.');
    return true;
  } catch (e: any) {
    await queue('salary_settlement', settlement, settlement.id);
    // Preserve real error details for genuine employee payroll sync failures.
    throw e;
  }
}

async function writeCompanySettings(patch:Record<string,any>){
  const supabase=await onlineClient();
  const {companyId}=await getActiveTenant();
  const {data:existing,error:readError}=await supabase.from('company_settings').select('settings').eq('company_id',companyId).maybeSingle();
  if(readError)throw readError;
  const current=existing?.settings && typeof existing.settings==='object' ? existing.settings : {};
  const {error}=await supabase.from('company_settings').upsert({
    company_id:companyId,
    settings:{...current,...patch},
    updated_at:new Date().toISOString()
  },{onConflict:'company_id'});
  if(error)throw error;
}
// Es un read-modify-write sobre UNA fila: dos guardados seguidos (mover rapido el
// selector de caducidad) se cruzaban y la nube se quedaba con el valor anterior,
// que es justo la divergencia entre dispositivos que este cambio queria eliminar.
// La cola deja el ultimo clic como el ultimo write.
let settingsWriteTail:Promise<void>=Promise.resolve();
function queueCompanySettings(patch:Record<string,any>){
  const run=()=>writeCompanySettings(patch);
  const next=settingsWriteTail.then(run,run);
  settingsWriteTail=next.then(()=>undefined,()=>undefined);
  return next;
}
export async function pushReceiptConfigToSupabase(config:ReceiptConfig){try{await queueCompanySettings({receiptConfig:config});return true;}catch(e:any){await queue('receipt_config',config,'global');return false;}}
export async function pushStoreConfigToSupabase(config:StoreConfig&Record<string,any>){try{await queueCompanySettings({storeConfig:config});return true;}catch(e:any){await queue('store_config',config,'global');return false;}}

export async function deleteTransactionFromSupabase(id:string){
  try{const supabase=await onlineClient();const {companyId}=await getActiveTenant();const {error}=await supabase.rpc('palmyra_void_sale',{p_sale_id:id,p_company_id:companyId,p_reason:'Anulación desde PALMYRA'});if(error)throw error;return true;}catch{return false;}
}

// PostgREST corta en 1000 filas y en longitudes de URL acotadas. Sin paginar,
// un histórico grande dejaba hijos huérfanos (sale_items/payments) y el .in()
// con miles de UUID terminaba en error 414. Estas utilidades leen por páginas y
// borran por lotes pequeños respetando company_id en cada llamada.
async function listCompanyIds(supabase:any, table:string, companyId:string):Promise<string[]>{
  const ids:string[]=[];
  for(let from=0;;from+=1000){
    const {data,error}=await supabase.from(table).select('id')
      .eq('company_id',companyId).order('id',{ascending:true}).range(from,from+999);
    if(error) throw error;
    const page=(data||[]).map((row:any)=>String(row.id)).filter(Boolean);
    ids.push(...page);
    if(page.length<1000) break;
  }
  return ids;
}
async function deleteByIdsInBatches(supabase:any, table:string, column:string, ids:string[]){
  for(let i=0;i<ids.length;i+=200){
    const {error}=await supabase.from(table).delete().in(column,ids.slice(i,i+200));
    if(error) throw error;
  }
}

export async function clearSupabaseData(confirmToken?:string):Promise<{success:boolean;failed:string[]}>{
  if(confirmToken!=='ELIMINAR')return {success:false,failed:['Confirma con ELIMINAR.']};
  const failed:string[]=[];try{const supabase=await onlineClient();const {companyId}=await getActiveTenant();
    const saleIds=await listCompanyIds(supabase,'sales',companyId);
    const returnIds=await listCompanyIds(supabase,'sales_returns',companyId);
    if(returnIds.length)await deleteByIdsInBatches(supabase,'sales_return_items','return_id',returnIds);
    if(saleIds.length){await deleteByIdsInBatches(supabase,'sale_items','sale_id',saleIds);await supabase.from('payments').delete().eq('company_id',companyId);await supabase.from('sales').delete().eq('company_id',companyId);}
    await supabase.from('sales_returns').delete().eq('company_id',companyId);
    for(const table of ['cash_movements','cash_sessions','stock_movements','stock_balances','variant_stock_balances','transfers','inventory_audits','quotes','purchase_orders','bank_transactions','bank_accounts','customers','suppliers','employee_time_shifts'])try{const {error}=await supabase.from(table).delete().eq('company_id',companyId);if(error)failed.push(table+': '+error.message);}catch(e:any){failed.push(table+': '+String(e));}
    await supabase.from('employees').update({active:false}).eq('company_id',companyId);
    await supabase.from('warehouses').update({active:false}).eq('company_id',companyId);
    await supabase.from('products').update({status:'archived'}).eq('company_id',companyId);
    return {success:failed.length===0,failed};
  }catch(e:any){return {success:false,failed:[e?.message||String(e)]};}
}

export async function clearSelectedDataFromSupabase(sections:ResetSection[]):Promise<{success:boolean;failed:string[]}>{
  const failed:string[]=[];try{
    const supabase=await onlineClient();const {companyId}=await getActiveTenant();const has=(s:string)=>sections.includes(s as any);
    if(has('inventory')){for(const table of ['stock_movements','stock_balances','variant_stock_balances']){const {error}=await supabase.from(table).delete().eq('company_id',companyId);if(error)failed.push(table+': '+error.message);}}
    if(has('reports')){const ids=await listCompanyIds(supabase,'sales',companyId);if(ids.length)await deleteByIdsInBatches(supabase,'sale_items','sale_id',ids);await supabase.from('payments').delete().eq('company_id',companyId);await supabase.from('sales').delete().eq('company_id',companyId);}
    if(has('catalog')){await supabase.from('products').update({status:'archived'}).eq('company_id',companyId);await supabase.from('categories').update({active:false}).eq('company_id',companyId);}
    if(has('customers'))await supabase.from('customers').update({active:false}).eq('company_id',companyId);
    if(has('suppliers')){const {error}=await supabase.from('suppliers').delete().eq('company_id',companyId);if(error)failed.push('suppliers: '+error.message);}
    if(has('purchases'))await supabase.from('purchase_orders').update({status:'cancelled'}).eq('company_id',companyId);
    if(has('cash'))await supabase.from('cash_sessions').update({status:'cancelled',closed_at:new Date().toISOString()}).eq('company_id',companyId);
    if(has('bank')){await supabase.from('bank_transactions').delete().eq('company_id',companyId);await supabase.from('bank_accounts').update({active:false}).eq('company_id',companyId);}
    if(has('users'))await supabase.from('employees').update({active:false}).eq('company_id',companyId);
    if(has('branches'))await supabase.from('warehouses').update({active:false}).eq('company_id',companyId);
    if(has('quotes')){const {error}=await supabase.from('quotes').delete().eq('company_id',companyId);if(error)failed.push('quotes: '+error.message);}
    return {success:failed.length===0,failed};
  }catch(e:any){return {success:false,failed:[e?.message||String(e)]};}
}

export async function clearHistoryFromSupabase(){return clearSelectedDataFromSupabase(['reports'] as any);}
