import { BUFFER, CAPTURE_LADDER, MIME_CANDIDATES, VIDEO_BITS_PER_SECOND } from '../config';

/**
 * ROLLING BUFFER
 * ==============
 * We need, at any instant, a *playable* file containing the last several seconds.
 *
 * The naive approach — one MediaRecorder with `start(1000)` and a ring buffer of
 * timeslice chunks — does not work. Only the first chunk carries the container
 * header (EBML / ftyp+moov). Chunk 7 on its own is not a video file, and dropping
 * early chunks to bound memory destroys the clip you kept.
 *
 * So: two recorders on the same MediaStream, each restarted every `periodMs`,
 * offset by `staggerMs = periodMs / 2`. Each stop() yields a complete, self-contained
 * file. Because the two are half a period out of phase, the older of the two has
 * always been running for at least `periodMs / 2`, so a complete clip of at least
 * that length can always be produced on demand.
 *
 *   t:      0    4    8   12   16   20   24
 *   A:      [=========16s========]|[========
 *   B:      ....|[========16s=======]|[=====
 *   age(A):  0    4    8   12    0    4    8
 *   age(B):  -    -    0    4    8   12    0
 *   max:     0*   4*   8   12    8   12    8      (* warm-up only)
 *
 * After the 8s warm-up, max(age) is never below 8s. `harvest()` stops both
 * recorders, takes the longer of the two flushed segments, and restarts the pair
 * with the phase relationship preserved.
 */

export interface Segment {
  blob: Blob;
  mimeType: string;
  /** Wall-clock ms (already corrected to the referee's clock) of the first frame. */
  startWallClockMs: number;
  durationMs: number;
}

export interface RecorderCapabilities {
  mimeType: string;
  width: number | null;
  height: number | null;
  frameRate: number | null;
  facingMode: string | null;
}

export class CameraPermissionError extends Error {
  constructor(
    message: string,
    readonly hint: string,
    readonly kind: 'denied' | 'in-use' | 'not-found' | 'insecure' | 'unsupported' | 'unknown',
  ) {
    super(message);
    this.name = 'CameraPermissionError';
  }
}

export function pickMimeType(): string | null {
  if (typeof MediaRecorder === 'undefined') return null;
  for (const candidate of MIME_CANDIDATES) {
    try {
      if (MediaRecorder.isTypeSupported(candidate)) return candidate;
    } catch {
      // isTypeSupported throws on some older WebViews; keep walking.
    }
  }
  return null;
}

function describeGetUserMediaError(err: unknown): CameraPermissionError {
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err);

  if (!window.isSecureContext) {
    return new CameraPermissionError(
      'Camera needs a secure connection',
      'Open this page over HTTPS (the deployed URL), not plain http. On a laptop, http://localhost also works.',
      'insecure',
    );
  }
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return new CameraPermissionError(
        'Camera permission was denied',
        'iPhone: Settings → Safari → Camera → Allow, then reload. Android Chrome: tap the lock icon in the address bar → Permissions → Camera → Allow.',
        'denied',
      );
    case 'NotReadableError':
    case 'TrackStartError':
      return new CameraPermissionError(
        'The camera is busy',
        'Another app or tab is using it. Close your camera app and any other browser tabs on this phone, then tap Retry.',
        'in-use',
      );
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return new CameraPermissionError(
        'No camera found',
        'This device reports no video input. If it is a laptop, check that the lid camera is not disabled.',
        'not-found',
      );
    case 'OverconstrainedError':
      return new CameraPermissionError(
        'Camera cannot meet the requested format',
        'Retrying at a lower resolution usually fixes this.',
        'unsupported',
      );
    default:
      return new CameraPermissionError(
        'Could not start the camera',
        msg || 'Reload the page and try again.',
        'unknown',
      );
  }
}

/**
 * Opens the rear camera at the best format the device will give us, walking down
 * the ladder in `config.CAPTURE_LADDER`.
 *
 * `preferRear` is false in dev on a laptop (there is no environment camera), and
 * we deliberately fall back to *any* camera rather than failing, so the whole
 * pipeline can be exercised at a desk.
 */
export async function openCamera(preferRear = true): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new CameraPermissionError(
      'This browser cannot access cameras',
      'Use Safari on iPhone or Chrome on Android.',
      'unsupported',
    );
  }

  let lastErr: unknown;
  for (const base of CAPTURE_LADDER) {
    const attempts: MediaTrackConstraints[] = preferRear
      ? [
          { ...base, facingMode: { exact: 'environment' } },
          { ...base, facingMode: 'environment' },
          { ...base },
        ]
      : [{ ...base }];

    for (const video of attempts) {
      try {
        return await navigator.mediaDevices.getUserMedia({ video, audio: false });
      } catch (err) {
        lastErr = err;
        const name = err instanceof Error ? err.name : '';
        // A denial or a busy camera will not be fixed by relaxing constraints.
        if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'NotReadableError') {
          throw describeGetUserMediaError(err);
        }
      }
    }
  }
  throw describeGetUserMediaError(lastErr);
}

