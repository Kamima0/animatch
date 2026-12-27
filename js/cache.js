// Saves AniList's search answers in the browser (IndexedDB), so repeated runs don't ask again.
// If the browser blocks storage, reads return null and the app simply asks AniList.
const CACHE_DB = "animatch";
const CACHE_STORE = "searches";
const CACHE_VERSION = 1; // increase when the fields requested in fetchSearchPages() change
const CACHE_MAX_AGE = CACHE_DAYS * 24 * 60 * 60 * 1000;

let cacheDb = null;

function openCache() {
  cacheDb ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(CACHE_DB, CACHE_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (db.objectStoreNames.contains(CACHE_STORE)) db.deleteObjectStore(CACHE_STORE);
      db.createObjectStore(CACHE_STORE).createIndex("savedAt", "savedAt");
    };
    req.onsuccess = () => {
      deleteExpired(req.result);
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  });
  return cacheDb;
}

function deleteExpired(db) {
  const index = db.transaction(CACHE_STORE, "readwrite").objectStore(CACHE_STORE).index("savedAt");
  index.openCursor(IDBKeyRange.upperBound(Date.now() - CACHE_MAX_AGE)).onsuccess = (e) => {
    const cursor = e.target.result;
    if (!cursor) return;
    cursor.delete();
    cursor.continue();
  };
}

async function readCache(key) {
  try {
    const db = await openCache();
    const entry = await new Promise((resolve, reject) => {
      const req = db.transaction(CACHE_STORE).objectStore(CACHE_STORE).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return entry && Date.now() - entry.savedAt < CACHE_MAX_AGE ? entry.list : null;
  } catch (err) {
    console.warn("Could not read saved answers:", err);
    return null;
  }
}

async function writeCache(key, list) {
  try {
    const db = await openCache();
    db.transaction(CACHE_STORE, "readwrite").objectStore(CACHE_STORE).put({ list, savedAt: Date.now() }, key);
  } catch (err) {
    console.warn("Could not save answers:", err);
  }
}
