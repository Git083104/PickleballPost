import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ChallengeLog } from '../components/ChallengeLog';
import { CameraRoster } from '../components/CameraRoster';
import { ManualClips } from '../components/ManualClips';
import { ReplayGrid } from '../components/ReplayGrid';
import { RulingPanel } from '../components/RulingPanel';
import { Banner, Button, Panel, Stat, formatSeconds, inputClass } from '../components/ui';
import { PLAYBACK, TARGET_SECONDS_TO_REPLAY, positionLabel } from '../config';
import {
  createChallenge,
  markChallengeTimings,
  patchClipMeta,
  saveRuling,
  subscribeChallenges,
  subscribeClips,
  upsertClipMeta,
} from '../lib/challenges';
import { getClipsForChallenge, putClip } from '../lib/clipStore';
import { supabaseConfigured, storageConfigured } from '../lib/supabaseConfig';
import { RefereeHub, type IncomingClip } from '../lib/peer';
import { closeSignalingChannel } from '../lib/signaling';
import { deleteClipObject, downloadClip, purgeSessionObjects } from '../lib/storageTransport';
import { STORAGE } from '../config';
import { TransferAnalysis } from '../components/TransferAnalysis';
import {
  closeSession,
  isValidCode,
  setCourtNumber,
  setTransport,
  subscribeCameras,
  subscribeSession,
} from '../lib/session';
import type {
  CameraDoc,
  ChallengeDoc,
  ClipMeta,
  LoadedClip,
  Ruling,
  TransportMode,
  TransportUsed,
} from '../types';

