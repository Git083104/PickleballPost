import type { PositionId } from './config';

export type Role = 'referee' | 'camera';

export type Ruling = 'IN' | 'OUT' | 'UNCLEAR';

export type CameraStatus =
  | 'joining'
  | 'ready' // permission granted, buffering
  | 'recording'
  | 'sending'
  | 'error'
  | 'disconnected';

export type TransferState = 'pending' | 'sending' | 'ready' | 'failed';

/**
 * How clip bytes get from a phone to the referee.
 *
 *  - `peer`    direct over the WebRTC data channel. No cloud, no billing, but
 *              it dies if the venue's access point isolates clients.
 *  - `storage` phone uploads to Firebase Cloud Storage, referee downloads.
 *              Works through any network that can reach the internet, but it
 *              needs the Blaze plan and pays an upload AND a download.
 *  - `both`    runs both at once and records the timings of each. This is the
 *              measurement mode: it is how you find out which one is actually
 *              faster on a given court.
 */
export type TransportMode = 'peer' | 'storage' | 'both';

export type TransportUsed = 'peer' | 'storage';

/** Per-stage timings for one clip, in ms. This is the upload analysis. */
export interface ClipTimings {
  /** Stopping both recorders and producing a playable file. */
  harvestMs: number | null;
  /** Camera -> referee over the data channel. */
  peerMs: number | null;
  peerError?: string | null;
  /** Camera -> Cloud Storage. */
  uploadMs: number | null;
  uploadError?: string | null;
  /** Cloud Storage -> referee. */
  downloadMs: number | null;
  /** Challenge tap until the clip was playable, by whichever route won. */
  totalMs: number | null;
  /** Which route actually delivered the bytes the referee is watching. */
  wonBy: TransportUsed | null;
}

/** A camera as the referee sees it. Mirrors `sessions/{code}/cameras/{id}`. */
export interface CameraDoc {
  id: string;
  position: PositionId | null;
  status: CameraStatus;
  /** ms since epoch, camera's own clock corrected to the referee's. */
  lastHeartbeat: number;
  mimeType: string | null;
  batteryPct: number | null;
  charging: boolean | null;
  clockOffsetMs: number | null;
  rtcState: RTCPeerConnectionState | 'unknown';
  resolution: string | null;
  frameRate: number | null;
  userAgent: string | null;
  lastError: string | null;
}

export interface SessionDoc {
  code: string;
  courtNumber: string;
  createdAt: number;
  active: boolean;
  /** Set by the referee; every camera in the session follows it. */
  transport: TransportMode;
}

export type ChallengeStatus = 'collecting' | 'ready' | 'ruled';

export interface ChallengeDoc {
  id: string;
  /** Referee-clock ms at the instant CHALLENGE was tapped. */
  createdAtMs: number;
  status: ChallengeStatus;
  courtNumber: string;
  ruling: Ruling | null;
  notes: string;
  /** Referee-clock ms when the ruling was saved. */
  decidedAtMs: number | null;
  secondsToDecide: number | null;
  anglesExpected: number;
  /** ms from the challenge tap until the first / last clip became playable. */
  firstClipMs: number | null;
  allClipsMs: number | null;
  /** Demo and manual-upload challenges are flagged so the log stays honest. */
  source: 'live' | 'manual' | 'demo';
}

/** Per-angle clip metadata. The bytes live in IndexedDB / memory, never Firestore. */
export interface ClipMeta {
  cameraId: string;
  position: PositionId | null;
  mimeType: string;
  /** Referee-clock ms at the first frame of this clip. */
  startWallClockMs: number;
  durationMs: number;
  sizeBytes: number;
  transferState: TransferState;
  progressPct: number;
  /** Manual per-angle correction applied in the viewer, ms. */
  syncOffsetMs: number;
  error?: string | null;
  /** Storage object path, so it can be deleted once the clip is no longer needed. */
  storagePath?: string | null;
  storageUrl?: string | null;
  timings?: ClipTimings | null;
}

/** A clip plus a playable URL, as the viewer consumes it. */
export interface LoadedClip extends ClipMeta {
  url: string;
  label: string;
}
