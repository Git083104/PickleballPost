import type { ChallengeDoc, ClipMeta, ClipTimings, Ruling, TransferState } from '../types';
import { subscribeTable } from './realtime';
import { requireSupabase } from './supabase';

/**
 * Challenges and clip metadata.
 *
 * Cameras watch the challenges table: a new row with status 'collecting' is the
 * signal to harvest and send. That is the backstop for the direct data-channel
 * `collect` message, so a phone whose peer link is momentarily down still sees
 * the challenge and saves the footage.
 *
 * Clip rows hold METADATA ONLY — position, codec, timestamps, transfer timings.
 * The bytes travel over the data channel or through Storage and are cached in
 * IndexedDB on both ends.
 */

interface ChallengeRow {
  [key: string]: unknown;
  id: string;
  session_code: string;
  created_at_ms: number;
  status: ChallengeDoc['status'];
  court_number: string;
  ruling: Ruling | null;
  notes: string;
  decided_at_ms: number | null;
  seconds_to_decide: number | null;
  angles_expected: number;
  first_clip_ms: number | null;
  all_clips_ms: number | null;
  source: ChallengeDoc['source'];
}

interface ClipRow {
  [key: string]: unknown;
  challenge_id: string;
  camera_id: string;
  session_code: string;
  position: ClipMeta['position'];
  mime_type: string;
  start_wall_clock_ms: number;
  duration_ms: number;
  size_bytes: number;
  transfer_state: TransferState;
  progress_pct: number;
  sync_offset_ms: number;
  error: string | null;
  storage_path: string | null;
  storage_url: string | null;
  timings: ClipTimings | null;
}

function toChallenge(row: ChallengeRow): ChallengeDoc {
  return {
    id: row.id,
    createdAtMs: Number(row.created_at_ms ?? 0),
    status: row.status ?? 'collecting',
    courtNumber: row.court_number ?? '',
    ruling: row.ruling ?? null,
    notes: row.notes ?? '',
    decidedAtMs: row.decided_at_ms ?? null,
    secondsToDecide: row.seconds_to_decide ?? null,
    anglesExpected: Number(row.angles_expected ?? 0),
    firstClipMs: row.first_clip_ms ?? null,
    allClipsMs: row.all_clips_ms ?? null,
    source: row.source ?? 'live',
  };
}

function toClip(row: ClipRow): ClipMeta {
  return {
    cameraId: row.camera_id,
    position: row.position ?? null,
    mimeType: row.mime_type ?? 'video/webm',
    startWallClockMs: Number(row.start_wall_clock_ms ?? 0),
    durationMs: Number(row.duration_ms ?? 0),
    sizeBytes: Number(row.size_bytes ?? 0),
    transferState: row.transfer_state ?? 'pending',
    progressPct: Number(row.progress_pct ?? 0),
    syncOffsetMs: Number(row.sync_offset_ms ?? 0),
    error: row.error ?? null,
    storagePath: row.storage_path ?? null,
    storageUrl: row.storage_url ?? null,
    timings: row.timings ?? null,
  };
}

export function newChallengeId(atMs: number): string {
  // Time-ordered id so the log sorts naturally.
  return `${atMs}-${Math.random().toString(36).slice(2, 7)}`;
}

export async function createChallenge(
  code: string,
  opts: { courtNumber: string; anglesExpected: number; source?: ChallengeDoc['source'] },
): Promise<ChallengeDoc> {
  const createdAtMs = Date.now();
  const id = newChallengeId(createdAtMs);
  const { error } = await requireSupabase().from('challenges').insert({
    id,
    session_code: code,
    created_at_ms: createdAtMs,
    status: 'collecting',
    court_number: opts.courtNumber,
    angles_expected: opts.anglesExpected,
    source: opts.source ?? 'live',
  });
  if (error) throw new Error(error.message);

  return {
    id,
    createdAtMs,
    status: 'collecting',
    courtNumber: opts.courtNumber,
    ruling: null,
    notes: '',
    decidedAtMs: null,
    secondsToDecide: null,
    anglesExpected: opts.anglesExpected,
    firstClipMs: null,
    allClipsMs: null,
    source: opts.source ?? 'live',
  };
}

