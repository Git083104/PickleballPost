import { useCallback, useEffect, useRef, useState } from 'react';
import { PLAYBACK } from '../config';
import type { LoadedClip } from '../types';
import { Button, formatBytes } from './ui';

/**
 * One angle in the replay grid.
 *
 * Owns two things the master clock does not: the zoom/pan transform (so the
 * referee can magnify the line without touching the other angles), and the
 * per-angle sync nudge.
 *
 * Gestures: two-finger pinch and drag-to-pan via pointer events, wheel/trackpad
 * zoom about the cursor. Zoom is a CSS transform on the <video>, so it costs
 * nothing and never disturbs playback.
 */

interface Transform {
  scale: number;
  x: number;
  y: number;
}

const IDENTITY: Transform = { scale: 1, x: 0, y: 0 };

export function VideoAngle({
  clip,
  registerVideo,
  localTime,
  onNudge,
  nudgeStepMs,
  outOfCoverage,
}: {
  clip: LoadedClip;
  registerVideo: (cameraId: string, el: HTMLVideoElement | null) => void;
  localTime: number | null;
  onNudge: (cameraId: string, deltaMs: number) => void;
  nudgeStepMs: number;
  outOfCoverage: boolean;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [t, setT] = useState<Transform>(IDENTITY);
  const [error, setError] = useState<string | null>(null);

  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{
    startDist: number;
    startScale: number;
    startMid: { x: number; y: number };
    startOffset: { x: number; y: number };
  } | null>(null);

  // Keep the picture inside the frame: at scale s the image can move at most
  // (s-1)/2 of the box in each direction before an edge shows.
  const clamp = useCallback((next: Transform): Transform => {
    const box = wrapRef.current?.getBoundingClientRect();
    const scale = Math.min(PLAYBACK.maxZoom, Math.max(PLAYBACK.minZoom, next.scale));
    if (!box || scale <= 1) return { scale, x: 0, y: 0 };
    const maxX = (box.width * (scale - 1)) / 2;
    const maxY = (box.height * (scale - 1)) / 2;
    return {
      scale,
      x: Math.min(maxX, Math.max(-maxX, next.x)),
      y: Math.min(maxY, Math.max(-maxY, next.y)),
    };
  }, []);

  const zoomAbout = useCallback(
    (factor: number, clientX: number, clientY: number) => {
      const box = wrapRef.current?.getBoundingClientRect();
      setT((prev) => {
        const scale = Math.min(
          PLAYBACK.maxZoom,
          Math.max(PLAYBACK.minZoom, prev.scale * factor),
        );
        if (!box) return clamp({ ...prev, scale });
        // Keep the point under the cursor fixed.
        const cx = clientX - box.left - box.width / 2;
        const cy = clientY - box.top - box.height / 2;
        const k = scale / prev.scale;
        return clamp({ scale, x: cx - (cx - prev.x) * k, y: cy - (cy - prev.y) * k });
      });
    },
    [clamp],
  );

  // Non-passive wheel listener so preventDefault actually stops page zoom.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = Math.exp(-e.deltaY * 0.0022);
      zoomAbout(factor, e.clientX, e.clientY);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomAbout]);

  const onPointerDown = (e: React.PointerEvent) => {
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      gesture.current = {
        startDist: Math.hypot(a!.x - b!.x, a!.y - b!.y) || 1,
        startScale: t.scale,
        startMid: { x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2 },
        startOffset: { x: t.x, y: t.y },
      };
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const prev = pointers.current.get(e.pointerId);
    if (!prev) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointers.current.size >= 2 && gesture.current) {
      const [a, b] = [...pointers.current.values()];
      const dist = Math.hypot(a!.x - b!.x, a!.y - b!.y) || 1;
      const g = gesture.current;
      const scale = g.startScale * (dist / g.startDist);
      const mid = { x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2 };
      setT(() =>
        clamp({
          scale,
          x: g.startOffset.x + (mid.x - g.startMid.x),
          y: g.startOffset.y + (mid.y - g.startMid.y),
        }),
      );
      return;
    }

    if (pointers.current.size === 1 && t.scale > 1) {
      const dx = e.clientX - prev.x;
      const dy = e.clientY - prev.y;
      setT((p) => clamp({ ...p, x: p.x + dx, y: p.y + dy }));
    }
  };

  const onPointerUp = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) gesture.current = null;
  };

  const attach = useCallback(
    (el: HTMLVideoElement | null) => {
      videoRef.current = el;
      registerVideo(clip.cameraId, el);
    },
    [clip.cameraId, registerVideo],
  );

  const zoomed = t.scale > 1.01;

  return (
    <div className="flex flex-col overflow-hidden rounded-2xl bg-ink-900 ring-1 ring-inset ring-ink-700/70">
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-bold tracking-wide text-ink-200 uppercase">
            {clip.label}
          </span>
          {outOfCoverage && (
            <span className="rounded-md bg-amber-signal/15 px-1.5 py-0.5 text-[10px] font-bold text-amber-signal uppercase">
              no coverage
            </span>
          )}
        </div>
        <span className="tnum shrink-0 text-xs text-ink-400">
          {localTime === null ? '—' : `${localTime.toFixed(2)}s`}
        </span>
      </div>

      <div
        ref={wrapRef}
        className="gesture-surface relative aspect-video w-full cursor-grab overflow-hidden bg-black active:cursor-grabbing"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={() => setT(IDENTITY)}
      >
        <video
          ref={attach}
          src={clip.url}
          muted
          playsInline
          preload="auto"
          onError={() =>
            setError(
              'This clip will not decode in this browser. It may be an unsupported codec from that phone.',
            )
          }
          className="h-full w-full origin-center object-contain"
          style={{
            transform: `translate3d(${t.x}px, ${t.y}px, 0) scale(${t.scale})`,
            // Dim rather than freeze when the playhead is outside this clip.
            opacity: outOfCoverage ? 0.25 : 1,
            transition: 'opacity 120ms linear',
          }}
        />

        {error && (
          <div className="absolute inset-0 flex items-center justify-center bg-ink-950/85 p-4 text-center text-sm text-red-signal">
            {error}
          </div>
        )}

        {zoomed && (
          <div className="pointer-events-none absolute top-2 right-2 rounded-md bg-ink-950/80 px-2 py-1 text-xs font-bold text-lime-signal">
            {t.scale.toFixed(1)}×
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-ink-700/70 px-3 py-2">
        <div className="flex items-center gap-1">
          <span className="mr-1 text-[10px] font-semibold tracking-wider text-ink-400 uppercase">
            sync
          </span>
          <Button
            size="sm"
            tone="ghost"
            onClick={() => onNudge(clip.cameraId, -nudgeStepMs)}
            ariaLabel={`Nudge ${clip.label} earlier`}
            title="Shift this angle earlier"
          >
            −
          </Button>
          <span className="tnum w-16 text-center text-xs text-ink-200">
            {clip.syncOffsetMs > 0 ? '+' : ''}
            {clip.syncOffsetMs} ms
          </span>
          <Button
            size="sm"
            tone="ghost"
            onClick={() => onNudge(clip.cameraId, nudgeStepMs)}
            ariaLabel={`Nudge ${clip.label} later`}
            title="Shift this angle later"
          >
            +
          </Button>
          {clip.syncOffsetMs !== 0 && (
            <Button
              size="sm"
              tone="ghost"
              onClick={() => onNudge(clip.cameraId, -clip.syncOffsetMs)}
              title="Clear this angle's sync offset"
            >
              0
            </Button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <span className="tnum text-[11px] text-ink-400">
            {(clip.durationMs / 1000).toFixed(1)}s · {formatBytes(clip.sizeBytes)}
          </span>
          {zoomed && (
            <Button size="sm" tone="ghost" onClick={() => setT(IDENTITY)} title="Reset zoom">
              reset
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
