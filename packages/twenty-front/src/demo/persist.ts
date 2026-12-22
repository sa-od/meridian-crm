// Keeps a visitor's changes in their own browser (IndexedDB), so a page refresh does not undo them.
// Only the changes are stored. The shipped base data stays untouched and the changes are laid on top at load.
// If storage is blocked (private window, disabled), everything quietly falls back to memory only.

// Bump when the shipped base data changes, so old saved changes are dropped instead of mismatching.
export const SEED_VERSION = '1';

const DB_NAME = 'showcase-demo';
const STORE = 'kv';

let dbPromise: Promise<IDBDatabase | undefined> | undefined;

const openDb = (): Promise<IDBDatabase | undefined> => {
  dbPromise ??= new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(undefined);
      request.onblocked = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
  return dbPromise;
};

const run = async <T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> => {
  const db = await openDb();
  if (!db) return undefined;
  return new Promise((resolve) => {
    try {
      const request = fn(db.transaction(STORE, mode).objectStore(STORE));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
};

export const readSaved = <T>(key: string) => run<T>('readonly', (s) => s.get(key));
export const writeSaved = (key: string, value: unknown) => run('readwrite', (s) => s.put(value, key));
export const listSavedKeys = async (): Promise<string[]> => ((await run<IDBValidKey[]>('readonly', (s) => s.getAllKeys())) ?? []).map(String);
export const clearSaved = () => run('readwrite', (s) => s.clear());

/** Call once at start. Drops saved changes made against an older base dataset. */
export const checkSeedVersion = async () => {
  const saved = await readSaved<string>('seedVersion');
  if (saved !== undefined && saved !== SEED_VERSION) await clearSaved();
  await writeSaved('seedVersion', SEED_VERSION);
};

/** Wipe every saved change and reload the page, so the demo is back to its original data. */
export const resetDemoData = async () => {
  await clearSaved();
  const url = new URL(window.location.href);
  url.searchParams.delete('reset-demo');
  window.location.replace(url.toString());
};

/** Opening any page with ?reset-demo clears saved changes before the app starts. */
export const handleResetParam = async () => {
  const url = new URL(window.location.href);
  if (!url.searchParams.has('reset-demo')) return;
  await clearSaved();
  url.searchParams.delete('reset-demo');
  window.history.replaceState({}, '', url.toString());
};

export const debounce = (fn: () => void, ms: number) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(fn, ms);
  };
};
