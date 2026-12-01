import { positionLabel, positionRank } from '../config';
import { pickMimeType } from './recorder';
import type { ClipMeta, LoadedClip } from '../types';

/**
 * Synthetic demo footage, rendered in the browser.
 *
 * No bundled video assets and no hardware: each angle is a canvas animation of a
 * ball landing near a baseline, captured with `canvas.captureStream()` +
 * MediaRecorder. The four angles are deliberately given different *start offsets*
 * (0.30s - 0.90s), exactly like four phones whose recorders began at slightly
 * different moments, so the replay viewer's alignment and the per-angle sync
 * nudge are both visibly doing real work.
 *
 * The landing point is the same world event in all four, so when the clips are
 * correctly aligned the ball touches down on the same frame everywhere.
 */

export interface DemoGenerationProgress {
  angleIndex: number;
  angleCount: number;
  label: string;
  phase: 'rendering' | 'encoding' | 'done';
}

const CLIP_SECONDS = 9;
const FPS = 30;

/**
 * Per-angle camera placement + the recorder start offset we simulate.
 * `yaw` rotates the camera around the court; `height` is the mount height in
 * metres (fence or tripod); `dist` is how far back from the centre it sits.
 */
const ANGLES = [
  { position: 'near_baseline', startOffsetMs: 300, yaw: Math.PI, height: 2.0, dist: 11, zoom: 1.0 },
  { position: 'far_baseline', startOffsetMs: 640, yaw: 0, height: 2.2, dist: 11.5, zoom: 1.05 },
  {
    position: 'left_sideline',
    startOffsetMs: 455,
    yaw: -Math.PI / 2,
    height: 1.9,
    dist: 7,
    zoom: 1.1,
  },
  {
    position: 'right_sideline',
    startOffsetMs: 900,
    yaw: Math.PI / 2,
    height: 2.1,
    dist: 7.5,
    zoom: 1.05,
  },
] as const;

/**
 * The disputed event: the ball lands a hair *outside* the baseline.
 * Court coordinates are in metres, origin at the centre of the court.
 * Baseline sits at z = 6.7; the ball lands at z = 6.78, i.e. ~8cm out.
 */
const LANDING = { x: 1.15, z: 6.78, tSeconds: 5.2 };
const BASELINE_Z = 6.7;
/** Drawn radius in metres (~2.5x life size) so the ball reads at 960px wide. */
const BALL_RADIUS_M = 0.1;
const SIDELINE_X = 3.05;

interface Vec2 {
  x: number;
  y: number;
  scale: number;
  visible: boolean;
}

/**
 * Pinhole projection for a camera mounted `height` metres up and `dist` metres
 * back, yawed around the court and pitched down so the centre of the court sits
 * in the middle of the frame.
 *
 * World coordinates are metres, origin at the centre of the court, +z toward
 * the far baseline, +y up.
 */
function makeProjector(
  yaw: number,
  height: number,
  dist: number,
  zoom: number,
  width: number,
  heightPx: number,
) {
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  // Pitch so the ray to the court centre is the optical axis.
  const len = Math.hypot(height, dist);
  const sinP = height / len;
  const cosP = dist / len;
  const focal = 0.62 * zoom * width;

  return (wx: number, wz: number, wy = 0): Vec2 => {
    // Yaw into camera space, then pull the camera back and up.
    const cx = wx * cosY - wz * sinY;
    const z0 = wx * sinY + wz * cosY + dist;
    const y0 = wy - height;

    // Pitch down about the camera's x axis.
    const cy = y0 * cosP + z0 * sinP;
    const cz = -y0 * sinP + z0 * cosP;

    // Behind the lens: clamp instead of collapsing to the origin, so polygons
    // that straddle the camera plane still fill sensibly.
    const depth = Math.max(0.4, cz);
    return {
      x: width / 2 + (focal * cx) / depth,
      y: heightPx / 2 - (focal * cy) / depth,
      scale: focal / depth / width,
      visible: cz >= 0.4,
    };
  };
}

