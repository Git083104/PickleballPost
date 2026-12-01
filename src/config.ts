/**
 * Every tunable number in ReplayPost lives here, so field-tuning at a tournament
 * is one file and one redeploy.
 */

/** Rolling-buffer geometry. See `lib/recorder.ts` for why two staggered recorders. */
export const BUFFER = {
  /**
   * How long each recorder runs before it is stopped (producing one complete,
   * independently playable file) and restarted.
   */
  periodMs: 16_000,
  /**
   * Offset between the two recorders. With two recorders at period P and stagger
   * P/2, the older recorder has *always* been running for at least P/2, so the
   * guaranteed length of a complete clip is P/2 = 8s, and the best case is 16s.
   *
   * A 10s period with a 5s stagger would only guarantee 5s, which is why the
   * period here is 16s and not 10s.
   */
  staggerMs: 8_000,
  /** Keep this many finished segments per recorder for "send again". */
  keepSegments: 2,
} as const;

/** Capture + encode settings, strongest first. `lib/recorder.ts` walks this ladder. */
export const CAPTURE_LADDER: MediaTrackConstraints[] = [
  { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60, min: 30 } },
  { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
  { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 60, min: 30 } },
  { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
  {},
];

/**
 * Bitrate cap. Two simultaneous 1080p encodes is a lot of work for a phone, and
 * the clip has to cross a data channel inside the 15s budget. At 3.5Mbps the
 * 16s worst case is ~7MB.
 */
export const VIDEO_BITS_PER_SECOND = 3_500_000;

/** Candidate container/codec pairs, best first. */
export const MIME_CANDIDATES = [
  'video/mp4;codecs=avc1.42E01E', // iOS Safari 17+
  'video/mp4',
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
] as const;

export const TRANSFER = {
  /** SCTP is happiest with modest chunks. */
  chunkBytes: 16 * 1024,
  /** Pause sending above this much buffered, resume on `bufferedamountlow`. */
  highWaterMark: 1 * 1024 * 1024,
  lowWaterMark: 256 * 1024,
  /** Bytes moved by the pre-match connection self-test. */
  probeBytes: 256 * 1024,
  /** Give up on a single clip after this long and mark it failed (resendable). */
  clipTimeoutMs: 45_000,
} as const;

export const PRESENCE = {
  /** Camera writes a heartbeat this often. */
  heartbeatMs: 3_000,
  /** Referee treats a camera with no heartbeat for this long as disconnected. */
  staleMs: 10_000,
} as const;

export const CLOCK = {
  /** NTP-style samples per sync round. */
  samples: 9,
  spacingMs: 60,
  /** Re-sync this often; phone clocks drift and the app runs for hours. */
  resyncMs: 120_000,
} as const;

export const PLAYBACK = {
  speeds: [0.25, 0.5, 1] as const,
  defaultSpeed: 0.5,
  /** Used for frame-stepping when `requestVideoFrameCallback` is unavailable. */
  assumedFps: 30,
  /** Per-angle sync nudge bounds. */
  nudgeLimitMs: 2_000,
  nudgeStepMs: 16,
  minZoom: 1,
  maxZoom: 8,
} as const;

export const STORAGE = {
  /**
   * Clips are deleted as soon as the referee has them. Nothing here is meant to
   * persist: this is a measurement path, not an archive. The bucket lifecycle
   * rule in the README is the backstop if a device dies mid-challenge.
   */
  deleteAfterDownload: true,
  /** Give up on an upload after this long and fall back to the peer route. */
  uploadTimeoutMs: 60_000,
} as const;

/** Decision target the referee UI holds itself to. */
export const TARGET_SECONDS_TO_REPLAY = 15;

export const POSITIONS = [
  { id: 'near_baseline', label: 'Near baseline', short: 'Near BL', group: 'baseline' },
  { id: 'far_baseline', label: 'Far baseline', short: 'Far BL', group: 'baseline' },
  { id: 'left_sideline', label: 'Left sideline', short: 'Left SL', group: 'sideline' },
  { id: 'right_sideline', label: 'Right sideline', short: 'Right SL', group: 'sideline' },
] as const;

export type PositionId = (typeof POSITIONS)[number]['id'];

/** Baselines first, then sidelines — the order a referee wants to look at them. */
export const POSITION_ORDER: PositionId[] = [
  'near_baseline',
  'far_baseline',
  'left_sideline',
  'right_sideline',
];

export function positionLabel(id: string): string {
  return POSITIONS.find((p) => p.id === id)?.label ?? id;
}

export function positionShort(id: string): string {
  return POSITIONS.find((p) => p.id === id)?.short ?? id;
}

export function positionRank(id: string): number {
  const i = POSITION_ORDER.indexOf(id as PositionId);
  return i === -1 ? 99 : i;
}

/** STUN only. No TURN: clips are meant to cross one LAN. See README. */
export const ICE_SERVERS: RTCIceServer[] = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
];
