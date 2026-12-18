const DB_NAME = 'palmyra-product-images';
const DB_VERSION = 1;
const STORE_NAME = 'images';

let dbPromise: Promise<IDBDatabase> | null = null;

export function initImageCache(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return dbPromise;
}

function base64DataUrlToBlob(dataUrl: string): Blob {
  const commaIndex = dataUrl.indexOf(',');
  const mimeMatch = dataUrl.substring(0, commaIndex).match(/:(.*?);/);
  const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
  const raw = atob(dataUrl.substring(commaIndex + 1));
  const length = raw.length;
  const uint8 = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    uint8[i] = raw.charCodeAt(i);
  }
  return new Blob([uint8], { type: mime });
}

export async function storeProductImage(productId: string, base64DataUrl: string): Promise<void> {
  try {
    const db = await initImageCache();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(base64DataUrlToBlob(base64DataUrl), productId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // IndexedDB unavailable; silently skip
  }
}

export async function getProductImageUrl(productId: string): Promise<string | null> {
  try {
    const db = await initImageCache();
    return new Promise<string | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const request = tx.objectStore(STORE_NAME).get(productId);
      request.onsuccess = () => {
        const blob = request.result as Blob | undefined;
        if (blob) {
          resolve(URL.createObjectURL(blob));
        } else {
          resolve(null);
        }
      };
      request.onerror = () => reject(request.error);
    });
  } catch {
    return null;
  }
}

export function revokeImageUrl(url: string): void {
  URL.revokeObjectURL(url);
}

export async function migrateProductImagesToIDB(
  products: Array<{ id: string; image?: string }>
): Promise<void> {
  for (const product of products) {
    if (product.image && product.image.startsWith('data:')) {
      await storeProductImage(product.id, product.image);
    }
  }
}