function drawCourt(
  ctx: CanvasRenderingContext2D,
  project: (x: number, z: number, y?: number) => Vec2,
  w: number,
  h: number,
) {
  // Surface
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, '#13445c');
  grad.addColorStop(1, '#0a2733');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  // Surround
  ctx.fillStyle = '#123a2c';
  ctx.beginPath();
  const surround = [
    project(-6, -9.5),
    project(6, -9.5),
    project(6, 9.5),
    project(-6, 9.5),
  ];
  ctx.moveTo(surround[0]!.x, surround[0]!.y);
  for (const p of surround.slice(1)) ctx.lineTo(p.x, p.y);
  ctx.closePath();
  ctx.fill();

  // Playing surface
  ctx.fillStyle = '#1f6f93';
  ctx.beginPath();
  const court = [
    project(-SIDELINE_X, -BASELINE_Z),
    project(SIDELINE_X, -BASELINE_Z),
    project(SIDELINE_X, BASELINE_Z),
    project(-SIDELINE_X, BASELINE_Z),
  ];
  ctx.moveTo(court[0]!.x, court[0]!.y);
  for (const p of court.slice(1)) ctx.lineTo(p.x, p.y);
  ctx.closePath();
  ctx.fill();

  const line = (x1: number, z1: number, x2: number, z2: number, width = 3) => {
    const a = project(x1, z1);
    const b = project(x2, z2);
    ctx.strokeStyle = 'rgba(255,255,255,0.95)';
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  };

  // Baselines, sidelines, kitchen lines, centre service lines.
  line(-SIDELINE_X, BASELINE_Z, SIDELINE_X, BASELINE_Z, 5);
  line(-SIDELINE_X, -BASELINE_Z, SIDELINE_X, -BASELINE_Z, 5);
  line(-SIDELINE_X, -BASELINE_Z, -SIDELINE_X, BASELINE_Z, 4);
  line(SIDELINE_X, -BASELINE_Z, SIDELINE_X, BASELINE_Z, 4);
  line(-SIDELINE_X, 2.13, SIDELINE_X, 2.13, 3);
  line(-SIDELINE_X, -2.13, SIDELINE_X, -2.13, 3);
  line(0, 2.13, 0, BASELINE_Z, 3);
  line(0, -2.13, 0, -BASELINE_Z, 3);

  // Net
  const nl = project(-SIDELINE_X - 0.3, 0);
  const nr = project(SIDELINE_X + 0.3, 0);
  const nlTop = project(-SIDELINE_X - 0.3, 0, 0.91);
  const nrTop = project(SIDELINE_X + 0.3, 0, 0.91);
  ctx.fillStyle = 'rgba(12,20,30,0.55)';
  ctx.beginPath();
  ctx.moveTo(nl.x, nl.y);
  ctx.lineTo(nr.x, nr.y);
  ctx.lineTo(nrTop.x, nrTop.y);
  ctx.lineTo(nlTop.x, nlTop.y);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.8)';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(nlTop.x, nlTop.y);
  ctx.lineTo(nrTop.x, nrTop.y);
  ctx.stroke();
}

/** Ball position at time `t` (seconds into the clip's world timeline). */
function ballAt(t: number): { x: number; z: number; y: number } {
  const dt = t - LANDING.tSeconds;
  // Incoming arc from the far side, landing at LANDING, then a low bounce.
  if (dt <= 0) {
    const u = Math.max(0, 1 + dt / 1.6); // 0 -> 1 over the 1.6s before landing
    const x = -1.9 + (LANDING.x + 1.9) * u;
    const z = -4.4 + (LANDING.z + 4.4) * u;
    const y = Math.max(0.02, 2.5 * Math.sin(Math.PI * u) * (1 - 0.25 * u));
    return { x, z, y };
  }
  const u = Math.min(1, dt / 1.3);
  const x = LANDING.x + 0.75 * u;
  const z = LANDING.z + 1.5 * u;
  const y = Math.max(0.02, 0.95 * Math.sin(Math.PI * Math.min(1, dt / 0.9)));
  return { x, z, y };
}

