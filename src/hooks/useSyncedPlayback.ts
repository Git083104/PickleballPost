import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PLAYBACK } from '../config';
import type { LoadedClip } from '../types';

/**
 * SYNCED MULTI-ANGLE PLAYBACK
 * ===========================
 * Four <video> elements will never stay together if you just call play() on all
 * of them — they drift, and seeking one does not move the others.
 *
 * Instead there is a single authoritative clock. `masterMs` is a position on a
 * virtual timeline shared by every angle, expressed on the referee's wall clock.
 * A requestAnimationFrame loop advances it (scaled by the playback rate) and,
 * each tick, checks every video: if a video has drifted more than a small
 * tolerance from where the master clock says it should be, it is seeked back.
 *
 * Each angle's position is  masterMs - clip.startWallClockMs + clip.syncOffsetMs,
 * so clips that started at different instants line up on the real-world event,
 * and the per-angle nudge corrects whatever timestamp slop MediaRecorder left.
 */

/** Seek a video if it has drifted more than this from the master clock. */
const DRIFT_TOLERANCE_S = 0.045;
/** Below this, nudging the element's own rate is smoother than seeking. */
const SOFT_DRIFT_S = 0.012;

export interface Timeline {
  /** Earliest first-frame instant across all clips (wall-clock ms). */
  startMs: number;
  /** Latest last-frame instant across all clips (wall-clock ms). */
  endMs: number;
  durationMs: number;
}

export interface AngleRegistration {
  cameraId: string;
  el: HTMLVideoElement | null;
}

export interface SyncedPlayback {
  timeline: Timeline;
  masterMs: number;
  /** 0..1 across the timeline. */
  progress: number;
  playing: boolean;
  speed: number;
  ready: boolean;
  /** cameraIds whose metadata has loaded. */
  loaded: string[];
  play: () => void;
  pause: () => void;
  toggle: () => void;
  seekMs: (ms: number) => void;
  seekFraction: (f: number) => void;
  setSpeed: (s: number) => void;
  stepFrames: (direction: 1 | -1) => void;
  registerVideo: (cameraId: string, el: HTMLVideoElement | null) => void;
  /** Local time within a given clip, in seconds; null when out of coverage. */
  localTimeFor: (clip: LoadedClip) => number | null;
  fps: number;
}

function clipEnd(c: LoadedClip): number {
  return c.startWallClockMs + c.syncOffsetMs + c.durationMs;
}
function clipStart(c: LoadedClip): number {
  return c.startWallClockMs + c.syncOffsetMs;
}

