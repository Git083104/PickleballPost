import type { ClipMeta } from '../types';

/**
 * IndexedDB cache for clip bytes.
 *
 * Both roles use it:
 *  - camera: keeps every harvested clip so a failed transfer can be re-sent or
 *    saved to the phone's Files app by hand;
 *  - referee: keeps every received clip so reloading the browser mid-match
 *    recovers the replay instead of losing it.
 *
 * Clip bytes are never stored in the database, so this is the only durable copy.
 */

const DB_NAME = 'replaypost';
const DB_VERSION = 1;
const STORE = 'clips';

export interface StoredClip {
  /** `${challengeId}/${cameraId}` */
  key: string;
  challengeId: string;
  cameraId: string;
  blob: Blob;
  meta: ClipMeta;
  savedAt: number;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      resolve(null);
      return;
    }
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      resolve(null);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'key' });
        store.createIndex('byChallenge', 'challengeId');
        store.createIndex('bySavedAt', 'savedAt');
      }
    };
    req.onsuccess = () => resolve(req.result);
    // Private browsing / blocked storage: degrade to in-memory only.
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
  return dbPromise;
}

function tx<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
  return openDb().then(
    (db) =>
      new Promise<T | null>((resolve) => {
        if (!db) {
          resolve(null);
          return;
        }
        try {
          const t = db.transaction(STORE, mode);
          const req = fn(t.objectStore(STORE));
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      }),
  );
}

export const clipKey = (challengeId: string, cameraId: string) => `${challengeId}/${cameraId}`;

export async function putClip(
  challengeId: string,
  cameraId: string,
  blob: Blob,
  meta: ClipMeta,
): Promise<void> {
  const record: StoredClip = {
    key: clipKey(challengeId, cameraId),
    challengeId,
    cameraId,
    blob,
    meta,
    savedAt: Date.now(),
  };
  await tx('readwrite', (s) => s.put(record));
}

export async function getClip(challengeId: string, cameraId: string): Promise<StoredClip | null> {
  const r = await tx<StoredClip>('readonly', (s) => s.get(clipKey(challengeId, cameraId)));
  return r ?? null;
}

export async function getClipsForChallenge(challengeId: string): Promise<StoredClip[]> {
  const db = await openDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const req = db
        .transaction(STORE, 'readonly')
        .objectStore(STORE)
        .index('byChallenge')
        .getAll(challengeId);
      req.onsuccess = () => resolve((req.result as StoredClip[]) ?? []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export async function allClips(): Promise<StoredClip[]> {
  const r = await tx<StoredClip[]>('readonly', (s) => s.getAll());
  return r ?? [];
}

export async function deleteChallengeClips(challengeId: string): Promise<void> {
  const clips = await getClipsForChallenge(challengeId);
  await Promise.all(clips.map((c) => tx('readwrite', (s) => s.delete(c.key))));
}

export async function clearAllClips(): Promise<void> {
  await tx('readwrite', (s) => s.clear());
}

/** Rough footprint, for the storage readout on the camera screen. */
export async function usageBytes(): Promise<number> {
  const clips = await allClips();
  return clips.reduce((sum, c) => sum + (c.blob?.size ?? 0), 0);
}

/**
 * Drop the oldest clips until the cache is under `limitBytes`.
 * Called after every write on the camera so a long match cannot fill the phone.
 */
export async function pruneTo(limitBytes: number): Promise<void> {
  const clips = (await allClips()).sort((a, b) => b.savedAt - a.savedAt);
  let total = 0;
  for (const clip of clips) {
    total += clip.blob?.size ?? 0;
    if (total > limitBytes) {
      await tx('readwrite', (s) => s.delete(clip.key));
    }
  }
}

export function fileExtensionFor(mimeType: string): string {
  if (mimeType.includes('mp4')) return 'mp4';
  if (mimeType.includes('webm')) return 'webm';
  if (mimeType.includes('quicktime') || mimeType.includes('mov')) return 'mov';
  return 'bin';
}

/** Hands the clip to the OS so it can be kept when the network failed. */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
