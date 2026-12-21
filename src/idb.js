// IndexedDB persistence adapter: one object store holding every record.

export function idbAdapter(name = 'workout') {
  let opening;

  function open() {
    opening ??= new Promise((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('records', { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return opening;
  }

  return {
    async loadAll() {
      const db = await open();
      return new Promise((resolve, reject) => {
        const req = db.transaction('records').objectStore('records').getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    },

    async put(list) {
      const db = await open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction('records', 'readwrite');
        const os = tx.objectStore('records');
        for (const r of list) os.put(r);
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error);
      });
    },
  };
}
