import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { StatusLight } from '../components/StatusLight';
import { Banner, Button, Panel, Stat, formatBytes } from '../components/ui';
import { BUFFER, POSITIONS, TRANSFER, type PositionId } from '../config';
import { BATTERY_TIPS, useBattery } from '../lib/battery';
import { downloadBlob, fileExtensionFor, putClip, pruneTo } from '../lib/clipStore';
import { patchClipMeta, subscribeChallenges } from '../lib/challenges';
import { closeSignalingChannel } from '../lib/signaling';
import { supabaseConfigured, storageConfigured } from '../lib/supabaseConfig';
import { CameraLink, type LinkState } from '../lib/peer';
import {
  CameraPermissionError,
  StaggeredRecorder,
  createSimulatedStream,
  describeStream,
  openCamera,
  pickMimeType,
  type RecorderCapabilities,
  type Segment,
} from '../lib/recorder';
import { uploadClip } from '../lib/storageTransport';
import {
  isValidCode,
  joinRoster,
  newCameraId,
  subscribeCameras,
  subscribeSession,
} from '../lib/session';
import type { CameraPresence } from '../lib/session';
import type { CameraStatus, ClipTimings, TransportMode } from '../types';
import { useWakeLock } from '../lib/wakeLock';

/** Keep at most this much clip cache on the phone. */
const CACHE_LIMIT_BYTES = 180 * 1024 * 1024;

type RouteState = 'idle' | 'sending' | 'sent' | 'failed';

interface Route {
  state: RouteState;
  pct: number;
  ms: number | null;
  error?: string;
}

const IDLE_ROUTE: Route = { state: 'idle', pct: 0, ms: null };

interface SentClip {
  challengeId: string;
  segment: Segment;
  /** How long stopping and flushing both recorders took. */
  harvestMs: number;
  peer: Route;
  storage: Route;
}

const routeTone = (r: Route) =>
  r.state === 'sent'
    ? 'text-lime-signal'
    : r.state === 'failed'
      ? 'text-red-signal'
      : r.state === 'sending'
        ? 'text-amber-signal'
        : 'text-ink-400';