export function describeStream(stream: MediaStream, mimeType: string): RecorderCapabilities {
  const track = stream.getVideoTracks()[0];
  const s = track?.getSettings() ?? {};
  return {
    mimeType,
    width: s.width ?? null,
    height: s.height ?? null,
    frameRate: s.frameRate ? Math.round(s.frameRate) : null,
    facingMode: s.facingMode ?? null,
  };
}

interface Leg {
  name: 'A' | 'B';
  recorder: MediaRecorder | null;
  startedAt: number;
  parts: Blob[];
  cycleTimer: ReturnType<typeof setTimeout> | null;
  startTimer: ReturnType<typeof setTimeout> | null;
}

export interface StaggeredRecorderOptions {
  stream: MediaStream;
  mimeType: string;
  /**
   * Returns wall-clock ms on the *referee's* clock. Injected so clip timestamps
   * are directly comparable across phones.
   */
  now: () => number;
  onSegment?: (segment: Segment) => void;
  onError?: (err: Error) => void;
}

/**
 * Two MediaRecorders, half a period out of phase, over one MediaStream.
 */
export class StaggeredRecorder {
  private legs: Leg[] = [
    { name: 'A', recorder: null, startedAt: 0, parts: [], cycleTimer: null, startTimer: null },
    { name: 'B', recorder: null, startedAt: 0, parts: [], cycleTimer: null, startTimer: null },
  ];
  /** Most recent finished segments, newest first. */
  private finished: Segment[] = [];
  private running = false;
  private harvesting: ((seg: Segment | null) => void) | null = null;
  private pendingFlush = 0;
  private flushed: Segment[] = [];

  constructor(private readonly opts: StaggeredRecorderOptions) {}

  get isRunning(): boolean {
    return this.running;
  }

  /** Length of the longest clip currently obtainable, in ms. */
  get availableMs(): number {
    const now = this.opts.now();
    const live = Math.max(
      0,
      ...this.legs.filter((l) => l.recorder?.state === 'recording').map((l) => now - l.startedAt),
    );
    const archived = this.finished[0]?.durationMs ?? 0;
    return Math.max(live, archived);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.beginLeg(this.legs[0]!);
    // Leg B joins half a period later, establishing the phase offset.
    this.legs[1]!.startTimer = setTimeout(() => {
      if (this.running) this.beginLeg(this.legs[1]!);
    }, BUFFER.staggerMs);
  }

  stop(): void {
    this.running = false;
    for (const leg of this.legs) {
      if (leg.cycleTimer) clearTimeout(leg.cycleTimer);
      if (leg.startTimer) clearTimeout(leg.startTimer);
      leg.cycleTimer = null;
      leg.startTimer = null;
      if (leg.recorder && leg.recorder.state !== 'inactive') {
        try {
          leg.recorder.stop();
        } catch {
          /* already torn down */
        }
      }
      leg.recorder = null;
    }
  }

  /**
   * Produce the longest complete clip that ends *now*, then resume buffering.
   *
   * Both legs are stopped so both flush a self-contained file; the longer one
   * wins. The pair is then restarted with the stagger re-established, so the
   * next harvest is equally well covered.
   */
  async harvest(): Promise<Segment | null> {
    const active = this.legs.filter((l) => l.recorder?.state === 'recording');

    if (active.length === 0) {
      // Not recording (warm-up or an error) — fall back to the newest archive.
      const fallback = this.finished[0] ?? null;
      if (this.running) this.restartPair();
      return fallback;
    }

    const segment = await new Promise<Segment | null>((resolve) => {
      this.flushed = [];
      this.pendingFlush = active.length;
      this.harvesting = resolve;

      // Safety net: if a recorder never fires onstop, don't hang the challenge.
      const guard = setTimeout(() => {
        if (this.harvesting) {
          const done = this.harvesting;
          this.harvesting = null;
          done(this.bestOf([...this.flushed, ...this.finished]));
        }
      }, 4_000);

      const wrapped = this.harvesting;
      this.harvesting = (seg) => {
        clearTimeout(guard);
        wrapped(seg);
      };

      for (const leg of active) {
        if (leg.cycleTimer) clearTimeout(leg.cycleTimer);
        leg.cycleTimer = null;
        try {
          leg.recorder!.stop();
        } catch {
          this.pendingFlush -= 1;
        }
      }
    });

    if (this.running) this.restartPair();
    return segment;
  }

  /** Archived segments, newest first — backs the "send again" affordance. */
  recentSegments(): Segment[] {
    return [...this.finished];
  }

  private bestOf(candidates: Segment[]): Segment | null {
    let best: Segment | null = null;
    for (const c of candidates) {
      // Prefer the longest; on a tie prefer the one that ends latest.
      if (
        !best ||
        c.durationMs > best.durationMs ||
        (c.durationMs === best.durationMs &&
          c.startWallClockMs + c.durationMs > best.startWallClockMs + best.durationMs)
      ) {
        best = c;
      }
    }
    return best;
  }

