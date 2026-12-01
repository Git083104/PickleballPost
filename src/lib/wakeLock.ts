import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Screen Wake Lock.
 *
 * A phone that sleeps stops recording, so this is not a nicety. The lock is
 * released by the browser whenever the page is hidden, so it has to be
 * re-acquired on `visibilitychange` — the single most common reason a
 * "keep the screen on" implementation quietly stops working.
 *
 * iOS Safari 16.4+ supports this; older iOS does not, hence `supported`, which
 * the camera screen uses to tell the user to set Auto-Lock to Never instead.
 */

type SentinelLike = { released: boolean; release: () => Promise<void>; onrelease: unknown };

export function useWakeLock(active: boolean) {
  const sentinel = useRef<SentinelLike | null>(null);
  const [held, setHeld] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const supported =
    typeof navigator !== 'undefined' && 'wakeLock' in navigator && window.isSecureContext;

  const acquire = useCallback(async () => {
    if (!supported) return;
    if (sentinel.current && !sentinel.current.released) return;
    try {
      const wl = (navigator as Navigator & {
        wakeLock: { request: (type: 'screen') => Promise<SentinelLike> };
      }).wakeLock;
      const s = await wl.request('screen');
      sentinel.current = s;
      setHeld(true);
      setError(null);
      (s as unknown as { addEventListener: (t: string, f: () => void) => void }).addEventListener(
        'release',
        () => setHeld(false),
      );
    } catch (err) {
      setHeld(false);
      setError(err instanceof Error ? err.message : 'Wake lock refused');
    }
  }, [supported]);

  const release = useCallback(async () => {
    const s = sentinel.current;
    sentinel.current = null;
    setHeld(false);
    if (s && !s.released) await s.release().catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!active) {
      void release();
      return;
    }
    void acquire();

    // The browser drops the lock on backgrounding; take it again on return.
    const onVisible = () => {
      if (document.visibilityState === 'visible' && active) void acquire();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [acquire, active, release]);

  useEffect(() => () => void release(), [release]);

  return { supported, held, error };
}