export function CameraScreen() {
  const { code = '' } = useParams();
  const [cameraId] = useState(() => {
    // Survive a reload so the referee does not see a duplicate camera.
    const key = `replaypost:cameraId:${code}`;
    const existing = sessionStorage.getItem(key);
    if (existing) return existing;
    const fresh = newCameraId();
    sessionStorage.setItem(key, fresh);
    return fresh;
  });

  const [position, setPosition] = useState<PositionId | null>(null);
  const [taken, setTaken] = useState<Set<string>>(new Set());
  const [started, setStarted] = useState(false);
  const [status, setStatus] = useState<CameraStatus>('joining');
  const [linkState, setLinkState] = useState<LinkState>('idle');
  const [permError, setPermError] = useState<CameraPermissionError | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [caps, setCaps] = useState<RecorderCapabilities | null>(null);
  const [bufferedMs, setBufferedMs] = useState(0);
  const [clips, setClips] = useState<SentClip[]>([]);
  const [probe, setProbe] = useState<{ bytes: number; ms: number } | null>(null);
  const [probing, setProbing] = useState(false);
  const [clockOffset, setClockOffset] = useState<number | null>(null);
  const [showTips, setShowTips] = useState(false);
  const [simulated, setSimulated] = useState(false);
  const [transport, setTransport] = useState<TransportMode>('peer');

  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<StaggeredRecorder | null>(null);
  const linkRef = useRef<CameraLink | null>(null);
  const handledRef = useRef<Set<string>>(new Set());
  /**
   * `start` is memoized, so the CameraLink it creates would capture the first
   * render's handlers — whose `position` is still null, and whose `sendSegment`
   * is stale. These refs always point at the current ones.
   */
  const positionRef = useRef<PositionId | null>(null);
  const handleCollectRef = useRef<(challengeId: string) => void>(() => undefined);
  /** The referee owns the transport choice; the camera follows it. */
  const transportRef = useRef<TransportMode>('peer');
  const clipsRef = useRef<SentClip[]>([]);
  /** This camera's Presence entry. Replaces heartbeat writes entirely. */
  const rosterRef = useRef<ReturnType<typeof joinRoster> | null>(null);
  const battery = useBattery();
  const wakeLock = useWakeLock(started);

  const mimeType = useMemo(() => pickMimeType(), []);

  // Attach the preview once the live view has actually rendered.
  useEffect(() => {
    if (!started) return;
    const el = videoRef.current;
    const stream = streamRef.current;
    if (!el || !stream || el.srcObject === stream) return;
    el.srcObject = stream;
    void el.play().catch(() => undefined);
  }, [started]);

  /* ------------------------------------------- transport chosen by the referee */
  useEffect(() => {
    if (!supabaseConfigured || !isValidCode(code)) return;
    try {
      return subscribeSession(code, (session) => {
        const mode = session?.transport ?? 'peer';
        transportRef.current = mode;
        setTransport(mode);
      });
    } catch (err) {
      setFatal(err instanceof Error ? err.message : 'Could not read the session.');
      return;
    }
  }, [code]);

  /* ------------------------------------------------- roster (claim a position) */
  useEffect(() => {
    if (!supabaseConfigured || !isValidCode(code)) return;
    try {
      // The camera's own id is the presence key for this tab's channel — see
      // subscribeCameras. Watching the roster happens before joining it.
      return subscribeCameras(
        code,
        (cams) => {
          // Presence membership is liveness: anyone listed is on the court.
          setTaken(
            new Set(
              cams.filter((c) => c.id !== cameraId && c.position).map((c) => c.position as string),
            ),
          );
        },
        (err) => setFatal(`Roster subscription failed: ${err.message}`),
        cameraId,
      );
    } catch (err) {
      setFatal(err instanceof Error ? err.message : 'Could not watch the camera roster.');
      return;
    }
  }, [cameraId, code]);

  /* ------------------------------------------------------------- the pipeline */
  const start = useCallback(
    async (chosen: PositionId, useSimulated = false) => {
      setPermError(null);
      setFatal(null);
      setStatus('joining');

      if (!mimeType) {
        setFatal(
          'This browser cannot record video (no MediaRecorder support). Use Safari 15+ on iPhone or Chrome on Android.',
        );
        return;
      }

      let stream: MediaStream;
      if (useSimulated) {
        try {
          stream = createSimulatedStream(POSITIONS.find((p) => p.id === chosen)?.label ?? chosen);
        } catch (err) {
          setFatal(err instanceof Error ? err.message : 'Could not start the simulated camera.');
          setStatus('error');
          return;
        }
      } else {
        try {
          // On a laptop there is no environment camera; fall back so the whole
          // pipeline can be exercised at a desk.
          const preferRear = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
          stream = await openCamera(preferRear);
        } catch (err) {
          if (err instanceof CameraPermissionError) setPermError(err);
          else setFatal(err instanceof Error ? err.message : 'Could not open the camera.');
          setStatus('error');
          return;
        }
      }
      setSimulated(useSimulated);

      streamRef.current = stream;
      const described = describeStream(stream, mimeType);
      setCaps(described);
      setStarted(true);
      setPosition(chosen);
      positionRef.current = chosen;

      const presence: CameraPresence = {
        id: cameraId,
        position: chosen,
        status: 'ready',
        mimeType,
        batteryPct: null,
        charging: null,
        clockOffsetMs: null,
        rtcState: 'unknown',
        resolution:
          described.width && described.height ? `${described.width}×${described.height}` : null,
        frameRate: described.frameRate,
        userAgent: navigator.userAgent.slice(0, 180),
        lastError: null,
      };
      rosterRef.current = joinRoster(code, cameraId, presence);

      // Peer link opens now, not at challenge time — ICE and DTLS cost seconds.
      const link = new CameraLink({
        code,
        cameraId,
        onState: (s, rtc) => {
          setLinkState(s);
          rosterRef.current?.update({ rtcState: rtc });
        },
        onCollect: (challengeId) => handleCollectRef.current(challengeId),
        onClockOffset: (offsetMs) => {
          setClockOffset(offsetMs);
          rosterRef.current?.update({ clockOffsetMs: Math.round(offsetMs) });
        },
        onProbeRequest: (sizeBytes) => {
          void link.sendProbe(sizeBytes).catch(() => undefined);
        },
      });
      linkRef.current = link;
      await link.connect().catch(() => undefined);

      const recorder = new StaggeredRecorder({
        stream,
        mimeType,
        // Timestamps on the referee's clock, so angles align across phones.
        now: () => link.now(),
        onError: (err) => {
          setFatal(`Recorder problem: ${err.message}`);
          setStatus('error');
          rosterRef.current?.update({ status: 'error', lastError: err.message.slice(0, 180) });
        },
      });
      recorderRef.current = recorder;
      recorder.start();
      setStatus('recording');
    },
    // handleCollect is reached through a ref, so it is deliberately not a dep.
    [cameraId, code, mimeType],
  );

  /** Harvest the rolling buffer and push the clip to the referee. */
  const handleCollect = useCallback(
    async (challengeId: string) => {
      if (handledRef.current.has(challengeId)) return;
      handledRef.current.add(challengeId);

      const recorder = recorderRef.current;
      const link = linkRef.current;
      if (!recorder) return;

      setStatus('sending');
      let segment: Segment | null = null;
      const harvestStart = performance.now();
      try {
        segment = await recorder.harvest();
      } catch {
        segment = null;
      }
      const harvestMs = performance.now() - harvestStart;

      if (!segment) {
        setStatus('recording');
        link?.send({
          t: 'clip-error',
          challengeId,
          cameraId,
          message: 'No complete clip was available yet (still warming up).',
        });
        return;
      }

      // Cache before sending: if the transfer fails, the clip is still recoverable.
      const meta = {
        cameraId,
        position: positionRef.current,
        mimeType: segment.mimeType,
        startWallClockMs: segment.startWallClockMs,
        durationMs: segment.durationMs,
        sizeBytes: segment.blob.size,
        transferState: 'sending' as const,
        progressPct: 0,
        syncOffsetMs: 0,
      };
      await putClip(challengeId, cameraId, segment.blob, meta).catch(() => undefined);
      void pruneTo(CACHE_LIMIT_BYTES);

      const mode = transportRef.current;
      const wantsStorage = (mode === 'storage' || mode === 'both') && storageConfigured;
      const wantsPeer = mode === 'peer' || mode === 'both';

      setClips((prev) => [
        {
          challengeId,
          segment,
          harvestMs,
          peer: wantsPeer ? { state: 'sending', pct: 0, ms: null } : IDLE_ROUTE,
          storage: wantsStorage ? { state: 'sending', pct: 0, ms: null } : IDLE_ROUTE,
        },
        ...prev.slice(0, 7),
      ]);

      await sendSegmentRef.current(challengeId, segment);
    },
    [cameraId],
  );

  const sendSegmentRef = useRef<(challengeId: string, segment: Segment) => Promise<void>>(
    async () => undefined,
  );

  const patchRoute = useCallback(
    (challengeId: string, which: 'peer' | 'storage', patch: Partial<Route>) => {
      setClips((prev) =>
        prev.map((c) =>
          c.challengeId === challengeId ? { ...c, [which]: { ...c[which], ...patch } } : c,
        ),
      );
    },
    [],
  );

  /**
   * Send one clip by whichever route(s) the referee selected.
   *
   * In `both` mode the two run CONCURRENTLY and each is timed independently.
   * That is the whole point of the mode: on a given court you find out whether
   * the LAN hop or the round trip through Cloud Storage actually wins, instead
   * of arguing about it. Whichever arrives first is what the referee watches;
   * the loser's timing is still recorded.
   */
  const sendSegment = useCallback(
    async (challengeId: string, segment: Segment) => {
      const mode = transportRef.current;
      const link = linkRef.current;
      const wantsStorage = (mode === 'storage' || mode === 'both') && storageConfigured;
      const wantsPeer = mode === 'peer' || mode === 'both';

      const timings: ClipTimings = {
        harvestMs: null,
        peerMs: null,
        uploadMs: null,
        downloadMs: null,
        totalMs: null,
        wonBy: null,
      };

      /* ------------------------------------------------------ peer route */
      const peerRun = async (): Promise<void> => {
        if (!wantsPeer) return;
        if (!link?.isOpen) {
          const message = 'Not connected to the referee.';
          timings.peerError = message;
          patchRoute(challengeId, 'peer', { state: 'failed', error: message });
          return;
        }
        patchRoute(challengeId, 'peer', { state: 'sending', pct: 0 });
        const startedAt = performance.now();
        const timeout = setTimeout(
          () =>
            patchRoute(challengeId, 'peer', {
              state: 'failed',
              error: 'Transfer timed out.',
            }),
          TRANSFER.clipTimeoutMs,
        );
        try {
          await link.sendClip(
            challengeId,
            segment.blob,
            {
              position: positionRef.current,
              mimeType: segment.mimeType,
              startWallClockMs: segment.startWallClockMs,
              durationMs: segment.durationMs,
            },
            (pct) => patchRoute(challengeId, 'peer', { pct }),
          );
          timings.peerMs = performance.now() - startedAt;
          patchRoute(challengeId, 'peer', { state: 'sent', pct: 100, ms: timings.peerMs });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Transfer failed.';
          timings.peerError = message;
          link.send({ t: 'clip-error', challengeId, cameraId, message });
          patchRoute(challengeId, 'peer', { state: 'failed', error: message });
        } finally {
          clearTimeout(timeout);
        }
      };

      /* --------------------------------------------------- storage route */
      const storageRun = async (): Promise<void> => {
        if (!wantsStorage) return;
        patchRoute(challengeId, 'storage', { state: 'sending', pct: 0 });
        try {
          const result = await uploadClip(
            code,
            challengeId,
            cameraId,
            segment.blob,
            segment.mimeType,
            (pct) => patchRoute(challengeId, 'storage', { pct }),
          );
          timings.uploadMs = result.uploadMs;
          patchRoute(challengeId, 'storage', {
            state: 'sent',
            pct: 100,
            ms: result.uploadMs,
          });

          // Publishing the URL is what tells the referee to download it.
          await patchClipMeta(code, challengeId, cameraId, {
            position: positionRef.current,
            mimeType: segment.mimeType,
            startWallClockMs: segment.startWallClockMs,
            durationMs: segment.durationMs,
            sizeBytes: segment.blob.size,
            storagePath: result.storagePath,
            storageUrl: result.downloadUrl,
            progressPct: 100,
          }).catch(() => undefined);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Upload failed.';
          timings.uploadError = message;
          patchRoute(challengeId, 'storage', { state: 'failed', error: message });
        }
      };

      await Promise.allSettled([peerRun(), storageRun()]);

      // Record what each route cost, whether it succeeded or not. A failed
      // route is a result too, and it is the one worth knowing about.
      const harvested = clipsRef.current.find((c) => c.challengeId === challengeId);
      timings.harvestMs = harvested?.harvestMs ?? null;
      await patchClipMeta(code, challengeId, cameraId, { timings }).catch(() => undefined);

      setStatus('recording');
    },
    [cameraId, code, patchRoute],
  );

  // Keep the refs pointing at the current handlers. Done in an effect rather
  // than during render; the link is open for many renders before a challenge
  // can arrive, so a one-render lag is never observable.
  useEffect(() => {
    sendSegmentRef.current = sendSegment;
    handleCollectRef.current = handleCollect;
  }, [handleCollect, sendSegment]);

  useEffect(() => {
    clipsRef.current = clips;
  }, [clips]);

  /**
   * The challenges table is the backstop for the challenge signal: if the data channel is
   * briefly down when CHALLENGE is tapped, the phone still sees the new
   * challenge document and harvests the clip, so the footage is not lost even
   * when the transfer has to be retried.
   */
  useEffect(() => {
    if (!started || !supabaseConfigured || !isValidCode(code)) return;
    const joinedAt = Date.now();
    try {
      return subscribeChallenges(code, (challenges) => {
        for (const ch of challenges) {
          if (ch.status !== 'collecting') continue;
          if (ch.createdAtMs < joinedAt - 5_000) continue; // ignore history
          void handleCollect(ch.id);
        }
      });
    } catch (err) {
      setFatal(err instanceof Error ? err.message : 'Could not watch for challenges.');
      return;
    }
  }, [code, handleCollect, started]);

  /* ------------------------------------------------------- local status poll */
  /**
   * Deliberately independent of the backend and of the referee link: whoever is
   * holding the phone must always be able to see whether it is actually
   * buffering, including when the network has gone away entirely.
   */
  useEffect(() => {
    if (!started) return;
    const tick = () => {
      const buffered = recorderRef.current?.availableMs ?? 0;
      setBufferedMs(buffered);
      linkRef.current?.send({
        t: 'status',
        status,
        batteryPct: battery.pct,
        charging: battery.charging,
        resolution: caps?.width && caps?.height ? `${caps.width}×${caps.height}` : null,
        frameRate: caps?.frameRate ?? null,
        bufferedMs: buffered,
      });
    };
    tick();
    const id = setInterval(tick, 1_000);
    return () => clearInterval(id);
  }, [battery.charging, battery.pct, caps, started, status]);

  /* ------------------------------------------------------- roster presence */
  /**
   * No heartbeat loop. Presence membership is the liveness signal — a phone
   * that locks, sleeps or leaves Wi-Fi drops off the channel and disappears
   * from the referee's roster on its own. This only pushes a new payload when
   * something the referee displays has actually changed.
   */
  useEffect(() => {
    if (!started) return;
    rosterRef.current?.update({
      status,
      batteryPct: battery.pct,
      charging: battery.charging,
    });
  }, [battery.charging, battery.pct, started, status]);

  /* ----------------------------------------------------------------- cleanup */
  useEffect(() => {
    const onUnload = () => rosterRef.current?.leave();
    window.addEventListener('pagehide', onUnload);
    return () => {
      window.removeEventListener('pagehide', onUnload);
      recorderRef.current?.stop();
      linkRef.current?.close();
      streamRef.current?.getTracks().forEach((t) => t.stop());
      rosterRef.current?.leave();
      rosterRef.current = null;
      if (supabaseConfigured) closeSignalingChannel(code);
    };
  }, [code]);

  const runSelfTest = async () => {
    const link = linkRef.current;
    if (!link?.isOpen) return;
    setProbing(true);
    setProbe(null);
    const startedAt = Date.now();
    try {
      await link.sendProbe(TRANSFER.probeBytes);
      setProbe({ bytes: TRANSFER.probeBytes, ms: Date.now() - startedAt });
    } catch {
      setProbe(null);
    } finally {
      setProbing(false);
    }
  };

  if (!isValidCode(code)) {
    return (
      <main className="mx-auto max-w-md p-6">
        <Banner tone="error" title="Bad session code">
          <Link to="/" className="underline">
            Go back and re-enter it
          </Link>
        </Banner>
      </main>
    );
  }

  /* ----------------------------------------------------------- position picker */
  if (!started) {
    return (
      <main className="mx-auto flex w-full max-w-md flex-col gap-4 px-4 pt-[max(1.5rem,var(--safe-top))] pb-[max(1.5rem,var(--safe-bottom))]">
        <header>
          <p className="text-xs font-semibold tracking-wider text-ink-400 uppercase">
            Session {code}
          </p>
          <h1 className="text-2xl font-black tracking-tight text-ink-200">
            Where is this phone?
          </h1>
          <p className="mt-1 text-sm text-ink-400">
            Mount the phone first, landscape, then pick its position. You cannot change it without
            rejoining.
          </p>
        </header>

        {permError && (
          <Banner tone="error" title={permError.message}>
            {permError.hint}
          </Banner>
        )}
        {fatal && <Banner tone="error">{fatal}</Banner>}

        {!mimeType && (
          <Banner tone="error" title="This browser cannot record video">
            Use Safari on iPhone (iOS 15 or later) or Chrome on Android.
          </Banner>
        )}

        <div className="grid grid-cols-1 gap-3">
          {POSITIONS.map((p) => {
            const isTaken = taken.has(p.id);
            return (
              <Button
                key={p.id}
                tone={isTaken ? 'ghost' : 'primary'}
                size="lg"
                disabled={isTaken || !mimeType}
                onClick={() => void start(p.id)}
                className="justify-between text-left"
              >
                <span className="flex w-full items-center justify-between gap-2">
                  <span>{p.label}</span>
                  <span className="text-xs font-normal opacity-70">
                    {isTaken ? 'in use' : p.group === 'baseline' ? 'best for lines' : 'depth'}
                  </span>
                </span>
              </Button>
            );
          })}
        </div>

        <Banner tone="info" title="Before you start">
          Plug into a power bank, set the screen brightness low, and keep this tab in the
          foreground. The phone cannot record while the browser is in the background.
        </Banner>

        <Panel title="No camera on this device?">
          <div className="flex flex-col gap-3 p-4">
            <p className="text-sm text-ink-400">
              Join with a simulated camera instead: an animated test pattern with a running clock,
              recorded and transferred through exactly the same pipeline. Use it to rehearse the
              whole flow on a laptop, or when a phone's camera will not open.
            </p>
            <div className="grid grid-cols-2 gap-2">
              {POSITIONS.map((p) => (
                <Button
                  key={p.id}
                  size="sm"
                  tone="ghost"
                  disabled={taken.has(p.id) || !mimeType}
                  onClick={() => void start(p.id, true)}
                >
                  Simulate {p.short}
                </Button>
              ))}
            </div>
          </div>
        </Panel>

        <Link to="/" className="text-center text-sm text-sky-signal hover:underline">
          ← Leave
        </Link>
      </main>
    );
  }

  /* ------------------------------------------------------------ live recording */
  const linkLabel: Record<LinkState, string> = {
    idle: 'not connected',
    connecting: 'connecting to referee…',
    open: 'connected to referee',
    reconnecting: 'reconnecting…',
    failed: 'connection failed',
    closed: 'disconnected',
  };

  const displayStatus: CameraStatus =
    status === 'error' ? 'error' : linkState === 'open' ? status : 'disconnected';

  const probeMbps =
    probe && probe.ms > 0 ? ((probe.bytes * 8) / (probe.ms / 1000) / 1_000_000).toFixed(1) : null;

  return (
    <main className="mx-auto flex w-full max-w-md flex-col gap-4 px-4 pt-[max(1rem,var(--safe-top))] pb-[max(1.5rem,var(--safe-bottom))]">
      <header className="flex items-center justify-between gap-2">
        <div>
          <p className="text-xs font-semibold tracking-wider text-ink-400 uppercase">
            {code} · {POSITIONS.find((p) => p.id === position)?.label}
          </p>
          <p className="text-sm text-ink-400">
            {linkLabel[linkState]} ·{' '}
            {transport === 'both'
              ? 'direct + upload'
              : transport === 'storage'
                ? 'upload only'
                : 'direct only'}
          </p>
        </div>
        <Link to="/" className="text-sm text-sky-signal hover:underline">
          Leave
        </Link>
      </header>

      <div className="py-2">
        <StatusLight
          status={displayStatus}
          detail={
            displayStatus === 'recording'
              ? `${(bufferedMs / 1000).toFixed(0)}s buffered · guaranteed ${BUFFER.staggerMs / 1000}s`
              : displayStatus === 'disconnected'
                ? `Still recording — ${(bufferedMs / 1000).toFixed(0)}s buffered on this phone. The referee cannot reach it; clips are being saved here and can be sent or exported once it reconnects.`
                : undefined
          }
        />
      </div>

      {fatal && <Banner tone="error">{fatal}</Banner>}

      {simulated && (
        <Banner tone="warn" title="Simulated camera">
          This phone is sending a generated test pattern, not real footage. Rejoin without
          simulation before using it to decide a real line call.
        </Banner>
      )}

      {!wakeLock.supported && (
        <Banner tone="warn" title="This phone cannot keep its own screen awake">
          Set Settings → Display &amp; Brightness → Auto-Lock to <strong>Never</strong> before the
          match. If the screen sleeps, recording stops.
        </Banner>
      )}

      {/* Monitor preview, small: a big preview costs battery for no benefit. */}
      <video
        ref={videoRef}
        muted
        playsInline
        className="aspect-video w-full rounded-xl bg-black object-cover"
      />

      <div className="grid grid-cols-2 gap-2">
        <Stat
          label="Capture"
          value={caps?.width ? `${caps.width}×${caps.height} @${caps.frameRate ?? '?'}` : '—'}
        />
        <Stat label="Codec" value={(caps?.mimeType ?? '').includes('mp4') ? 'mp4' : 'webm'} />
        <Stat
          label="Battery"
          value={battery.pct === null ? 'n/a' : `${battery.pct}%${battery.charging ? ' ⚡' : ''}`}
          tone={battery.pct !== null && battery.pct < 25 && !battery.charging ? 'bad' : 'default'}
        />
        <Stat
          label="Clock offset"
          value={clockOffset === null ? '—' : `${clockOffset > 0 ? '+' : ''}${Math.round(clockOffset)} ms`}
        />
        <Stat label="Screen lock" value={wakeLock.held ? 'held' : 'not held'} tone={wakeLock.held ? 'good' : 'warn'} />
        <Stat label="Buffered" value={`${(bufferedMs / 1000).toFixed(0)}s`} />
      </div>

      <Panel title="Connection self-test">
        <div className="flex flex-col gap-3 p-4">
          <p className="text-sm text-ink-400">
            Run this once on the venue's Wi-Fi, before the first match. It pushes{' '}
            {formatBytes(TRANSFER.probeBytes)} to the referee and times it. If it fails here, clips
            will not transfer during a challenge — put all devices on a phone hotspot instead.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              tone="neutral"
              onClick={() => void runSelfTest()}
              disabled={probing || linkState !== 'open'}
            >
              {probing ? 'Testing…' : 'Run self-test'}
            </Button>
            {probe && (
              <span className="text-sm text-lime-signal">
                {formatBytes(probe.bytes)} in {probe.ms} ms{probeMbps ? ` · ${probeMbps} Mbit/s` : ''}
              </span>
            )}
            {!probe && linkState !== 'open' && (
              <span className="text-sm text-amber-signal">Waiting for the referee link.</span>
            )}
          </div>
        </div>
      </Panel>

      {clips.length > 0 && (
        <Panel title="Clips sent">
          <ul className="divide-y divide-ink-700/70">
            {clips.map((c) => {
              const failed =
                (c.peer.state === 'failed' || c.peer.state === 'idle') &&
                (c.storage.state === 'failed' || c.storage.state === 'idle');
              const routes: [string, Route][] = [
                ['direct', c.peer],
                ['upload', c.storage],
              ];
              return (
                <li key={c.challengeId} className="flex flex-col gap-2 p-3">
                  <div className="flex items-center justify-between gap-2 text-sm">
                    <span className="tnum text-ink-400">
                      {new Date(c.segment.startWallClockMs).toLocaleTimeString()} ·{' '}
                      {(c.segment.durationMs / 1000).toFixed(1)}s ·{' '}
                      {formatBytes(c.segment.blob.size)}
                    </span>
                    <span className="tnum text-xs text-ink-400">
                      harvest {c.harvestMs.toFixed(0)}ms
                    </span>
                  </div>

                  {routes.map(([label, route]) =>
                    route.state === 'idle' ? null : (
                      <div key={label} className="flex flex-col gap-1">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="font-semibold tracking-wide text-ink-400 uppercase">
                            {label}
                          </span>
                          <span className={`tnum font-semibold ${routeTone(route)}`}>
                            {route.state === 'sending'
                              ? `${route.pct}%`
                              : route.state === 'sent'
                                ? `${(route.ms ?? 0).toFixed(0)} ms · ${(
                                    (c.segment.blob.size * 8) /
                                    (((route.ms ?? 1) / 1000) * 1e6)
                                  ).toFixed(1)} Mbit/s`
                                : 'failed'}
                          </span>
                        </div>
                        {route.state === 'sending' && (
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-ink-700">
                            <div
                              className="h-full bg-amber-signal transition-[width] duration-200"
                              style={{ width: `${route.pct}%` }}
                            />
                          </div>
                        )}
                        {route.error && <p className="text-xs text-red-signal">{route.error}</p>}
                      </div>
                    ),
                  )}

                  {failed && (
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        tone="neutral"
                        onClick={() => void sendSegment(c.challengeId, c.segment)}
                      >
                        Send again
                      </Button>
                      <Button
                        size="sm"
                        tone="ghost"
                        onClick={() =>
                          downloadBlob(
                            c.segment.blob,
                            `replaypost-${positionRef.current}-${c.challengeId}.${fileExtensionFor(c.segment.mimeType)}`,
                          )
                        }
                      >
                        Save to device
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </Panel>
      )}

      <Panel
        title="Battery &amp; heat"
        action={
          <Button size="sm" tone="ghost" onClick={() => setShowTips((s) => !s)}>
            {showTips ? 'hide' : 'show'}
          </Button>
        }
      >
        {showTips && (
          <ul className="flex list-disc flex-col gap-2 p-4 pl-8 text-sm text-ink-400">
            {BATTERY_TIPS.map((tip) => (
              <li key={tip}>{tip}</li>
            ))}
          </ul>
        )}
      </Panel>
    </main>
  );
}
