import {
  deleteObject,
  getDownloadURL,
  listAll,
  ref,
  uploadBytesResumable,
} from 'firebase/storage';
import { STORAGE } from '../config';
import { requireStorage } from './firebase';
import { fileExtensionFor } from './clipStore';

/**
 * CLOUD STORAGE TRANSPORT
 * =======================
 * The alternative to the peer-to-peer route: the phone uploads the clip to
 * Firebase Cloud Storage and the referee downloads it.
 *
 * Trade-off against the data channel, measured rather than assumed:
 *   + works on any network that can reach the internet, so venue Wi-Fi with
 *     client isolation (the one failure mode that kills the peer route) is a
 *     non-issue;
 *   - pays an upload AND a download instead of one LAN hop, so it is usually
 *     slower on a good local network;
 *   - requires the Blaze plan.
 *
 * Nothing here is meant to persist. Objects are deleted as soon as the referee
 * has the bytes, and the bucket should carry a 1-day lifecycle rule as a
 * backstop (see the README).
 */

export function clipObjectPath(
  code: string,
  challengeId: string,
  cameraId: string,
  mimeType: string,
): string {
  return `sessions/${code}/challenges/${challengeId}/${cameraId}.${fileExtensionFor(mimeType)}`;
}

export interface UploadResult {
  storagePath: string;
  downloadUrl: string;
  uploadMs: number;
  bytes: number;
}

/**
 * Uploads one clip. Resumable so a dropped connection mid-upload resumes rather
 * than restarting, which matters on gym Wi-Fi.
 */
export async function uploadClip(
  code: string,
  challengeId: string,
  cameraId: string,
  blob: Blob,
  mimeType: string,
  onProgress?: (pct: number) => void,
  signal?: { aborted: boolean },
): Promise<UploadResult> {
  const storage = requireStorage();
  const storagePath = clipObjectPath(code, challengeId, cameraId, mimeType);
  const objectRef = ref(storage, storagePath);
  const startedAt = performance.now();

  const task = uploadBytesResumable(objectRef, blob, {
    contentType: mimeType,
    // Clips are transient. Tell any cache in the path not to hold on to them.
    cacheControl: 'private, max-age=0, no-store',
  });

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      task.cancel();
      reject(new Error(`Upload timed out after ${STORAGE.uploadTimeoutMs / 1000}s`));
    }, STORAGE.uploadTimeoutMs);

    task.on(
      'state_changed',
      (snap) => {
        if (signal?.aborted) {
          task.cancel();
          return;
        }
        onProgress?.(Math.round((snap.bytesTransferred / Math.max(1, snap.totalBytes)) * 100));
      },
      (err) => {
        clearTimeout(timeout);
        reject(err);
      },
      () => {
        clearTimeout(timeout);
        resolve();
      },
    );
  });

  const uploadMs = performance.now() - startedAt;
  const downloadUrl = await getDownloadURL(objectRef);
  return { storagePath, downloadUrl, uploadMs, bytes: blob.size };
}

export interface DownloadResult {
  blob: Blob;
  downloadMs: number;
}

/** Referee side: pull the object down and time it. */
export async function downloadClip(url: string): Promise<DownloadResult> {
  const startedAt = performance.now();
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`Download failed: HTTP ${res.status}`);
  }
  const blob = await res.blob();
  return { blob, downloadMs: performance.now() - startedAt };
}

/**
 * Deletes one clip object. Called as soon as the referee has the bytes, because
 * none of this is supposed to stick around.
 */
export async function deleteClipObject(storagePath: string): Promise<void> {
  try {
    await deleteObject(ref(requireStorage(), storagePath));
  } catch {
    // Already gone, or the rules refused it. The lifecycle rule is the backstop.
  }
}

/**
 * Deletes everything this session put in the bucket. Wired to a button on the
 * referee screen so a pilot can be cleaned up without opening the console.
 */
export async function purgeSessionObjects(code: string): Promise<number> {
  const storage = requireStorage();
  let removed = 0;

  const walk = async (path: string): Promise<void> => {
    const listing = await listAll(ref(storage, path));
    await Promise.all(
      listing.items.map(async (item) => {
        await deleteObject(item).catch(() => undefined);
        removed += 1;
      }),
    );
    await Promise.all(listing.prefixes.map((prefix) => walk(prefix.fullPath)));
  };

  await walk(`sessions/${code}`);
  return removed;
}
