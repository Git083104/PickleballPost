import { STORAGE } from '../config';
import { fileExtensionFor } from './clipStore';
import { CLIP_BUCKET, requireSupabase } from './supabase';

/**
 * SUPABASE STORAGE TRANSPORT
 * ==========================
 * The alternative to the peer-to-peer route: the phone uploads the clip and the
 * referee downloads it.
 *
 * Trade-off against the data channel, measured rather than assumed:
 *   + works on any network that reaches the internet, so venue Wi-Fi with
 *     client isolation — the one failure that kills the peer route — is a
 *     non-issue;
 *   - pays an upload AND a download instead of one LAN hop, so it is usually
 *     slower on a healthy local network.
 *
 * Unlike the Firebase version this needs no paid plan: Storage is on the
 * Supabase free tier. Egress is the thing to watch (5 GB/month), and since
 * clips are deleted on arrival a pilot will not come close.
 *
 * Nothing here persists. Objects are deleted as soon as the referee has the
 * bytes, closing a session purges the rest, and the bucket is private so an
 * object is only reachable through the API with the anon key.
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
 * Uploads one clip and returns a short-lived signed URL for it.
 *
 * Supabase has no resumable browser upload and no progress events on a plain
 * `upload()`, so progress is reported as a start and a finish rather than a
 * smooth bar. The timing — which is what the analysis actually needs — is
 * measured around the whole call and is exact.
 */
export async function uploadClip(
  code: string,
  challengeId: string,
  cameraId: string,
  blob: Blob,
  mimeType: string,
  onProgress?: (pct: number) => void,
): Promise<UploadResult> {
  const supabase = requireSupabase();
  const storagePath = clipObjectPath(code, challengeId, cameraId, mimeType);
  const startedAt = performance.now();

  onProgress?.(1);

  const upload = supabase.storage.from(CLIP_BUCKET).upload(storagePath, blob, {
    contentType: mimeType,
    upsert: true,
    // Clips are transient; nothing in the path should hold on to them.
    cacheControl: 'no-store',
  });

  const timeout = new Promise<never>((_, reject) =>
    setTimeout(
      () => reject(new Error(`Upload timed out after ${STORAGE.uploadTimeoutMs / 1000}s`)),
      STORAGE.uploadTimeoutMs,
    ),
  );

  const { error } = await Promise.race([upload, timeout]);
  if (error) throw new Error(error.message);

  const uploadMs = performance.now() - startedAt;
  onProgress?.(100);

  // The bucket is private, so hand the referee a signed URL rather than making
  // objects world-readable. An hour is far longer than a clip ever lives.
  const { data: signed, error: signError } = await supabase.storage
    .from(CLIP_BUCKET)
    .createSignedUrl(storagePath, 3600);
  if (signError || !signed?.signedUrl) {
    throw new Error(signError?.message ?? 'Could not sign the clip URL');
  }

  return { storagePath, downloadUrl: signed.signedUrl, uploadMs, bytes: blob.size };
}

export interface DownloadResult {
  blob: Blob;
  downloadMs: number;
}

/** Referee side: pull the object down and time it. */
export async function downloadClip(url: string): Promise<DownloadResult> {
  const startedAt = performance.now();
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
  const blob = await res.blob();
  return { blob, downloadMs: performance.now() - startedAt };
}

/**
 * Deletes one clip object, as soon as the referee has the bytes, because none
 * of this is supposed to stick around.
 */
export async function deleteClipObject(storagePath: string): Promise<void> {
  try {
    await requireSupabase().storage.from(CLIP_BUCKET).remove([storagePath]);
  } catch {
    // Already gone, or the policy refused it. Closing the session sweeps up.
  }
}

/**
 * Deletes everything this session put in the bucket. Wired to a button on the
 * referee screen so a pilot can be cleaned up without opening a dashboard.
 */
export async function purgeSessionObjects(code: string): Promise<number> {
  const supabase = requireSupabase();
  const root = `sessions/${code}/challenges`;
  let removed = 0;

  const { data: challenges, error } = await supabase.storage.from(CLIP_BUCKET).list(root);
  if (error) throw new Error(error.message);

  for (const entry of challenges ?? []) {
    const { data: files } = await supabase.storage
      .from(CLIP_BUCKET)
      .list(`${root}/${entry.name}`);
    const paths = (files ?? []).map((f) => `${root}/${entry.name}/${f.name}`);
    if (paths.length === 0) continue;
    const { error: removeError } = await supabase.storage.from(CLIP_BUCKET).remove(paths);
    if (!removeError) removed += paths.length;
  }

  return removed;
}
