import React from 'react';
import type { CashRegisterSession, Transaction, InventoryTransfer } from '../../types';

export interface SessionRowData {
  session: CashRegisterSession;
  transactions: Transaction[];
  expectedBase: number;
  actualBase: number;
  discrepancy: number;
  status: 'open' | 'closed' | 'cancelled' | 'voided';
}

export interface MovementRowData {
  id: string;
  type: 'income' | 'expense';
  amount: number;
  currencyCode: string;
  concept: string;
  date: string;
  workerName?: string;
}

export interface TransferRowData {
  transfer: InventoryTransfer;
  fromBranchName: string;
  toBranchName: string;
  productName: string;
  quantity: number;
  date: string;
  status: string;
}

export interface DiscrepancyRowData {
  sessionId: string;
  sessionDate: string;
  type: 'shortage' | 'overage';
  amount: number;
  currencyCode: string;
  branchName: string;
  workerName?: string;
}

const shallowEqualProps = (keys: string[]) => (prev: any, next: any): boolean => {
  if (prev === next) return true;
  if (!prev || !next) return false;
  for (const key of keys) {
    if (prev[key] !== next[key]) return false;
  }
  return true;
};

export const SessionRow = React.memo<{ data: SessionRowData; onClick?: () => void }>(
  ({ data, onClick }) => {
    const { session, expectedBase, actualBase, discrepancy, status } = data;
    const isVoided = status === 'voided' || status === 'cancelled';
    return (
      <div
        onClick={onClick}
        className={`p-3 border-b border-gray-100 cursor-pointer hover:bg-gray-50 ${isVoided ? 'opacity-50' : ''}`}
      >
        <div className="flex justify-between items-center">
          <div>
            <span className="font-medium">Turno #{session.turnNumber || '—'}</span>
            <span className="text-xs text-gray-500 ml-2">
              {session.openedAt ? new Date(session.openedAt).toLocaleString('es-DO') : ''}
            </span>
          </div>
          <div className={`text-sm font-semibold ${discrepancy === 0 ? 'text-green-600' : 'text-red-600'}`}>
            {discrepancy === 0 ? 'Cuadra' : `${discrepancy > 0 ? '+' : ''}${discrepancy.toFixed(2)}`}
          </div>
        </div>
        <div className="text-xs text-gray-400 mt-1">
          Esperado: {expectedBase.toFixed(2)} · Real: {actualBase.toFixed(2)}
        </div>
      </div>
    );
  },
  (prev, next) => shallowEqualProps(['data', 'onClick'])(prev, next)
);
SessionRow.displayName = 'SessionRow';

export const MovementRow = React.memo<{ data: MovementRowData }>(
  ({ data }) => {
    const isIncome = data.type === 'income';
    return (
      <div className="p-3 border-b border-gray-100">
        <div className="flex justify-between items-center">
          <div>
            <span className={`text-xs px-1.5 py-0.5 rounded ${isIncome ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'}`}>
              {isIncome ? 'Entrada' : 'Salida'}
            </span>
            <span className="ml-2 text-sm">{data.concept}</span>
          </div>
          <span className={`text-sm font-semibold ${isIncome ? 'text-green-600' : 'text-red-600'}`}>
            {isIncome ? '+' : '-'}{data.amount.toFixed(2)} {data.currencyCode}
          </span>
        </div>
        <div className="text-xs text-gray-400 mt-1">
          {new Date(data.date).toLocaleString('es-DO')}
          {data.workerName ? ` · ${data.workerName}` : ''}
        </div>
      </div>
    );
  },
  (prev, next) => shallowEqualProps(['data'])(prev, next)
);
MovementRow.displayName = 'MovementRow';

export const TransferRow = React.memo<{ data: TransferRowData }>(
  ({ data }) => {
    return (
      <div className="p-3 border-b border-gray-100">
        <div className="flex justify-between items-center">
          <div>
            <span className="font-medium text-sm">{data.productName}</span>
            <span className="text-xs text-gray-500 ml-2">×{data.quantity}</span>
          </div>
          <span className="text-xs text-gray-400">{data.status}</span>
        </div>
        <div className="text-xs text-gray-400 mt-1">
          {data.fromBranchName} → {data.toBranchName} · {new Date(data.date).toLocaleString('es-DO')}
        </div>
      </div>
    );
  },
  (prev, next) => shallowEqualProps(['data'])(prev, next)
);
TransferRow.displayName = 'TransferRow';

export const DiscrepancyRow = React.memo<{ data: DiscrepancyRowData }>(
  ({ data }) => {
    const isShortage = data.type === 'shortage';
    return (
      <div className="p-3 border-b border-gray-100">
        <div className="flex justify-between items-center">
          <div>
            <span className={`text-xs px-1.5 py-0.5 rounded ${isShortage ? 'bg-red-100 text-red-700' : 'bg-green-100 text-green-700'}`}>
              {isShortage ? 'Faltante' : 'Sobrante'}
            </span>
            <span className="ml-2 text-sm">{data.branchName}</span>
          </div>
          <span className={`text-sm font-semibold ${isShortage ? 'text-red-600' : 'text-green-600'}`}>
            {isShortage ? '-' : '+'}{data.amount.toFixed(2)} {data.currencyCode}
          </span>
        </div>
        <div className="text-xs text-gray-400 mt-1">
          {new Date(data.sessionDate).toLocaleString('es-DO')}
          {data.workerName ? ` · ${data.workerName}` : ''}
        </div>
      </div>
    );
  },
  (prev, next) => shallowEqualProps(['data'])(prev, next)
);
DiscrepancyRow.displayName = 'DiscrepancyRow';
