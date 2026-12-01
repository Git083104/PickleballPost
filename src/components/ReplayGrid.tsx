import { PLAYBACK, positionRank } from '../config';
import { useSyncedPlayback } from '../hooks/useSyncedPlayback';
import type { LoadedClip } from '../types';
import { VideoAngle } from './VideoAngle';
import { Button, Panel } from './ui';

/**
 * The replay viewer: every uploaded angle, driven by one clock.
 * Baselines first, then sidelines — the order a referee wants them.
 */
export function ReplayGrid({
  clips,
  onNudge,
  pendingLabels = [],
}: {
  clips: LoadedClip[];
  onNudge: (cameraId: string, deltaMs: number) => void;
  /** Angles still in flight, shown as placeholders so the grid is not a surprise. */
  pendingLabels?: string[];
}) {
  const ordered = [...clips].sort(
    (a, b) => positionRank(a.position ?? '') - positionRank(b.position ?? ''),
  );
  const pb = useSyncedPlayback(ordered);

  const cols = ordered.length + pendingLabels.length <= 1 ? 1 : 2;

  return (
    <div className="flex flex-col gap-3">
      <Panel>
        <div className="flex flex-col gap-3 p-3">
          {/* Scrub bar across the shared timeline. */}
          <div className="flex items-center gap-3">
            <span className="tnum w-14 shrink-0 text-xs text-ink-400">
              {((pb.masterMs - pb.timeline.startMs) / 1000).toFixed(2)}s
            </span>
            <input
              type="range"
              min={0}
              max={1000}
              value={Math.round(pb.progress * 1000)}
              onChange={(e) => pb.seekFraction(Number(e.target.value) / 1000)}
              aria-label="Scrub replay"
              className="h-2 w-full cursor-pointer appearance-none rounded-full bg-ink-700 accent-lime-signal"
              style={{
                background: `linear-gradient(to right, #c8ff3d ${pb.progress * 100}%, #1d2942 ${pb.progress * 100}%)`,
              }}
            />
            <span className="tnum w-14 shrink-0 text-right text-xs text-ink-400">
              {(pb.timeline.durationMs / 1000).toFixed(2)}s
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              tone="primary"
              size="md"
              onClick={pb.toggle}
              disabled={ordered.length === 0}
              className="min-w-28"
              title="Play or pause every angle together (space)"
            >
              {pb.playing ? '❚❚ Pause' : '▶ Play'}
            </Button>

            <div className="flex items-center gap-1">
              <Button
                tone="neutral"
                size="md"
                onClick={() => pb.stepFrames(-1)}
                disabled={ordered.length === 0}
                title="Step back one frame (left arrow)"
                ariaLabel="Step back one frame"
              >
                ◀|
              </Button>
              <Button
                tone="neutral"
                size="md"
                onClick={() => pb.stepFrames(1)}
                disabled={ordered.length === 0}
                title="Step forward one frame (right arrow)"
                ariaLabel="Step forward one frame"
              >
                |▶
              </Button>
            </div>

            <div
              className="flex items-center gap-1 rounded-xl bg-ink-800 p-1"
              role="group"
              aria-label="Playback speed"
            >
              {PLAYBACK.speeds.map((s) => (
                <Button
                  key={s}
                  size="sm"
                  tone={pb.speed === s ? 'primary' : 'ghost'}
                  pressed={pb.speed === s}
                  onClick={() => pb.setSpeed(s)}
                  className="min-w-14"
                >
                  {s}×
                </Button>
              ))}
            </div>

            <span className="ml-auto text-xs text-ink-400">
              {ordered.length} angle{ordered.length === 1 ? '' : 's'} · {pb.fps} fps · space =
              play, ← → = frame
            </span>
          </div>
        </div>
      </Panel>

      {ordered.length === 0 && pendingLabels.length === 0 ? (
        <Panel>
          <p className="p-8 text-center text-sm text-ink-400">
            No angles yet. Tap CHALLENGE to pull clips from the connected cameras, or add clips by
            hand below.
          </p>
        </Panel>
      ) : (
        <div className={`grid gap-3 ${cols === 1 ? 'grid-cols-1' : 'grid-cols-1 lg:grid-cols-2'}`}>
          {ordered.map((clip) => {
            const local = pb.localTimeFor(clip);
            return (
              <VideoAngle
                key={clip.cameraId}
                clip={clip}
                registerVideo={pb.registerVideo}
                localTime={local}
                outOfCoverage={local === null}
                onNudge={onNudge}
                nudgeStepMs={PLAYBACK.nudgeStepMs}
              />
            );
          })}
          {pendingLabels.map((label) => (
            <div
              key={label}
              className="flex aspect-video items-center justify-center rounded-2xl bg-ink-900 ring-1 ring-inset ring-ink-700/70"
            >
              <div className="text-center">
                <p className="text-sm font-bold tracking-wide text-ink-200 uppercase">{label}</p>
                <p className="mt-1 text-xs text-amber-signal">transferring…</p>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
