import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  onSnapshot,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import { PRESENCE, type PositionId } from '../config';
import type { CameraDoc, CameraStatus, SessionDoc, TransportMode } from '../types';
import { requireDb } from './firebase';

/**
 * Session + camera roster in Firestore.
 *
 * There is no auth: knowing the 4-character code is the whole entry condition,
 * which is the right trade for a 90-minute tournament pilot and is spelled out
 * in the README and the security rules.
 */

/**
 * Crockford-style base32 without I, L, O, U, 0 and 1 — the characters people
 * misread or mistype when a code is shouted across a court.
 */
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';

export function generateCode(length = 4): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return out;
}

export function normalizeCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .slice(0, 4);
}

export function isValidCode(code: string): boolean {
  return /^[0-9A-Z]{4}$/.test(code);
}

const sessionRef = (code: string) => doc(requireDb(), 'sessions', code);
const camerasRef = (code: string) => collection(requireDb(), 'sessions', code, 'cameras');
export const cameraRef = (code: string, cameraId: string) =>
  doc(requireDb(), 'sessions', code, 'cameras', cameraId);

/** Creates a session, retrying on the (unlikely) code collision. */
export async function createSession(
  courtNumber: string,
  transport: TransportMode = 'peer',
): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const code = generateCode();
    const ref = sessionRef(code);
    const existing = await getDoc(ref);
    if (existing.exists()) continue;
    await setDoc(ref, {
      code,
      courtNumber,
      createdAt: Date.now(),
      createdAtServer: serverTimestamp(),
      active: true,
      transport,
    });
    return code;
  }
  throw new Error('Could not allocate a session code. Try again.');
}

export async function getSession(code: string): Promise<SessionDoc | null> {
  const snap = await getDoc(sessionRef(code));
  if (!snap.exists()) return null;
  const d = snap.data();
  return {
    code,
    courtNumber: String(d.courtNumber ?? ''),
    createdAt: Number(d.createdAt ?? Date.now()),
    active: Boolean(d.active ?? true),
    transport: (d.transport as TransportMode) ?? 'peer',
  };
}

export function subscribeSession(
  code: string,
  onChange: (session: SessionDoc | null) => void,
  onError?: (err: Error) => void,
): () => void {
  return onSnapshot(
    sessionRef(code),
    (snap) => {
      if (!snap.exists()) {
        onChange(null);
        return;
      }
      const d = snap.data();
      onChange({
        code,
        courtNumber: String(d.courtNumber ?? ''),
        createdAt: Number(d.createdAt ?? Date.now()),
        active: Boolean(d.active ?? true),
        transport: (d.transport as TransportMode) ?? 'peer',
      });
    },
    (err) => onError?.(err),
  );
}

export async function setCourtNumber(code: string, courtNumber: string): Promise<void> {
  await updateDoc(sessionRef(code), { courtNumber });
}

export async function setTransport(code: string, transport: TransportMode): Promise<void> {
  await updateDoc(sessionRef(code), { transport });
}

export async function closeSession(code: string): Promise<void> {
  await updateDoc(sessionRef(code), { active: false });
}

export function newCameraId(): string {
  return `cam-${generateCode(6).toLowerCase()}`;
}

export async function joinAsCamera(
  code: string,
  cameraId: string,
  position: PositionId,
): Promise<void> {
  await setDoc(
    cameraRef(code, cameraId),
    {
      id: cameraId,
      position,
      status: 'joining' satisfies CameraStatus,
      lastHeartbeat: Date.now(),
      joinedAt: Date.now(),
      userAgent: navigator.userAgent.slice(0, 180),
      mimeType: null,
      batteryPct: null,
      charging: null,
      clockOffsetMs: null,
      rtcState: 'unknown',
      resolution: null,
      frameRate: null,
      lastError: null,
    },
    { merge: true },
  );
}

export async function updateCamera(
  code: string,
  cameraId: string,
  patch: Partial<Omit<CameraDoc, 'id'>> & { lastHeartbeat?: number },
): Promise<void> {
  await updateDoc(cameraRef(code, cameraId), { ...patch });
}

export async function leaveCamera(code: string, cameraId: string): Promise<void> {
  await deleteDoc(cameraRef(code, cameraId)).catch(() => undefined);
}

function toCameraDoc(id: string, d: Record<string, unknown>): CameraDoc {
  return {
    id,
    position: (d.position as PositionId | null) ?? null,
    status: (d.status as CameraStatus) ?? 'joining',
    lastHeartbeat: Number(d.lastHeartbeat ?? 0),
    mimeType: (d.mimeType as string | null) ?? null,
    batteryPct: d.batteryPct === null || d.batteryPct === undefined ? null : Number(d.batteryPct),
    charging: d.charging === null || d.charging === undefined ? null : Boolean(d.charging),
    clockOffsetMs:
      d.clockOffsetMs === null || d.clockOffsetMs === undefined ? null : Number(d.clockOffsetMs),
    rtcState: (d.rtcState as CameraDoc['rtcState']) ?? 'unknown',
    resolution: (d.resolution as string | null) ?? null,
    frameRate: d.frameRate === null || d.frameRate === undefined ? null : Number(d.frameRate),
    userAgent: (d.userAgent as string | null) ?? null,
    lastError: (d.lastError as string | null) ?? null,
  };
}

export function subscribeCameras(
  code: string,
  onChange: (cameras: CameraDoc[]) => void,
  onError?: (err: Error) => void,
): () => void {
  return onSnapshot(
    camerasRef(code),
    (snap) => onChange(snap.docs.map((d) => toCameraDoc(d.id, d.data()))),
    (err) => onError?.(err),
  );
}

/**
 * A camera is only "live" if it has written a heartbeat recently. Without this
 * a phone that walked out of range would sit in the roster looking healthy.
 */
export function isStale(camera: CameraDoc, now = Date.now()): boolean {
  return now - camera.lastHeartbeat > PRESENCE.staleMs;
}

export function effectiveStatus(camera: CameraDoc, now = Date.now()): CameraStatus {
  if (isStale(camera, now)) return 'disconnected';
  return camera.status;
}
