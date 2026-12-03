// Local persistence: backups in IndexedDB, small settings in localStorage.
const DB_NAME = 'delta-vfd-backup';
const STORE = 'backups';

function openDb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' });
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function tx(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const res = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(res && 'result' in res ? res.result : undefined);
    t.onerror = () => reject(t.error);
  });
}
export const listBackups = async () =>
  ((await tx('readonly', (s) => s.getAll())) || []).sort((a, b) => b.created.localeCompare(a.created));
export const putBackup = (b) => tx('readwrite', (s) => s.put(b));
export const deleteBackup = (id) => tx('readwrite', (s) => s.delete(id));

export async function requestPersist() {
  try { if (navigator.storage?.persist) await navigator.storage.persist(); } catch {}
}

const SKEY = 'dvb-settings';
export function loadSettings() {
  const def = { autoDownload: true, fullScan: false, includeComm: true, skip: null, lastComm: null, lastName: '', addrMaps: {} };
  try { return { ...def, ...JSON.parse(localStorage.getItem(SKEY) || '{}') }; } catch { return def; }
}
export function saveSettings(s) {
  try { localStorage.setItem(SKEY, JSON.stringify(s)); } catch {}
}
