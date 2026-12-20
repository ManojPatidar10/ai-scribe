// Recorded audio that has not reached the server yet, kept on this device so that a closed
// page, a dead battery or a lost connection in the middle of a visit does not lose it.
//
// Each part is removed as soon as the server has it. Anything older than a week is thrown
// away, and signing out clears the lot. Every call is safe to make when the browser has
// no IndexedDB: recording must never fail because of this.

const NAME = "physio-outbox";
const STORE = "parts";
const WEEK_MS = 7 * 86_400_000;

let opening = null;

function open() {
  if (opening) return opening;
  opening = new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") return reject(new Error("no indexedDB"));
    const req = indexedDB.open(NAME, 1);
    req.onupgradeneeded = () => {
      const store = req.result.createObjectStore(STORE, { keyPath: ["session", "seq"] });
      store.createIndex("session", "session");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("blocked"));
  });
  opening.catch(() => {
    opening = null;
  });
  return opening;
}

/** Runs `work(store)` in one transaction. Resolves with what `work` returns once the transaction is done. */
async function within(mode, work) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const result = work(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(result?.result ?? result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

const quiet = (promise, fallback) => promise.catch(() => fallback);

export const outbox = {
  /** Keep one recorded part: { seq, start, duration, wav }. */
  put: (session, part) => quiet(within("readwrite", (store) => store.put({ session, seq: part.seq, start: part.start, duration: part.duration, wav: part.wav, at: Date.now() })), null),

  /** The server has this part. */
  remove: (session, seq) => quiet(within("readwrite", (store) => store.delete([session, seq])), null),

  /** The parts of one session that are still here, in order. */
  list: (session) =>
    quiet(
      within("readonly", (store) => store.index("session").getAll(session)).then((rows) => (rows || []).sort((a, b) => a.seq - b.seq)),
      [],
    ),

  /** Everything of one session has reached the server. */
  clear: (session) =>
    quiet(
      within("readwrite", (store) => {
        const walk = store.index("session").openKeyCursor(IDBKeyRange.only(session));
        walk.onsuccess = () => {
          const cursor = walk.result;
          if (!cursor) return;
          store.delete(cursor.primaryKey);
          cursor.continue();
        };
      }),
      null,
    ),

  /** Signing out: no patient's audio stays on the device. */
  clearAll: () => quiet(within("readwrite", (store) => store.clear()), null),

  /** Throws away parts that have sat here for more than a week. */
  tidy: () =>
    quiet(
      within("readwrite", (store) => {
        const walk = store.openCursor();
        walk.onsuccess = () => {
          const cursor = walk.result;
          if (!cursor) return;
          if (!(Date.now() - Number(cursor.value?.at) < WEEK_MS)) cursor.delete();
          cursor.continue();
        };
      }),
      null,
    ),
};
