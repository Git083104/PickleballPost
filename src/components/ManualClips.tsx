import { useRef, useState } from 'react';
import { POSITIONS, positionLabel } from '../config';
import type { ClipMeta, LoadedClip } from '../types';
import { Banner, Button, Panel, formatBytes } from './ui';

/**
 * Manual / demo clip intake.
 *
 * Lets the referee drop existing files (iPhone slo-mo, a GoPro export, clips a
 * phone saved locally when a transfer failed) into a challenge, so the viewer
 * works with no live cameras at all. This is both the demo path and the field
 * fallback when peer-to-peer transfer is blocked by the venue Wi-Fi.
 */

async function probeDuration(url: string): Promise<number> {
  return new Promise((resolve) => {
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.muted = true;
    const done = (ms: number) => {
      v.removeAttribute('src');
      v.load();
      resolve(ms);
    };
    v.onloadedmetadata = () => {
      // Some browsers report Infinity until a seek is forced.
      if (!Number.isFinite(v.duration) || v.duration === 0) {
        v.currentTime = 1e101;
        v.onseeked = () => done(Number.isFinite(v.duration) ? v.duration * 1000 : 10_000);
        setTimeout(() => done(10_000), 3_000);
      } else {
        done(v.duration * 1000);
      }
    };
    v.onerror = () => done(10_000);
    v.src = url;
  });
}

export function ManualClips({
  onAdd,
  existing,
  onRemove,
  anchorMs,
}: {
  onAdd: (clip: LoadedClip, blob: Blob) => void;
  existing: LoadedClip[];
  onRemove: (cameraId: string) => void;
  /** Wall-clock instant the clips should be treated as ending at. */
  anchorMs: number;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [position, setPosition] = useState<string>(POSITIONS[0].id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const taken = new Set(existing.map((c) => c.position));

  const handleFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      // Assign each dropped file to the next free position, starting at the
      // one the referee picked.
      const free = POSITIONS.map((p) => p.id).filter((id) => !taken.has(id));
      const order = [position, ...free.filter((id) => id !== position)];
      let slot = 0;

      for (const file of Array.from(files)) {
        const target = order[slot] ?? `manual-${Date.now()}-${slot}`;
        slot += 1;
        const url = URL.createObjectURL(file);
        const durationMs = await probeDuration(url);
        const known = POSITIONS.some((p) => p.id === target);
        const meta: ClipMeta = {
          cameraId: known ? `manual-${target}` : target,
          position: known ? (target as ClipMeta['position']) : null,
          mimeType: file.type || 'video/mp4',
          // Treat every manual clip as ending at the anchor instant, so they
          // align on "the end of the rally" and the nudge handles the rest.
          startWallClockMs: anchorMs - durationMs,
          durationMs,
          sizeBytes: file.size,
          transferState: 'ready',
          progressPct: 100,
          syncOffsetMs: 0,
        };
        onAdd(
          {
            ...meta,
            url,
            label: known ? positionLabel(target) : (file.name || 'Manual clip'),
          },
          file,
        );
      }
      if (fileRef.current) fileRef.current.value = '';
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not read those files.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel title="Add clips by hand">
      <div className="flex flex-col gap-3 p-4">
        <p className="text-sm text-ink-400">
          Drop in existing video — iPhone slo-mo, a clip a phone saved locally, anything this
          browser can play. Files are assigned to free angle slots in order and never leave this
          device.
        </p>

        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold tracking-wider text-ink-400 uppercase">
            first slot
          </span>
          {POSITIONS.map((p) => (
            <Button
              key={p.id}
              size="sm"
              tone={position === p.id ? 'primary' : 'ghost'}
              pressed={position === p.id}
              disabled={taken.has(p.id)}
              onClick={() => setPosition(p.id)}
              title={taken.has(p.id) ? 'Already filled' : `Assign the first file to ${p.label}`}
            >
              {p.short}
            </Button>
          ))}
        </div>

        <input
          ref={fileRef}
          type="file"
          accept="video/*"
          multiple
          onChange={(e) => void handleFiles(e.target.files)}
          className="block w-full cursor-pointer rounded-xl bg-ink-800 p-3 text-sm text-ink-200 ring-1 ring-inset ring-ink-600 file:mr-3 file:rounded-lg file:border-0 file:bg-ink-700 file:px-3 file:py-2 file:text-sm file:font-semibold file:text-ink-200"
        />

        {busy && <p className="text-sm text-sky-signal">Reading files…</p>}
        {error && <Banner tone="error">{error}</Banner>}

        {existing.length > 0 && (
          <ul className="flex flex-col gap-1.5">
            {existing.map((c) => (
              <li
                key={c.cameraId}
                className="flex items-center justify-between gap-3 rounded-lg bg-ink-800/60 px-3 py-2 text-sm"
              >
                <span className="min-w-0 truncate">
                  <span className="font-semibold text-ink-200">{c.label}</span>
                  <span className="tnum ml-2 text-ink-400">
                    {(c.durationMs / 1000).toFixed(1)}s · {formatBytes(c.sizeBytes)}
                  </span>
                </span>
                <Button size="sm" tone="ghost" onClick={() => onRemove(c.cameraId)}>
                  remove
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Panel>
  );
}
