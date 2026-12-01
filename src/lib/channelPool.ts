import type { RealtimeChannel, RealtimeChannelOptions } from '@supabase/supabase-js';
import { requireSupabase } from './supabase';

/**
 * CHANNEL POOL
 * ============
 * One Realtime channel per topic per tab, reference counted, with a deferred
 * release.
 *
 * Two problems this solves, both of which bit during the Supabase port:
 *
 * 1. DUPLICATE TOPICS. The referee's roster and anything else wanting
 *    `session:{code}` would otherwise each open their own channel on the same
 *    topic, doubling Presence entries and delivering every broadcast twice.
 *
 * 2. TEARDOWN RACES. React StrictMode mounts, unmounts and remounts every
 *    component in development. Creating a channel in an effect and calling
 *    `removeChannel` in its cleanup means the channel is destroyed and
 *    recreated within the same tick, and `removeChannel` is async — the
 *    in-flight teardown from the first mount can land after the second mount
 *    has already subscribed, leaving a tab with no live channels and no error.
 *    That is exactly what happened here: the referee showed an empty camera
 *    roster with a clean console.
 *
 *    Holding a released channel for a moment before actually removing it means
 *    a remount re-acquires the SAME live channel instead of racing a dying one.
 *    This is not a StrictMode workaround — any route change or re-render that
 *    briefly drops a subscription benefits from it.
 */

/** How long a channel survives with no holders before it is really removed. */
const LINGER_MS = 2_000;

interface Entry {
  channel: RealtimeChannel;
  refs: number;
  removeTimer: ReturnType<typeof setTimeout> | null;
  subscribed: boolean;
}

const pool = new Map<string, Entry>();

export interface PooledChannel {
  channel: RealtimeChannel;
  /** True when this call created the channel, so bindings are attached once. */
  isNew: boolean;
  release: () => void;
}

/**
 * `configure` runs ONCE, on the call that creates the channel, before it is
 * subscribed — bindings must be attached there, because Realtime ignores
 * handlers added after `subscribe()`.
 */
export function acquireChannel(
  topic: string,
  options: RealtimeChannelOptions,
  configure: (channel: RealtimeChannel) => void,
  onStatus?: (status: string, err?: Error) => void,
): PooledChannel {
  const existing = pool.get(topic);

  if (existing) {
    if (existing.removeTimer) {
      clearTimeout(existing.removeTimer);
      existing.removeTimer = null;
    }
    existing.refs += 1;
    // A late acquirer missed the join, so replay it. Without this, code that
    // does its setup in the SUBSCRIBED callback silently never runs when it
    // happens to be the second holder of a channel.
    if (existing.subscribed && onStatus) {
      queueMicrotask(() => onStatus('SUBSCRIBED'));
    }
    return {
      channel: existing.channel,
      isNew: false,
      release: () => releaseChannel(topic),
    };
  }

  const channel = requireSupabase().channel(topic, options);
  const entry: Entry = { channel, refs: 1, removeTimer: null, subscribed: false };
  pool.set(topic, entry);

  configure(channel);
  channel.subscribe((status, err) => {
    if (status === 'SUBSCRIBED') entry.subscribed = true;
    onStatus?.(status, err instanceof Error ? err : undefined);
  });

  return { channel, isNew: true, release: () => releaseChannel(topic) };
}

function releaseChannel(topic: string): void {
  const entry = pool.get(topic);
  if (!entry) return;
  entry.refs -= 1;
  if (entry.refs > 0 || entry.removeTimer) return;

  entry.removeTimer = setTimeout(() => {
    const current = pool.get(topic);
    // A remount during the linger window re-acquired it; leave it alone.
    if (!current || current.refs > 0) return;
    pool.delete(topic);
    void requireSupabase().removeChannel(current.channel);
  }, LINGER_MS);
}

/** True once the channel has actually joined, so sends do not fall back to REST. */
export function isSubscribed(topic: string): boolean {
  return pool.get(topic)?.subscribed ?? false;
}

export function channelFor(topic: string): RealtimeChannel | null {
  return pool.get(topic)?.channel ?? null;
}