  private restartPair(): void {
    this.beginLeg(this.legs[0]!);
    if (this.legs[1]!.startTimer) clearTimeout(this.legs[1]!.startTimer);
    this.legs[1]!.startTimer = setTimeout(() => {
      if (this.running) this.beginLeg(this.legs[1]!);
    }, BUFFER.staggerMs);
  }

  private beginLeg(leg: Leg): void {
    if (!this.running) return;
    if (leg.cycleTimer) clearTimeout(leg.cycleTimer);
    leg.cycleTimer = null;

    if (leg.recorder && leg.recorder.state !== 'inactive') {
      try {
        leg.recorder.stop();
      } catch {
        /* ignore */
      }
    }

    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(this.opts.stream, {
        mimeType: this.opts.mimeType,
        videoBitsPerSecond: VIDEO_BITS_PER_SECOND,
      });
    } catch (err) {
      this.opts.onError?.(
        err instanceof Error ? err : new Error('MediaRecorder could not be created'),
      );
      return;
    }

    leg.recorder = recorder;
    leg.parts = [];
    leg.startedAt = this.opts.now();

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) leg.parts.push(e.data);
    };
    recorder.onerror = (e) => {
      const err = (e as unknown as { error?: Error }).error;
      this.opts.onError?.(err ?? new Error(`Recorder ${leg.name} failed`));
    };
    recorder.onstop = () => {
      const endedAt = this.opts.now();
      const parts = leg.parts;
      leg.parts = [];
      if (parts.length > 0) {
        const segment: Segment = {
          blob: new Blob(parts, { type: this.opts.mimeType }),
          mimeType: this.opts.mimeType,
          startWallClockMs: leg.startedAt,
          durationMs: Math.max(0, endedAt - leg.startedAt),
        };
        this.finished.unshift(segment);
        this.finished = this.finished.slice(0, BUFFER.keepSegments * 2);
        this.opts.onSegment?.(segment);

        if (this.harvesting) this.flushed.push(segment);
      }

      if (this.harvesting) {
        this.pendingFlush -= 1;
        if (this.pendingFlush <= 0) {
          const done = this.harvesting;
          this.harvesting = null;
          done(this.bestOf([...this.flushed, ...this.finished]));
        }
      }
    };

    try {
      // No timeslice: one dataavailable at stop, i.e. one complete file.
      recorder.start();
    } catch (err) {
      this.opts.onError?.(err instanceof Error ? err : new Error('Recorder could not start'));
      return;
    }

    leg.cycleTimer = setTimeout(() => this.beginLeg(leg), BUFFER.periodMs);
  }
}

/**
 * A synthetic camera: an animated canvas captured as a MediaStream.
 *
 * This exists so the entire live pipeline — join, peer link, challenge, harvest,
 * chunked transfer, replay — can be rehearsed on a laptop with no phones, and so
 * a camera device that will not open does not dead-end the whole session. The
 * frame carries a large running clock, which makes any sync error between angles
 * immediately visible in the replay grid.
 */
export function createSimulatedStream(label: string, fps = 30): MediaStream {
  const canvas = document.createElement('canvas');
  canvas.width = 1280;
  canvas.height = 720;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D is unavailable, so the simulated camera cannot run.');

  const started = performance.now();
  let raf = 0;

  const draw = () => {
    raf = requestAnimationFrame(draw);
    const t = (performance.now() - started) / 1000;
    const w = canvas.width;
    const h = canvas.height;

    ctx.fillStyle = '#0a2733';
    ctx.fillRect(0, 0, w, h);

    // Moving bar: an unambiguous motion reference across angles.
    ctx.fillStyle = '#1f6f93';
    const barX = ((t * 260) % (w + 220)) - 220;
    ctx.fillRect(barX, h * 0.55, 220, 140);

    ctx.strokeStyle = 'rgba(255,255,255,0.9)';
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.moveTo(0, h * 0.72);
    ctx.lineTo(w, h * 0.72);
    ctx.stroke();

    ctx.fillStyle = '#c8ff3d';
    ctx.font = 'bold 120px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textBaseline = 'top';
    ctx.fillText(t.toFixed(2), 60, 80);

    ctx.fillStyle = '#cbd5e1';
    ctx.font = 'bold 56px ui-sans-serif, system-ui, sans-serif';
    ctx.fillText(label.toUpperCase(), 60, 230);

    ctx.fillStyle = '#ffb224';
    ctx.font = '32px ui-sans-serif, system-ui, sans-serif';
    ctx.fillText('SIMULATED CAMERA — not real footage', 60, h - 80);
  };
  draw();

  const stream = canvas.captureStream(fps);
  const [track] = stream.getVideoTracks();
  if (track) {
    const originalStop = track.stop.bind(track);
    track.stop = () => {
      cancelAnimationFrame(raf);
      originalStop();
    };
  }
  return stream;
}