function drawBall(
  ctx: CanvasRenderingContext2D,
  project: (x: number, z: number, y?: number) => Vec2,
  t: number,
  w: number,
) {
  const { x, z, y } = ballAt(t);

  // Contact shadow on the surface.
  const ground = project(x, z, 0);
  if (ground.visible) {
    const r = Math.max(2, ground.scale * w * BALL_RADIUS_M);
    ctx.fillStyle = `rgba(0,0,0,${0.45 / (1 + y * 3)})`;
    ctx.beginPath();
    ctx.ellipse(ground.x, ground.y, r * 1.5, r * 0.6, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  const p = project(x, z, y);
  if (!p.visible) return;
  const r = Math.max(2.5, p.scale * w * BALL_RADIUS_M);

  ctx.fillStyle = '#e8ff5a';
  ctx.beginPath();
  ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = 'rgba(0,0,0,0.35)';
  ctx.lineWidth = Math.max(1, r * 0.18);
  ctx.stroke();

  // A few holes so it reads as a pickleball.
  ctx.fillStyle = 'rgba(0,0,0,0.3)';
  for (let i = 0; i < 4; i++) {
    const a = t * 7 + (i * Math.PI) / 2;
    ctx.beginPath();
    ctx.arc(p.x + Math.cos(a) * r * 0.45, p.y + Math.sin(a) * r * 0.45, r * 0.14, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawOverlay(
  ctx: CanvasRenderingContext2D,
  label: string,
  t: number,
  w: number,
  h: number,
) {
  ctx.fillStyle = 'rgba(6,10,20,0.72)';
  ctx.fillRect(0, 0, w, 54);
  ctx.fillStyle = '#c8ff3d';
  ctx.font = 'bold 26px ui-sans-serif, system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  ctx.fillText(label.toUpperCase(), 18, 27);

  ctx.fillStyle = '#cbd5e1';
  ctx.font = '22px ui-monospace, SFMono-Regular, Menlo, monospace';
  const stamp = `t+${t.toFixed(2)}s`;
  ctx.fillText(stamp, w - 18 - ctx.measureText(stamp).width, 27);

  ctx.fillStyle = 'rgba(6,10,20,0.6)';
  ctx.fillRect(0, h - 36, w, 36);
  ctx.fillStyle = '#64748b';
  ctx.font = '18px ui-sans-serif, system-ui, sans-serif';
  ctx.fillText('ReplayPost demo footage — synthetic', 18, h - 18);
}

async function renderAngle(
  angle: (typeof ANGLES)[number],
  mimeType: string,
  onProgress?: (p: DemoGenerationProgress) => void,
  index = 0,
): Promise<{ blob: Blob; durationMs: number }> {
  const w = 960;
  const h = 540;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D is unavailable in this browser.');

  const project = makeProjector(angle.yaw, angle.height, angle.dist, angle.zoom, w, h);
  const label = positionLabel(angle.position);

  const stream = canvas.captureStream(FPS);
  const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 2_500_000 });
  const parts: Blob[] = [];
  recorder.ondataavailable = (e) => {
    if (e.data.size > 0) parts.push(e.data);
  };

  const done = new Promise<void>((resolve) => {
    recorder.onstop = () => resolve();
  });

  // Draw one frame before recording so the first encoded frame is not blank.
  drawCourt(ctx, project, w, h);
  drawBall(ctx, project, angle.startOffsetMs / 1000, w);
  drawOverlay(ctx, label, 0, w, h);

  recorder.start();
  const startedAt = performance.now();
  onProgress?.({ angleIndex: index, angleCount: ANGLES.length, label, phase: 'rendering' });

  await new Promise<void>((resolve) => {
    const tick = () => {
      const elapsed = (performance.now() - startedAt) / 1000;
      if (elapsed >= CLIP_SECONDS) {
        resolve();
        return;
      }
      // World time = clip time + this camera's start offset, so all four angles
      // show the same landing at different positions in their own timelines.
      const worldT = elapsed + angle.startOffsetMs / 1000;
      drawCourt(ctx, project, w, h);
      drawBall(ctx, project, worldT, w);
      drawOverlay(ctx, label, elapsed, w, h);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  onProgress?.({ angleIndex: index, angleCount: ANGLES.length, label, phase: 'encoding' });
  const durationMs = performance.now() - startedAt;
  recorder.stop();
  await done;
  stream.getTracks().forEach((t) => t.stop());

  return { blob: new Blob(parts, { type: mimeType }), durationMs };
}

export interface GeneratedDemo {
  clips: { blob: Blob; meta: ClipMeta }[];
  challengeAtMs: number;
}

/**
 * Renders all four angles. Takes roughly `4 x CLIP_SECONDS` of wall time, which
 * is why the result is cached in IndexedDB by the caller.
 */
export async function generateDemoClips(
  onProgress?: (p: DemoGenerationProgress) => void,
): Promise<GeneratedDemo> {
  const mimeType = pickMimeType();
  if (!mimeType) {
    throw new Error(
      'This browser cannot record video (no MediaRecorder support). Use the manual upload option instead.',
    );
  }

  // A plausible "challenge tapped" instant, so the log entry looks real.
  const challengeAtMs = Date.now();
  const clips: { blob: Blob; meta: ClipMeta }[] = [];

  for (let i = 0; i < ANGLES.length; i++) {
    const angle = ANGLES[i]!;
    const { blob, durationMs } = await renderAngle(angle, mimeType, onProgress, i);
    clips.push({
      blob,
      meta: {
        cameraId: `demo-${angle.position}`,
        position: angle.position,
        mimeType,
        // Each angle's first frame sits at a different point on the shared
        // wall clock — that is the whole point of the demo.
        startWallClockMs: challengeAtMs - durationMs + angle.startOffsetMs,
        durationMs,
        sizeBytes: blob.size,
        transferState: 'ready',
        progressPct: 100,
        syncOffsetMs: 0,
      },
    });
  }

  onProgress?.({
    angleIndex: ANGLES.length,
    angleCount: ANGLES.length,
    label: 'done',
    phase: 'done',
  });

  return { clips, challengeAtMs };
}

export const DEMO_CHALLENGE_ID = 'demo-challenge';

export function sortClipsForViewer<T extends { position: string | null }>(clips: T[]): T[] {
  return [...clips].sort(
    (a, b) => positionRank(a.position ?? '') - positionRank(b.position ?? ''),
  );
}

export function toLoadedClip(blob: Blob, meta: ClipMeta): LoadedClip {
  return {
    ...meta,
    url: URL.createObjectURL(blob),
    label: meta.position ? positionLabel(meta.position) : meta.cameraId,
  };
}
