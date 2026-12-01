import { positionLabel } from '../config';
import { effectiveStatus } from '../lib/session';
import type { CameraDoc } from '../types';
import { StatusLight } from './StatusLight';
import { Button, Panel } from './ui';

/**
 * The roster. What the referee checks before the first serve: are all the
 * phones alive, recording, and actually reachable by a direct link?
 *
 * "In roster" and "link open" are different things and are shown separately on
 * purpose: a phone can be present on the Realtime channel while the
 * peer-to-peer path is blocked by the venue's access point, which is the one
 * failure that stops clips arriving.
 *
 * Presence membership is the liveness signal, so a camera listed here is on the
 * court right now — there is no heartbeat to go stale.
 */
export function CameraRoster({
  cameras,
  probeResults,
  onProbe,
  isLinkOpen,
  code,
}: {
  cameras: CameraDoc[];
  probeResults: Record<string, string>;
  onProbe: (cameraId: string) => void;
  isLinkOpen: (cameraId: string) => boolean;
  code: string;
}) {
  const joinUrl = `${window.location.origin}${window.location.pathname}#/camera/${code}`;

  return (
    <Panel title={`Cameras (${cameras.length})`}>
      {cameras.length === 0 ? (
        <div className="flex flex-col gap-3 p-4">
          <p className="text-sm text-ink-400">
            No cameras yet. On each phone, open ReplayPost, tap <strong>Join as Camera</strong> and
            enter <strong className="tracking-widest text-lime-signal">{code}</strong>. A phone
            that locks its screen or leaves Wi-Fi drops off this list on its own.
          </p>
          <code className="block overflow-x-auto rounded-lg bg-ink-800 px-3 py-2 text-xs text-ink-400">
            {joinUrl}
          </code>
        </div>
      ) : (
        <ul className="divide-y divide-ink-700/70">
          {cameras.map((cam) => {
            const status = effectiveStatus(cam);
            const linkOpen = isLinkOpen(cam.id);
            return (
              <li key={cam.id} className="flex flex-col gap-2 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-sm font-bold text-ink-200">
                    {cam.position ? positionLabel(cam.position) : cam.id}
                  </span>
                  <StatusLight status={status} size="sm" />
                </div>

                <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-ink-400">
                  <span>{cam.resolution ?? '—'}</span>
                  {cam.frameRate && <span>{cam.frameRate} fps</span>}
                  <span>{(cam.mimeType ?? '').includes('mp4') ? 'mp4' : 'webm'}</span>
                  {cam.batteryPct !== null && (
                    <span className={cam.batteryPct < 25 && !cam.charging ? 'text-red-signal' : ''}>
                      {cam.batteryPct}%{cam.charging ? ' ⚡' : ''}
                    </span>
                  )}
                  {cam.clockOffsetMs !== null && (
                    <span className="tnum">
                      clock {cam.clockOffsetMs > 0 ? '+' : ''}
                      {cam.clockOffsetMs} ms
                    </span>
                  )}
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span
                    className={`text-xs font-semibold ${linkOpen ? 'text-lime-signal' : 'text-amber-signal'}`}
                  >
                    {linkOpen ? 'direct link open' : 'direct link not open'}
                  </span>
                  <Button
                    size="sm"
                    tone="ghost"
                    disabled={!linkOpen}
                    onClick={() => onProbe(cam.id)}
                    title="Ask this phone to push a test payload and time it"
                  >
                    test
                  </Button>
                </div>

                {probeResults[cam.id] && (
                  <p className="text-xs text-lime-signal">{probeResults[cam.id]}</p>
                )}
                {cam.lastError && <p className="text-xs text-red-signal">{cam.lastError}</p>}
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}
