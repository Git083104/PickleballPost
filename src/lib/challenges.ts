import {
  collection,
  doc,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import type { ChallengeDoc, ClipMeta, Ruling, TransferState } from '../types';
import { requireDb } from './firebase';

/**
 * Challenges live under the session. Cameras watch this collection: a new
 * document with status 'collecting' is the signal to harvest and send.
 *
 * Clip documents hold metadata only — position, codec, timestamps, transfer
 * progress. The bytes travel over the data channel and are cached in
 * IndexedDB on both ends.
 */

const challengesCol = (code: string) => collection(requireDb(), 'sessions', code, 'challenges');
const challengeRef = (code: string, id: string) =>
  doc(requireDb(), 'sessions', code, 'challenges', id);
export const clipRef = (code: string, challengeId: string, cameraId: string) =>
  doc(requireDb(), 'sessions', code, 'challenges', challengeId, 'clips', cameraId);
const clipsCol = (code: string, challengeId: string) =>
  collection(requireDb(), 'sessions', code, 'challenges', challengeId, 'clips');

export function newChallengeId(atMs: number): string {
  // Time-ordered id so the log sorts naturally even without an index.
  return `${atMs}-${Math.random().toString(36).slice(2, 7)}`;
}

export async function createChallenge(
  code: string,
  opts: { courtNumber: string; anglesExpected: number; source?: ChallengeDoc['source'] },
): Promise<ChallengeDoc> {
  const createdAtMs = Date.now();
  const id = newChallengeId(createdAtMs);
  const challenge: ChallengeDoc = {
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
  await setDoc(challengeRef(code, id), { ...challenge, createdAtServer: serverTimestamp() });
  return challenge;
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
  await updateDoc(challengeRef(code, challengeId), {
    ruling,
    notes,
    courtNumber,
    decidedAtMs,
    secondsToDecide: Number(((decidedAtMs - createdAtMs) / 1000).toFixed(2)),
    status: 'ruled',
  });
}

export async function markChallengeTimings(
  code: string,
  challengeId: string,
  patch: { firstClipMs?: number; allClipsMs?: number; status?: ChallengeDoc['status'] },
): Promise<void> {
  await updateDoc(challengeRef(code, challengeId), patch);
}

/** Written by the referee as a clip arrives; also read back after a reload. */
export async function upsertClipMeta(
  code: string,
  challengeId: string,
  meta: ClipMeta,
): Promise<void> {
  await setDoc(clipRef(code, challengeId, meta.cameraId), { ...meta }, { merge: true });
}

export async function patchClipMeta(
  code: string,
  challengeId: string,
  cameraId: string,
  patch: Partial<ClipMeta> & { transferState?: TransferState },
): Promise<void> {
  await setDoc(clipRef(code, challengeId, cameraId), { ...patch, cameraId }, { merge: true });
}

function toChallenge(id: string, d: Record<string, unknown>): ChallengeDoc {
  return {
    id,
    createdAtMs: Number(d.createdAtMs ?? 0),
    status: (d.status as ChallengeDoc['status']) ?? 'collecting',
    courtNumber: String(d.courtNumber ?? ''),
    ruling: (d.ruling as Ruling | null) ?? null,
    notes: String(d.notes ?? ''),
    decidedAtMs: d.decidedAtMs === null || d.decidedAtMs === undefined ? null : Number(d.decidedAtMs),
    secondsToDecide:
      d.secondsToDecide === null || d.secondsToDecide === undefined
        ? null
        : Number(d.secondsToDecide),
    anglesExpected: Number(d.anglesExpected ?? 0),
    firstClipMs: d.firstClipMs === null || d.firstClipMs === undefined ? null : Number(d.firstClipMs),
    allClipsMs: d.allClipsMs === null || d.allClipsMs === undefined ? null : Number(d.allClipsMs),
    source: (d.source as ChallengeDoc['source']) ?? 'live',
  };
}

export function subscribeChallenges(
  code: string,
  onChange: (challenges: ChallengeDoc[]) => void,
  onError?: (err: Error) => void,
): () => void {
  return onSnapshot(
    query(challengesCol(code), orderBy('createdAtMs', 'desc')),
    (snap) => onChange(snap.docs.map((d) => toChallenge(d.id, d.data()))),
    (err) => onError?.(err),
  );
}

function toClipMeta(cameraId: string, d: Record<string, unknown>): ClipMeta {
  return {
    cameraId,
    position: (d.position as ClipMeta['position']) ?? null,
    mimeType: String(d.mimeType ?? 'video/webm'),
    startWallClockMs: Number(d.startWallClockMs ?? 0),
    durationMs: Number(d.durationMs ?? 0),
    sizeBytes: Number(d.sizeBytes ?? 0),
    transferState: (d.transferState as TransferState) ?? 'pending',
    progressPct: Number(d.progressPct ?? 0),
    syncOffsetMs: Number(d.syncOffsetMs ?? 0),
    error: (d.error as string | null) ?? null,
  };
}

export function subscribeClips(
  code: string,
  challengeId: string,
  onChange: (clips: ClipMeta[]) => void,
  onError?: (err: Error) => void,
): () => void {
  return onSnapshot(
    clipsCol(code, challengeId),
    (snap) => onChange(snap.docs.map((d) => toClipMeta(d.id, d.data()))),
    (err) => onError?.(err),
  );
}