export function RefereeScreen() {
  const { code = '' } = useParams();

  const [cameras, setCameras] = useState<CameraDoc[]>([]);
  const [challenges, setChallenges] = useState<ChallengeDoc[]>([]);
  const [court, setCourt] = useState('');
  const [sessionMissing, setSessionMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [active, setActive] = useState<ChallengeDoc | null>(null);
  const [clips, setClips] = useState<LoadedClip[]>([]);
  const [pending, setPending] = useState<Record<string, number>>({});
  const [ruling, setRuling] = useState<Ruling | null>(null);
  const [notes, setNotes] = useState('');
  const [saved, setSaved] = useState(false);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [probeResults, setProbeResults] = useState<Record<string, string>>({});
  const [logClips, setLogClips] = useState<Record<string, ClipMeta[]>>({});
  const [transport, setTransportState] = useState<TransportMode>('peer');
  const [purging, setPurging] = useState(false);
  const [purgeResult, setPurgeResult] = useState<string | null>(null);
  /** `${challengeId}/${cameraId}` for clips already in the viewer, by any route. */
  const claimedRef = useRef<Set<string>>(new Set());

  const hubRef = useRef<RefereeHub | null>(null);
  const urlsRef = useRef<string[]>([]);
  const activeRef = useRef<ChallengeDoc | null>(null);
  activeRef.current = active;
  const firstClipRef = useRef(false);

  // Presence membership is liveness: every camera in the roster is on the
  // court right now, so there is nothing to filter and no staleness timer.
  const liveCameras = cameras;

  /* ------------------------------------------------------------ subscriptions */
  useEffect(() => {
    if (!supabaseConfigured || !isValidCode(code)) return;
    const unsubs: (() => void)[] = [];
    try {
      unsubs.push(
        subscribeSession(
          code,
          (s) => {
            if (!s) {
              setSessionMissing(true);
              return;
            }
            setSessionMissing(false);
            setCourt((prev) => (prev === '' ? s.courtNumber : prev));
            setTransportState(s.transport);
          },
          (err) => setError(err.message),
        ),
        subscribeCameras(code, setCameras, (err) => setError(err.message)),
        subscribeChallenges(code, setChallenges, (err) => setError(err.message)),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open the session.');
    }
    return () => unsubs.forEach((u) => u());
  }, [code]);

  /* ----------------------------------------------------------- incoming clips */
  /**
   * One clip has arrived, by whichever route got here first.
   *
   * In `both` mode the two routes race, so this is written to be idempotent:
   * the first arrival claims the angle and the second is discarded for display
   * but still has its timing recorded, which is the entire point of running
   * both.
   */
  const acceptClip = useCallback(
    async (
      incoming: IncomingClip,
      via: TransportUsed,
      extraTimings?: { downloadMs?: number },
    ) => {
      const challenge = activeRef.current;
      const key = `${incoming.challengeId}/${incoming.cameraId}`;
      const alreadyClaimed = claimedRef.current.has(key);
      const sinceTap = challenge && challenge.id === incoming.challengeId
        ? Date.now() - challenge.createdAtMs
        : null;

      // Record the losing route's arrival time, then stop.
      if (alreadyClaimed) {
        await patchClipMeta(code, incoming.challengeId, incoming.cameraId, {
          timings: {
            harvestMs: null,
            peerMs: null,
            uploadMs: null,
            downloadMs: extraTimings?.downloadMs ?? null,
            totalMs: sinceTap,
            wonBy: null,
          },
        }).catch(() => undefined);
        return;
      }
      claimedRef.current.add(key);

      const meta: ClipMeta = {
        cameraId: incoming.cameraId,
        position: cameras.find((c) => c.id === incoming.cameraId)?.position ?? null,
        mimeType: incoming.mimeType,
        startWallClockMs: incoming.startWallClockMs,
        durationMs: incoming.durationMs,
        sizeBytes: incoming.sizeBytes,
        transferState: 'ready',
        progressPct: 100,
        syncOffsetMs: 0,
      };

      // Durable copy first: a browser reload mid-match must not lose the replay.
      await putClip(incoming.challengeId, incoming.cameraId, incoming.blob, meta).catch(
        () => undefined,
      );
      await upsertClipMeta(code, incoming.challengeId, meta).catch(() => undefined);
      await patchClipMeta(code, incoming.challengeId, incoming.cameraId, {
        timings: {
          harvestMs: null,
          peerMs: null,
          uploadMs: null,
          downloadMs: extraTimings?.downloadMs ?? null,
          totalMs: sinceTap,
          wonBy: via,
        },
      }).catch(() => undefined);

      setPending((prev) => {
        const next = { ...prev };
        delete next[incoming.cameraId];
        return next;
      });

      // Only surface it in the viewer if it belongs to the challenge on screen.
      if (!challenge || challenge.id !== incoming.challengeId) return;

      const url = URL.createObjectURL(incoming.blob);
      urlsRef.current.push(url);
      setClips((prev) => [
        ...prev.filter((c) => c.cameraId !== incoming.cameraId),
        {
          ...meta,
          url,
          label: meta.position ? positionLabel(meta.position) : incoming.cameraId,
        },
      ]);

      // The number the pilot exists to measure.
      if (!firstClipRef.current && sinceTap !== null) {
        firstClipRef.current = true;
        void markChallengeTimings(code, challenge.id, { firstClipMs: sinceTap }).catch(
          () => undefined,
        );
      }
    },
    [cameras, code],
  );

  useEffect(() => {
    if (!supabaseConfigured || !isValidCode(code)) return;
    const hub = new RefereeHub(code, {
      onState: () => undefined,
      onClip: (clip) => void acceptClip(clip, 'peer'),
      onClipProgress: (cameraId, _challengeId, pct) =>
        setPending((prev) => ({ ...prev, [cameraId]: pct })),
      onClipError: (cameraId, _challengeId, message) => {
        setPending((prev) => {
          const next = { ...prev };
          delete next[cameraId];
          return next;
        });
        setError(`${cameraId}: ${message}`);
      },
      onStatus: () => undefined,
      onClockOffset: () => undefined,
      onProbeResult: (cameraId, bytes, ms) =>
        setProbeResults((prev) => ({
          ...prev,
          [cameraId]: `${(bytes / 1024).toFixed(0)} KB in ${ms} ms (${((bytes * 8) / (ms / 1000) / 1e6).toFixed(1)} Mbit/s)`,
        })),
    });
    hubRef.current = hub;
    return () => {
      hub.destroy();
      hubRef.current = null;
      closeSignalingChannel(code);
    };
  }, [acceptClip, code]);

  // Keep one peer per camera in the roster.
  useEffect(() => {
    hubRef.current?.sync(cameras.map((c) => c.id));
  }, [cameras]);

  useEffect(
    () => () => {
      for (const u of urlsRef.current) URL.revokeObjectURL(u);
    },
    [],
  );

  /* --------------------------------------------------- storage clip download */
  /**
   * The camera publishes a download URL once its upload finishes. That is the
   * signal to pull the object down, time the download, hand it to `acceptClip`,
   * and then delete the object — nothing here is meant to persist.
   */
  useEffect(() => {
    if (!supabaseConfigured || !storageConfigured || !isValidCode(code)) return;
    if (!active) return;
    const inFlight = new Set<string>();

    return subscribeClips(code, active.id, (metas) => {
      for (const meta of metas) {
        if (!meta.storageUrl) continue;
        const key = `${active.id}/${meta.cameraId}`;
        if (inFlight.has(key)) continue;
        // Already delivered by the peer route — record nothing, just tidy up.
        if (claimedRef.current.has(key)) {
          if (STORAGE.deleteAfterDownload && meta.storagePath) {
            void deleteClipObject(meta.storagePath);
          }
          continue;
        }
        inFlight.add(key);

        void (async () => {
          try {
            const { blob, downloadMs } = await downloadClip(meta.storageUrl!);
            await acceptClip(
              {
                challengeId: active.id,
                cameraId: meta.cameraId,
                blob,
                mimeType: meta.mimeType,
                startWallClockMs: meta.startWallClockMs,
                durationMs: meta.durationMs,
                sizeBytes: blob.size,
              },
              'storage',
              { downloadMs },
            );
          } catch (err) {
            setError(
              `Could not download the ${meta.position ? positionLabel(meta.position) : meta.cameraId} clip: ${
                err instanceof Error ? err.message : 'unknown error'
              }`,
            );
          } finally {
            if (STORAGE.deleteAfterDownload && meta.storagePath) {
              void deleteClipObject(meta.storagePath);
            }
          }
        })();
      }
    });
  }, [acceptClip, active, code]);

  /* ------------------------------------------------------------------- timer */
  useEffect(() => {
    if (!active || saved) return;
    const id = setInterval(() => setElapsedMs(Date.now() - active.createdAtMs), 100);
    setElapsedMs(Date.now() - active.createdAtMs);
    return () => clearInterval(id);
  }, [active, saved]);

  // Once every expected angle has landed, record the "all clips" latency.
  useEffect(() => {
    if (!active) return;
    if (clips.length === 0 || clips.length < active.anglesExpected) return;
    if (active.allClipsMs !== null) return;
    const ms = Date.now() - active.createdAtMs;
    void markChallengeTimings(code, active.id, { allClipsMs: ms, status: 'ready' }).catch(
      () => undefined,
    );
    setActive((prev) => (prev ? { ...prev, allClipsMs: ms } : prev));
  }, [active, clips.length, code]);

  /* ----------------------------------------------------------------- actions */
  const onChallenge = async () => {
    setError(null);
    setRuling(null);
    setNotes('');
    setSaved(false);
    setClips([]);
    firstClipRef.current = false;
    claimedRef.current = new Set();

    const targets = hubRef.current?.openCameraIds() ?? [];
    const expected = targets.length > 0 ? targets.length : liveCameras.length;

    try {
      const challenge = await createChallenge(code, {
        courtNumber: court || '1',
        anglesExpected: expected,
        source: targets.length > 0 ? 'live' : 'manual',
      });
      setActive(challenge);
      setElapsedMs(0);

      // Fire down the warm data channels. The challenges table is the backstop: a camera
      // whose channel is momentarily down still sees the challenge document.
      const reached = hubRef.current?.collect(challenge.id) ?? [];
      setPending(Object.fromEntries(reached.map((id) => [id, 0])));

      if (reached.length === 0) {
        setError(
          liveCameras.length === 0
            ? 'No cameras are connected. Add clips by hand below, or check that the phones are on this session code.'
            : 'Cameras are in the roster but the direct link is not open yet. Clips will arrive when it connects — or add them by hand.',
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start the challenge.');
    }
  };

  const onSaveRuling = async () => {
    if (!active || !ruling) return;
    try {
      await saveRuling(code, active.id, active.createdAtMs, ruling, notes, court || '1');
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the ruling.');
    }
  };

  const nudge = (cameraId: string, deltaMs: number) => {
    setClips((prev) =>
      prev.map((c) => {
        if (c.cameraId !== cameraId) return c;
        const syncOffsetMs = Math.max(
          -PLAYBACK.nudgeLimitMs,
          Math.min(PLAYBACK.nudgeLimitMs, c.syncOffsetMs + deltaMs),
        );
        // Persist so a reload keeps the alignment the referee dialled in.
        if (active) void patchClipMeta(code, active.id, cameraId, { syncOffsetMs }).catch(() => undefined);
        return { ...c, syncOffsetMs };
      }),
    );
  };

  /** Reopen a past challenge from the local cache. */
  const reopen = async (challenge: ChallengeDoc) => {
    const stored = await getClipsForChallenge(challenge.id);
    setActive(challenge);
    setRuling(challenge.ruling);
    setNotes(challenge.notes);
    setSaved(challenge.ruling !== null);
    setPending({});
    const loaded = stored.map((s) => {
      const url = URL.createObjectURL(s.blob);
      urlsRef.current.push(url);
      return {
        ...s.meta,
        url,
        label: s.meta.position ? positionLabel(s.meta.position) : s.cameraId,
      };
    });
    setClips(loaded);
    if (loaded.length === 0) {
      setError(
        'No clips for that challenge are cached in this browser. Clips are stored on the device that received them.',
      );
    }
  };

  /* --------------------------------------------- clip metadata for the CSV log */
  useEffect(() => {
    if (!supabaseConfigured || !isValidCode(code)) return;
    const unsubs = challenges.slice(0, 40).map((ch) =>
      subscribeClips(code, ch.id, (metas) =>
        setLogClips((prev) => ({ ...prev, [ch.id]: metas })),
      ),
    );
    return () => unsubs.forEach((u) => u());
  }, [challenges, code]);

  if (!isValidCode(code)) {
    return (
      <main className="mx-auto max-w-md p-6">
        <Banner tone="error" title="Bad session code">
          <Link to="/" className="underline">
            Back to start
          </Link>
        </Banner>
      </main>
    );
  }

  const pendingLabels = Object.keys(pending).map((id) => {
    const cam = cameras.find((c) => c.id === id);
    return cam?.position ? positionLabel(cam.position) : id;
  });

  const replayReadyMs = active?.firstClipMs ?? null;

  return (
    <main className="mx-auto flex w-full max-w-7xl flex-col gap-4 px-4 py-5">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-xs font-semibold tracking-wider text-ink-400 uppercase">
            Referee · Court {court || '—'}
          </p>
          <div className="flex items-baseline gap-4">
            <h1 className="text-5xl leading-none font-black tracking-[0.2em] text-lime-signal">
              {code}
            </h1>
            <span className="text-sm text-ink-400">session code</span>
          </div>
        </div>
        <div className="flex items-end gap-2">
          <label className="block">
            <span className="mb-1 block text-[10px] font-semibold tracking-wider text-ink-400 uppercase">
              Court
            </span>
            <input
              className={`${inputClass} w-24 py-2`}
              value={court}
              onChange={(e) => setCourt(e.target.value)}
              onBlur={() => void setCourtNumber(code, court).catch(() => undefined)}
            />
          </label>
          <Link to="/" className="pb-3 text-sm text-sky-signal hover:underline">
            Home
          </Link>
        </div>
      </header>

      {sessionMissing && (
        <Banner tone="error" title="This session no longer exists">
          It may have been closed. Start a new one from the home screen.
        </Banner>
      )}
      {!supabaseConfigured && (
        <Banner tone="warn" title="Supabase is not configured">
          Live cameras need it. You can still review clips by hand below — see the README.
        </Banner>
      )}
      {error && (
        <Banner tone="warn" action={<Button size="sm" tone="ghost" onClick={() => setError(null)}>dismiss</Button>}>
          {error}
        </Banner>
      )}

      <div className="grid gap-4 lg:grid-cols-[1fr_22rem]">
        <div className="flex flex-col gap-4">
          {/* The button. Deliberately the largest thing on the screen. */}
          <Panel>
            <div className="flex flex-col gap-3 p-4">
              <Button
                tone="primary"
                size="xl"
                onClick={() => void onChallenge()}
                className="w-full py-8 text-4xl tracking-wider"
              >
                CHALLENGE
              </Button>
              <div className="grid grid-cols-3 gap-2">
                <Stat
                  label="Since tap"
                  value={elapsedMs === null ? '—' : formatSeconds(elapsedMs)}
                  tone={
                    elapsedMs !== null && elapsedMs / 1000 > TARGET_SECONDS_TO_REPLAY
                      ? 'warn'
                      : 'default'
                  }
                />
                <Stat
                  label="First clip"
                  value={replayReadyMs === null ? '—' : formatSeconds(replayReadyMs)}
                  tone={
                    replayReadyMs === null
                      ? 'default'
                      : replayReadyMs / 1000 <= TARGET_SECONDS_TO_REPLAY
                        ? 'good'
                        : 'bad'
                  }
                />
                <Stat
                  label="All angles"
                  value={active?.allClipsMs ? formatSeconds(active.allClipsMs) : '—'}
                  tone={
                    active?.allClipsMs
                      ? active.allClipsMs / 1000 <= TARGET_SECONDS_TO_REPLAY
                        ? 'good'
                        : 'bad'
                      : 'default'
                  }
                />
              </div>
              <p className="text-xs text-ink-400">
                Target is {TARGET_SECONDS_TO_REPLAY}s from tap to a playable replay. These two
                numbers go into the CSV so the pilot produces evidence, not impressions.
              </p>
            </div>
          </Panel>

          <ReplayGrid clips={clips} onNudge={nudge} pendingLabels={pendingLabels} />

          <div className="grid gap-4 xl:grid-cols-2">
            <RulingPanel
              ruling={ruling}
              notes={notes}
              onRuling={setRuling}
              onNotes={setNotes}
              onSave={() => void onSaveRuling()}
              elapsedMs={elapsedMs}
              saved={saved}
              disabled={!active}
              hint={
                active
                  ? undefined
                  : 'Tap CHALLENGE to start a challenge, or reopen one from the log.'
              }
            />
            <ManualClips
              anchorMs={active?.createdAtMs ?? Date.now()}
              existing={clips.filter((c) => c.cameraId.startsWith('manual-'))}
              onRemove={(id) => setClips((prev) => prev.filter((c) => c.cameraId !== id))}
              onAdd={(clip, blob) => {
                urlsRef.current.push(clip.url);
                setClips((prev) => [...prev.filter((c) => c.cameraId !== clip.cameraId), clip]);
                if (active) {
                  void putClip(active.id, clip.cameraId, blob, clip).catch(() => undefined);
                  void upsertClipMeta(code, active.id, clip).catch(() => undefined);
                }
              }}
            />
          </div>
        </div>

        <aside className="flex flex-col gap-4">
          <CameraRoster
            cameras={cameras}
            probeResults={probeResults}
            onProbe={(id) => hubRef.current?.probe(id)}
            isLinkOpen={(id) => hubRef.current?.isOpen(id) ?? false}
            code={code}
          />
          <TransferAnalysis
            transport={transport}
            storageAvailable={storageConfigured}
            clipsByChallenge={logClips}
            purging={purging}
            purgeResult={purgeResult}
            onTransport={(mode) => {
              setTransportState(mode);
              void setTransport(code, mode).catch(() => undefined);
            }}
            onPurge={() => {
              setPurging(true);
              setPurgeResult(null);
              void purgeSessionObjects(code)
                .then((n) => setPurgeResult(`Removed ${n} object${n === 1 ? '' : 's'}.`))
                .catch((err: unknown) =>
                  setError(err instanceof Error ? err.message : 'Could not clear the bucket.'),
                )
                .finally(() => setPurging(false));
            }}
          />

          <Panel title="Session">
            <div className="flex flex-col gap-2 p-4">
              <Button
                tone="ghost"
                size="sm"
                onClick={() => {
                  void closeSession(code).catch(() => undefined);
                  if (storageConfigured) void purgeSessionObjects(code).catch(() => undefined);
                }}
              >
                Close session
              </Button>
              <p className="text-xs text-ink-400">
                Closing stops new cameras joining and clears anything left in the bucket. Clips
                already received stay in this browser.
              </p>
            </div>
          </Panel>
        </aside>
      </div>

      <ChallengeLog
        challenges={challenges}
        clipsByChallenge={logClips}
        court={court}
        onReopen={(ch) => void reopen(ch)}
        activeId={active?.id ?? null}
      />
    </main>
  );
}
