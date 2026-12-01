import type { PositionId } from '../config';

/**
 * Wire protocol over the RTCDataChannel between one camera and the referee.
 *
 * Control frames are JSON strings; clip payloads are raw ArrayBuffers that
 * follow a `clip-begin` and are terminated by `clip-end`. Only one clip is in
 * flight per channel at a time, so chunks need no framing header of their own —
 * which keeps the fast path free of per-chunk parsing.
 */

export type CameraToRef =
  | { t: 'hello'; cameraId: string; position: PositionId | null; mimeType: string | null }
  | { t: 'pong'; refSent: number; camRecv: number; camSent: number }
  | {
      t: 'clip-begin';
      challengeId: string;
      cameraId: string;
      position: PositionId | null;
      mimeType: string;
      /** Already corrected to the referee's clock. */
      startWallClockMs: number;
      durationMs: number;
      sizeBytes: number;
    }
  | { t: 'clip-end'; challengeId: string; cameraId: string }
  | { t: 'clip-error'; challengeId: string; cameraId: string; message: string }
  | {
      t: 'status';
      status: string;
      batteryPct: number | null;
      charging: boolean | null;
      resolution: string | null;
      frameRate: number | null;
      bufferedMs: number;
    }
  | { t: 'probe-begin'; sizeBytes: number }
  | { t: 'probe-end' };

export type RefToCamera =
  | { t: 'welcome'; refereeId: string }
  | { t: 'ping'; refSent: number }
  /** Referee-computed clock correction: camera clock + offsetMs = referee clock. */
  | { t: 'clock'; offsetMs: number; rttMs: number }
  | { t: 'collect'; challengeId: string }
  | { t: 'ack'; challengeId: string }
  | { t: 'probe-request'; sizeBytes: number };

export type AnyMessage = CameraToRef | RefToCamera;

export function encode(msg: AnyMessage): string {
  return JSON.stringify(msg);
}

export function decode(data: string): AnyMessage | null {
  try {
    const parsed: unknown = JSON.parse(data);
    if (parsed && typeof parsed === 'object' && 't' in parsed) return parsed as AnyMessage;
  } catch {
    /* not a control frame */
  }
  return null;
}