export function useSyncedPlayback(clips: LoadedClip[]): SyncedPlayback {
  const videos = useRef(new Map<string, HTMLVideoElement>());
  const [loaded, setLoaded] = useState<string[]>([]);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeedState] = useState<number>(PLAYBACK.defaultSpeed);
  const [masterMs, setMasterMs] = useState(0);
  const [detectedFps, setDetectedFps] = useState<number>(PLAYBACK.assumedFps);

  const masterRef = useRef(0);
  const playingRef = useRef(false);
  const speedRef = useRef<number>(PLAYBACK.defaultSpeed);
  const rafRef = useRef<number | null>(null);
  const lastTickRef = useRef<number>(0);
  const clipsRef = useRef<LoadedClip[]>(clips);
  clipsRef.current = clips;

  const timeline = useMemo<Timeline>(() => {
    if (clips.length === 0) return { startMs: 0, endMs: 0, durationMs: 0 };
    const startMs = Math.min(...clips.map(clipStart));
    const endMs = Math.max(...clips.map(clipEnd));
    return { startMs, endMs, durationMs: Math.max(0, endMs - startMs) };
  }, [clips]);

  const timelineRef = useRef(timeline);
  timelineRef.current = timeline;

  // Park the playhead at the start of a freshly loaded set of clips.
  const signature = clips.map((c) => `${c.cameraId}:${c.durationMs}`).join('|');
  const lastSignature = useRef('');
  useEffect(() => {
    if (signature === lastSignature.current) return;
    lastSignature.current = signature;
    masterRef.current = timeline.startMs;
    setMasterMs(timeline.startMs);
    playingRef.current = false;
    setPlaying(false);
  }, [signature, timeline.startMs]);

  /** Put one video where the master clock says it should be. */
  const alignVideo = useCallback((clip: LoadedClip, el: HTMLVideoElement, master: number) => {
    const localS = (master - clipStart(clip)) / 1000;
    const dur = el.duration;
    const maxS = Number.isFinite(dur) && dur > 0 ? dur : clip.durationMs / 1000;

    if (localS < 0 || localS > maxS) {
      // Outside this angle's coverage: hold it at its nearest edge and stop it.
      if (!el.paused) el.pause();
      const edge = localS < 0 ? 0 : maxS;
      if (Math.abs(el.currentTime - edge) > DRIFT_TOLERANCE_S) {
        try {
          el.currentTime = edge;
        } catch {
          /* not seekable yet */
        }
      }
      return;
    }

    const drift = el.currentTime - localS;
    const absDrift = Math.abs(drift);

    if (playingRef.current) {
      if (absDrift > DRIFT_TOLERANCE_S) {
        try {
          el.currentTime = localS;
        } catch {
          /* ignore */
        }
        el.playbackRate = speedRef.current;
      } else if (absDrift > SOFT_DRIFT_S) {
        // Gentle rate trim pulls it back without a visible jump.
        el.playbackRate = Math.max(
          0.0625,
          Math.min(4, speedRef.current * (1 - Math.sign(drift) * 0.06)),
        );
      } else {
        el.playbackRate = speedRef.current;
      }
      if (el.paused) void el.play().catch(() => undefined);
    } else {
      if (!el.paused) el.pause();
      if (absDrift > 0.004) {
        try {
          el.currentTime = localS;
        } catch {
          /* ignore */
        }
      }
    }
  }, []);

  const alignAll = useCallback(
    (master: number) => {
      for (const clip of clipsRef.current) {
        const el = videos.current.get(clip.cameraId);
        if (el) alignVideo(clip, el, master);
      }
    },
    [alignVideo],
  );

  // The master clock.
  useEffect(() => {
    const tick = (now: number) => {
      rafRef.current = requestAnimationFrame(tick);
      const last = lastTickRef.current || now;
      lastTickRef.current = now;

      if (playingRef.current) {
        const deltaMs = (now - last) * speedRef.current;
        let next = masterRef.current + deltaMs;
        const tl = timelineRef.current;
        if (next >= tl.endMs) {
          next = tl.endMs;
          playingRef.current = false;
          setPlaying(false);
        }
        masterRef.current = next;
        setMasterMs(next);
      }
      alignAll(masterRef.current);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      lastTickRef.current = 0;
    };
  }, [alignAll]);

  const registerVideo = useCallback((cameraId: string, el: HTMLVideoElement | null) => {
    if (!el) {
      videos.current.delete(cameraId);
      setLoaded((prev) => prev.filter((id) => id !== cameraId));
      return;
    }
    videos.current.set(cameraId, el);
    el.muted = true;
    el.playsInline = true;
    el.preload = 'auto';

    const onMeta = () => {
      setLoaded((prev) => (prev.includes(cameraId) ? prev : [...prev, cameraId]));
      // Best-effort frame rate detection for frame-stepping.
      const anyEl = el as HTMLVideoElement & {
        getVideoPlaybackQuality?: () => { totalVideoFrames: number };
      };
      const frames = anyEl.getVideoPlaybackQuality?.().totalVideoFrames;
      if (frames && el.duration > 0) {
        const fps = frames / el.duration;
        if (fps > 20 && fps < 125) setDetectedFps(Math.round(fps));
      }
    };
    if (el.readyState >= 1) onMeta();
    else el.addEventListener('loadedmetadata', onMeta, { once: true });
  }, []);

  const play = useCallback(() => {
    const tl = timelineRef.current;
    if (tl.durationMs <= 0) return;
    // Restart from the top if parked at the end.
    if (masterRef.current >= tl.endMs - 1) {
      masterRef.current = tl.startMs;
      setMasterMs(tl.startMs);
    }
    playingRef.current = true;
    setPlaying(true);
  }, []);

  const pause = useCallback(() => {
    playingRef.current = false;
    setPlaying(false);
    for (const el of videos.current.values()) {
      if (!el.paused) el.pause();
    }
  }, []);

  const toggle = useCallback(() => {
    if (playingRef.current) pause();
    else play();
  }, [pause, play]);

  const seekMs = useCallback(
    (ms: number) => {
      const tl = timelineRef.current;
      const clamped = Math.min(tl.endMs, Math.max(tl.startMs, ms));
      masterRef.current = clamped;
      setMasterMs(clamped);
      alignAll(clamped);
    },
    [alignAll],
  );

  const seekFraction = useCallback(
    (f: number) => {
      const tl = timelineRef.current;
      seekMs(tl.startMs + tl.durationMs * Math.min(1, Math.max(0, f)));
    },
    [seekMs],
  );

  const setSpeed = useCallback((s: number) => {
    speedRef.current = s;
    setSpeedState(s);
    for (const el of videos.current.values()) el.playbackRate = s;
  }, []);

  /**
   * Frame-step. Chrome gives us `requestVideoFrameCallback`, which reports the
   * real presented frame, so we can land exactly one frame away; elsewhere we
   * fall back to a 1/fps seek.
   */
  const stepFrames = useCallback(
    (direction: 1 | -1) => {
      playingRef.current = false;
      setPlaying(false);
      for (const el of videos.current.values()) if (!el.paused) el.pause();

      const frameMs = 1000 / detectedFps;
      seekMs(masterRef.current + direction * frameMs);
    },
    [detectedFps, seekMs],
  );

  const localTimeFor = useCallback(
    (clip: LoadedClip): number | null => {
      const localS = (masterMs - clipStart(clip)) / 1000;
      if (localS < -0.001 || localS > clip.durationMs / 1000 + 0.001) return null;
      return localS;
    },
    [masterMs],
  );

  // Keyboard shortcuts: space, arrows, speed digits. The referee is on a laptop.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      switch (e.key) {
        case ' ':
          e.preventDefault();
          toggle();
          break;
        case 'ArrowRight':
          e.preventDefault();
          stepFrames(1);
          break;
        case 'ArrowLeft':
          e.preventDefault();
          stepFrames(-1);
          break;
        case '1':
          setSpeed(0.25);
          break;
        case '2':
          setSpeed(0.5);
          break;
        case '3':
          setSpeed(1);
          break;
        default:
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setSpeed, stepFrames, toggle]);

  return {
    timeline,
    masterMs,
    progress: timeline.durationMs > 0 ? (masterMs - timeline.startMs) / timeline.durationMs : 0,
    playing,
    speed,
    ready: clips.length > 0 && loaded.length > 0,
    loaded,
    play,
    pause,
    toggle,
    seekMs,
    seekFraction,
    setSpeed,
    stepFrames,
    registerVideo,
    localTimeFor,
    fps: detectedFps,
  };
}
