import { useMemo } from 'react';
import type { Transaction, Product, CashRegisterSession, User, Branch, Currency, InventoryTransfer, Category } from '../types';

import { filterReportTransactions, summarizeReportSales } from '../modules/reports/utils/reportSalesSummary';

export function getLocalDateYMD(dStr: string | null | undefined): string {
  if (!dStr) return '';
  const d = new Date(dStr);
  if (isNaN(d.getTime())) return '';
  // Reports are operationally dated in Cuba, irrespective of the device
  // timezone. Otherwise two devices viewing the same ticket can place it on
  // different dates (notably near midnight and around DST changes).
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Havana', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(d);
  const part = (type: string) => parts.find(item => item.type === type)?.value || '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

export function useReportsAnalytics(params: {
  transactions: Transaction[];
  products: Product[];
  categories: Category[];
  branches: Branch[];
  users: User[];
  transfers: InventoryTransfer[];
  selectedBranchFilter: string;
  selectedFilterDate: string;
  sessionFilter: 'all' | 'today' | 'yesterday' | 'custom';
  selectedWorkerFilter: string;
  transferFromFilter: string;
  transferToFilter: string;
  transferSearch: string;
}) {
  const {
    transactions, products, categories, branches, users, transfers,
    selectedBranchFilter, selectedFilterDate, sessionFilter, selectedWorkerFilter,
    transferFromFilter, transferToFilter, transferSearch
  } = params;

  const productById = useMemo(() => new Map(products.map(product => [product.id, product])), [products]);
  const categoryById = useMemo(() => new Map(categories.map(category => [category.id, category])), [categories]);
  const branchById = useMemo(() => new Map(branches.map(branch => [branch.id, branch])), [branches]);
  const userById = useMemo(() => new Map(users.map(user => [user.id, user])), [users]);

  const selectedWorker = selectedWorkerFilter !== 'all'
    ? users.find(user => user.id === selectedWorkerFilter)
    : undefined;
  const scopedTransactions = useMemo(() => filterReportTransactions(transactions, {
    branchId: selectedBranchFilter, workerId: selectedWorkerFilter,
    workerAliases: [selectedWorker?.name || '', selectedWorker?.employeeId || ''].filter(Boolean) as string[],
    date: selectedFilterDate, period: sessionFilter,
  }), [transactions, selectedBranchFilter, selectedWorkerFilter, selectedWorker?.name, selectedWorker?.employeeId, selectedFilterDate, sessionFilter]);
  const salesSummary = useMemo(() => summarizeReportSales(scopedTransactions, products), [scopedTransactions, products]);
  const validSalesTransactions = salesSummary.sales;

  const categoryData = useMemo(() => {
    const data: Record<string, number> = {};
    validSalesTransactions.forEach(tx => {
      (tx.items || []).forEach(item => {
        const prodId = typeof item.product === 'string' ? item.product : item.product?.id;
        const prod = prodId ? productById.get(prodId) : undefined;
        const categoryId = prod?.categoryId || (typeof item.product === 'object' ? item.product?.categoryId : '') || 'unclassified';
        const category = categoryById.get(categoryId);
        const categoryName = category?.name || 'Otros';
        // Igual que `reportLineTotal`: el total guardado manda SOLO si es un
        // número finito. Con `||` una línea gratis (total 0) recaía en
        // price×quantity y la categoría mostraba dinero que no se cobró.
        const storedTotal = Number(item.total);
        const lineValue = Number.isFinite(storedTotal)
          ? storedTotal
          : (Number(item.price) || 0) * (Number(item.quantity) || 0);
        data[categoryName] = (data[categoryName] || 0) + lineValue;
      });
    });
    // Sin tope aquí: el gráfico ya limita su vista («Top Categorías») y los
    // porcentajes deben calcularse sobre TODAS las categorías, no sobre un
    // recorte silencioso que inflaba al 100% las primeras.
    return Object.entries(data)
      .map(([name, value]) => ({ name, value }))
      .sort((a, b) => b.value - a.value);
  }, [validSalesTransactions, productById, categoryById]);

  const hourData = useMemo(() => {
    const data: Record<number, number> = {};
    for (let i = 0; i < 24; i++) data[i] = 0;
    validSalesTransactions.forEach(tx => {
      const hourText = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Havana', hour: 'numeric', hour12: false }).format(new Date(tx.date));
      const hour = Number(hourText) % 24;
      data[hour] += tx.total;
    });
    return Object.entries(data).map(([hour, total]) => ({
      hour: `${hour}:00`,
      total: Math.round(total)
    }));
  }, [validSalesTransactions]);

  const branchData = useMemo(() => {
    const data: Record<string, number> = {};
    branches.forEach(b => data[b.name] = 0);
    validSalesTransactions.forEach(tx => {
      const branch = branchById.get(tx.branchId);
      if (branch) data[branch.name] += tx.total;
    });
    return Object.entries(data).map(([name, total]) => ({ name, total }));
  }, [validSalesTransactions, branches, branchById]);

  const filteredTransfers = useMemo(() => {
    const todayYMD = getLocalDateYMD(new Date().toISOString());
    const yesterdayDate = new Date();
    yesterdayDate.setDate(yesterdayDate.getDate() - 1);
    const yesterdayYMD = getLocalDateYMD(yesterdayDate.toISOString());

    return transfers.filter(t => {
      if (transferFromFilter !== 'all' && t.fromBranchId !== transferFromFilter) return false;
      if (transferToFilter !== 'all' && t.toBranchId !== transferToFilter) return false;
      if (selectedBranchFilter !== 'all' && t.fromBranchId !== selectedBranchFilter && t.toBranchId !== selectedBranchFilter) return false;

      const tDateYMD = getLocalDateYMD(t.date);
      if (selectedFilterDate) {
        if (tDateYMD !== selectedFilterDate) return false;
      } else if (sessionFilter === 'today') {
        if (tDateYMD !== todayYMD) return false;
      } else if (sessionFilter === 'yesterday') {
        if (tDateYMD !== yesterdayYMD) return false;
      }

      if (transferSearch.trim()) {
        const q = transferSearch.toLowerCase();
        const pName = (t.productName || '').toLowerCase();
        const vLabel = (t.variantLabel || '').toLowerCase();
        const fromN = (branchById.get(t.fromBranchId)?.name || t.fromBranchName || '').toLowerCase();
        const toN = (branchById.get(t.toBranchId)?.name || t.toBranchName || '').toLowerCase();
        if (!pName.includes(q) && !vLabel.includes(q) && !fromN.includes(q) && !toN.includes(q) && !t.id.toLowerCase().includes(q)) {
          return false;
        }
      }
      return true;
    }).sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  }, [transfers, transferFromFilter, transferToFilter, selectedBranchFilter, selectedFilterDate, sessionFilter, transferSearch, branchById]);

  const transferStats = useMemo(() => {
    // Un traslado cancelado devolvió la mercancía al origen: no cuenta como
    // unidad movida ni como recepción en destino.
    const effectiveTransfers = filteredTransfers.filter(t => t.status !== 'cancelled');
    const totalCount = filteredTransfers.length;
    const totalUnits = effectiveTransfers.reduce((sum, t) => sum + (t.quantity || 0), 0);

    const originCounts: Record<string, number> = {};
    effectiveTransfers.forEach(t => {
      const name = branchById.get(t.fromBranchId)?.name || t.fromBranchName || 'Origen';
      originCounts[name] = (originCounts[name] || 0) + t.quantity;
    });
    const topOrigin = Object.entries(originCounts).sort((a, b) => b[1] - a[1])[0] || ['Ninguna', 0];

    const destCounts: Record<string, number> = {};
    effectiveTransfers.forEach(t => {
      const name = branchById.get(t.toBranchId)?.name || t.toBranchName || 'Destino';
      destCounts[name] = (destCounts[name] || 0) + t.quantity;
    });
    const topDest = Object.entries(destCounts).sort((a, b) => b[1] - a[1])[0] || ['Ninguna', 0];

    return { totalCount, totalUnits, topOrigin, topDest };
  }, [filteredTransfers, branchById]);

  const filteredTransactions = scopedTransactions;

  return {
    categoryData, hourData, branchData,
    filteredTransfers, transferStats,
    filteredTransactions, salesSummary,
  };
}