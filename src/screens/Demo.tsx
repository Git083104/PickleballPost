import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ManualClips } from '../components/ManualClips';
import { ReplayGrid } from '../components/ReplayGrid';
import { Banner, Button, Panel, Stat, formatBytes } from '../components/ui';
import { PLAYBACK } from '../config';
import {
  DEMO_CHALLENGE_ID,
  generateDemoClips,
  toLoadedClip,
  type DemoGenerationProgress,
} from '../lib/demoClips';
import { getClipsForChallenge, putClip } from '../lib/clipStore';
import type { LoadedClip, Ruling } from '../types';
import { RulingPanel } from '../components/RulingPanel';

/**
 * Demo and manual mode.
 *
 * Deliberately independent of Firebase and of any camera: this is the path that
 * has to work in a classroom with no court, and the fallback at a venue where
 * peer-to-peer transfer is blocked.
 */
export function DemoScreen() {
  const [clips, setClips] = useState<LoadedClip[]>([]);
  const [progress, setProgress] = useState<DemoGenerationProgress | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ruling, setRuling] = useState<Ruling | null>(null);
  const [notes, setNotes] = useState('');
  const [cached, setCached] = useState(false);
  const urls = useRef<string[]>([]);

  // Revoke object URLs on unmount so a long demo session does not leak blobs.
  useEffect(
    () => () => {
      for (const u of urls.current) URL.revokeObjectURL(u);
    },
    [],
  );

  const adopt = useCallback((next: LoadedClip[]) => {
    urls.current.push(...next.map((c) => c.url));
    setClips(next);
  }, []);

  // Generating four angles takes ~40s, so a previous run is reused.
  useEffect(() => {
    void (async () => {
      const stored = await getClipsForChallenge(DEMO_CHALLENGE_ID);
      if (stored.length > 0) {
        adopt(stored.map((s) => toLoadedClip(s.blob, s.meta)));
        setCached(true);
      }
    })();
  }, [adopt]);

  const build = async () => {
    setBusy(true);
    setError(null);
    setCached(false);
    try {
      const { clips: generated } = await generateDemoClips(setProgress);
      for (const c of generated) {
        await putClip(DEMO_CHALLENGE_ID, c.meta.cameraId, c.blob, c.meta);
      }
      adopt(generated.map((c) => toLoadedClip(c.blob, c.meta)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not build the demo clips.');
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  const nudge = (cameraId: string, deltaMs: number) => {
    setClips((prev) =>
      prev.map((c) =>
        c.cameraId === cameraId
          ? {
              ...c,
              syncOffsetMs: Math.max(
                -PLAYBACK.nudgeLimitMs,
                Math.min(PLAYBACK.nudgeLimitMs, c.syncOffsetMs + deltaMs),
              ),
            }
          : c,
      ),
    );
  };

  const totalBytes = clips.reduce((n, c) => n + c.sizeBytes, 0);
  const spread =
    clips.length > 1
      ? Math.max(...clips.map((c) => c.startWallClockMs)) -
        Math.min(...clips.map((c) => c.startWallClockMs))
      : 0;

  return (
    <main className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-black tracking-tight text-ink-200">
            Demo &amp; manual review
          </h1>
          <p className="text-sm text-ink-400">
            The same viewer the referee uses, with no cameras and no Firebase.
          </p>
        </div>
        <Link to="/" className="text-sm font-semibold text-sky-signal hover:underline">
          ← Home
        </Link>
      </header>

      {error && <Banner tone="error">{error}</Banner>}

      <Panel title="Synthetic footage">
        <div className="flex flex-col gap-3 p-4">
          <p className="text-sm text-ink-400">
            Renders four angles of the same rally — a ball landing about 8&nbsp;cm outside the
            baseline — straight from a canvas in this browser. Each angle starts at a slightly
            different moment, exactly like four phones whose recorders began independently, so the
            timeline alignment and the per-angle sync nudge both have real work to do.
          </p>

          <div className="flex flex-wrap items-center gap-3">
            <Button tone="primary" size="lg" onClick={() => void build()} disabled={busy}>
              {busy ? 'Building…' : clips.length > 0 ? 'Rebuild demo clips' : 'Build demo clips'}
            </Button>
            {busy && (
              <span className="text-sm text-sky-signal">
                {progress
                  ? `${progress.phase === 'encoding' ? 'Encoding' : 'Rendering'} ${progress.label} (${progress.angleIndex + 1}/${progress.angleCount})`
                  : 'Starting…'}
              </span>
            )}
            {!busy && cached && clips.length > 0 && (
              <span className="text-sm text-ink-400">Loaded from this browser's cache.</span>
            )}
          </div>

          {busy && (
            <Banner tone="info">
              This takes about 40 seconds — four nine-second clips are recorded in real time. It is
              cached afterwards, so you only pay for it once per browser.
            </Banner>
          )}

          {clips.length > 0 && (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Stat label="Angles" value={clips.length} />
              <Stat label="Total size" value={formatBytes(totalBytes)} />
              <Stat label="Start spread" value={`${Math.round(spread)} ms`} tone="warn" />
              <Stat
                label="Codec"
                value={(clips[0]?.mimeType ?? '').includes('mp4') ? 'mp4' : 'webm'}
              />
            </div>
          )}
        </div>
      </Panel>

      <ReplayGrid clips={clips} onNudge={nudge} />

      <div className="grid gap-4 lg:grid-cols-2">
        <RulingPanel
          ruling={ruling}
          notes={notes}
          onRuling={setRuling}
          onNotes={setNotes}
          onSave={() => undefined}
          elapsedMs={null}
          saved={false}
          disabled={clips.length === 0}
          hint="Nothing is recorded in demo mode — this is the control the referee uses."
        />
        <ManualClips
          onAdd={(clip) => adopt([...clips, clip])}
          existing={clips.filter((c) => c.cameraId.startsWith('manual-'))}
          onRemove={(id) => setClips((prev) => prev.filter((c) => c.cameraId !== id))}
          anchorMs={Date.now()}
        />
      </div>
    </main>
  );
}
