import type { Transaction } from '../types';

const DB_NAME = 'palmyra-transaction-archive';
const DB_VERSION = 1;
const STORE_NAME = 'archived';

let dbPromise: Promise<IDBDatabase> | null = null;

function openArchiveDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('date', 'date', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return dbPromise;
}

function daysAgoIso(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString();
}

export async function archiveOldTransactions(
  transactions: Transaction[],
  daysToKeep: number
): Promise<{ kept: Transaction[]; archived: number }> {
  const cutoff = daysAgoIso(daysToKeep);
  const kept: Transaction[] = [];
  const toArchive: Transaction[] = [];
  for (const tx of transactions) {
    if (tx.date && tx.date < cutoff) {
      toArchive.push(tx);
    } else {
      kept.push(tx);
    }
  }
  if (toArchive.length === 0) return { kept, archived: 0 };
  try {
    const db = await openArchiveDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const item of toArchive) {
        const { date: _date, ...rest } = item;
        store.put({ ...rest, _archiveDate: item.date });
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    return { kept: transactions, archived: 0 };
  }
  return { kept, archived: toArchive.length };
}

export async function getArchivedTransactions(
  dateRange?: { from: string; to: string }
): Promise<Transaction[]> {
  try {
    const db = await openArchiveDb();
    return new Promise<Transaction[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.getAll();
      request.onsuccess = () => {
        let results = (request.result || []).map((item: any) => {
          const { _archiveDate, ...rest } = item;
          return { ...rest, date: _archiveDate || rest.date } as Transaction;
        });
        if (dateRange) {
          results = results.filter(
            (tx: Transaction) => tx.date >= dateRange.from && tx.date <= dateRange.to
          );
        }
        resolve(results);
      };
      request.onerror = () => reject(request.error);
    });
  } catch {
    return [];
  }
}

export async function getArchivedTransactionCount(): Promise<number> {
  try {
    const db = await openArchiveDb();
    return new Promise<number>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.count();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } catch {
    return 0;
  }
}