export async function saveRuling(
  code: string,
  challengeId: string,
  createdAtMs: number,
  ruling: Ruling,
  notes: string,
  courtNumber: string,
): Promise<void> {
  const decidedAtMs = Date.now();
  const { error } = await requireSupabase()
    .from('challenges')
    .update({
      ruling,
      notes,
      court_number: courtNumber,
      decided_at_ms: decidedAtMs,
      seconds_to_decide: Number(((decidedAtMs - createdAtMs) / 1000).toFixed(2)),
      status: 'ruled',
    })
    .eq('id', challengeId)
    .eq('session_code', code);
  if (error) throw new Error(error.message);
}

export async function markChallengeTimings(
  code: string,
  challengeId: string,
  patch: { firstClipMs?: number; allClipsMs?: number; status?: ChallengeDoc['status'] },
): Promise<void> {
  const row: Record<string, unknown> = {};
  if (patch.firstClipMs !== undefined) row.first_clip_ms = patch.firstClipMs;
  if (patch.allClipsMs !== undefined) row.all_clips_ms = patch.allClipsMs;
  if (patch.status !== undefined) row.status = patch.status;
  if (Object.keys(row).length === 0) return;

  const { error } = await requireSupabase()
    .from('challenges')
    .update(row)
    .eq('id', challengeId)
    .eq('session_code', code);
  if (error) throw new Error(error.message);
}

export function subscribeChallenges(
  code: string,
  onChange: (challenges: ChallengeDoc[]) => void,
  onError?: (err: Error) => void,
): () => void {
  return subscribeTable<ChallengeRow, ChallengeDoc>({
    table: 'challenges',
    filterColumn: 'session_code',
    filterValue: code,
    key: (row) => row.id,
    map: toChallenge,
    onChange,
    onError,
    sort: (a, b) => b.createdAtMs - a.createdAtMs,
  });
}

/** Written as a clip arrives, and read back after a reload. */
export async function upsertClipMeta(
  code: string,
  challengeId: string,
  meta: ClipMeta,
): Promise<void> {
  const { error } = await requireSupabase().from('clips').upsert(
    {
      challenge_id: challengeId,
      camera_id: meta.cameraId,
      session_code: code,
      position: meta.position,
      mime_type: meta.mimeType,
      start_wall_clock_ms: meta.startWallClockMs,
      duration_ms: meta.durationMs,
      size_bytes: meta.sizeBytes,
      transfer_state: meta.transferState,
      progress_pct: meta.progressPct,
      sync_offset_ms: meta.syncOffsetMs,
      error: meta.error ?? null,
    },
    { onConflict: 'challenge_id,camera_id' },
  );
  if (error) throw new Error(error.message);
}

const CLIP_COLUMNS: Record<keyof ClipMeta, string> = {
  cameraId: 'camera_id',
  position: 'position',
  mimeType: 'mime_type',
  startWallClockMs: 'start_wall_clock_ms',
  durationMs: 'duration_ms',
  sizeBytes: 'size_bytes',
  transferState: 'transfer_state',
  progressPct: 'progress_pct',
  syncOffsetMs: 'sync_offset_ms',
  error: 'error',
  storagePath: 'storage_path',
  storageUrl: 'storage_url',
  timings: 'timings',
};

/**
 * Merges a partial update into a clip row, creating it if the clip has not been
 * announced yet — which happens when an upload finishes before the bytes have
 * arrived by any other route.
 */
export async function patchClipMeta(
  code: string,
  challengeId: string,
  cameraId: string,
  patch: Partial<ClipMeta>,
): Promise<void> {
  const row: Record<string, unknown> = {
    challenge_id: challengeId,
    camera_id: cameraId,
    session_code: code,
  };
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'cameraId' || value === undefined) continue;
    const column = CLIP_COLUMNS[key as keyof ClipMeta];
    if (column) row[column] = value;
  }

  const { error } = await requireSupabase()
    .from('clips')
    .upsert(row, { onConflict: 'challenge_id,camera_id' });
  if (error) throw new Error(error.message);
}

export function subscribeClips(
  _code: string,
  challengeId: string,
  onChange: (clips: ClipMeta[]) => void,
  onError?: (err: Error) => void,
): () => void {
  return subscribeTable<ClipRow, ClipMeta>({
    table: 'clips',
    filterColumn: 'challenge_id',
    filterValue: challengeId,
    key: (row) => `${row.challenge_id}/${row.camera_id}`,
    map: toClip,
    onChange,
    onError,
  });
}
