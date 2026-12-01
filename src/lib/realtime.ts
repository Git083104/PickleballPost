import type { RealtimePostgresChangesPayload } from '@supabase/supabase-js';
import { acquireChannel } from './channelPool';
import { requireSupabase } from './supabase';

/**
 * REALTIME TABLE SUBSCRIPTIONS
 * ============================
 * Firestore's `onSnapshot` hands you the current contents and then every
 * change. Supabase Realtime only delivers CHANGES — the initial state is a
 * separate query — and that difference has a race in it that is easy to get
 * wrong and miserable to debug:
 *
 *   fetch rows ─────────────► (a row changes here, seen by nobody)
 *                subscribe ─────────────►
 *
 * Anything that happens between the fetch returning and the subscription being
 * live is lost, and the UI silently shows stale data until the next write.
 *
 * So the order here is deliberately the other way round:
 *
 *   1. subscribe first, buffering every event that arrives
 *   2. then fetch the initial rows
 *   3. replay the buffer on top of the snapshot, keyed by primary key
 *   4. emit, and keep emitting on every later event
 *
 * A duplicate event is harmless because the map is keyed, so replaying is
 * always safe. A missed event is not, which is why it is done in this order.
 */

interface SubscribeOptions<Row, T> {
  table: string;
  /** Column used to scope to one session, e.g. `session_code`. */
  filterColumn: string;
  filterValue: string;
  /** Stable identity for a row, so updates replace rather than duplicate. */
  key: (row: Row) => string;
  /** Database row -> the shape the app uses. */
  map: (row: Row) => T;
  onChange: (rows: T[]) => void;
  onError?: (err: Error) => void;
  /** Applied to the initial fetch and to the emitted array. */
  sort?: (a: T, b: T) => number;
}

export function subscribeTable<Row extends Record<string, unknown>, T>(
  opts: SubscribeOptions<Row, T>,
): () => void {
  const supabase = requireSupabase();
  const rows = new Map<string, Row>();

  let primed = false;
  const buffered: RealtimePostgresChangesPayload<Row>[] = [];
  let closed = false;

  const emit = () => {
    const mapped = [...rows.values()].map(opts.map);
    if (opts.sort) mapped.sort(opts.sort);
    opts.onChange(mapped);
  };

  const apply = (payload: RealtimePostgresChangesPayload<Row>) => {
    if (payload.eventType === 'DELETE') {
      // Postgres only guarantees the primary key in `old` for deletes.
      const old = payload.old as Row;
      for (const [k, v] of rows) {
        if (opts.key(v) === opts.key({ ...v, ...old })) {
          rows.delete(k);
          break;
        }
      }
      return;
    }
    const row = payload.new as Row;
    rows.set(opts.key(row), row);
  };

  const { release } = acquireChannel(
    `table:${opts.table}:${opts.filterColumn}:${opts.filterValue}`,
    { config: {} },
    (channel) => {
      channel.on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: opts.table,
          filter: `${opts.filterColumn}=eq.${opts.filterValue}`,
        },
        (payload) => {
          const typed = payload as RealtimePostgresChangesPayload<Row>;
          if (closed) return;
          if (!primed) {
            buffered.push(typed);
            return;
          }
          apply(typed);
          emit();
        },
      );
    },
    (status, err) => {
      if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        opts.onError?.(
          err ??
            new Error(
              `Realtime subscription to "${opts.table}" ${status}. Is the table in the supabase_realtime publication? See supabase/migrations.`,
            ),
        );
      }
      if (status !== 'SUBSCRIBED' || primed || closed) return;

      // Only now is it safe to take the snapshot: anything that changes from
      // here on is already being captured in `buffered`.
      void (async () => {
        const { data, error } = await supabase
          .from(opts.table)
          .select('*')
          .eq(opts.filterColumn, opts.filterValue);

        if (closed) return;
        if (error) {
          opts.onError?.(new Error(error.message));
          return;
        }
        for (const row of (data ?? []) as Row[]) rows.set(opts.key(row), row);
        for (const payload of buffered) apply(payload);
        buffered.length = 0;
        primed = true;
        emit();
      })();
    },
  );

  return () => {
    closed = true;
    release();
  };
}

/**
 * Subscribe to a single row by primary key. Same ordering discipline as above.
 */
export function subscribeRow<Row extends Record<string, unknown>, T>(opts: {
  table: string;
  keyColumn: string;
  keyValue: string;
  map: (row: Row) => T;
  onChange: (row: T | null) => void;
  onError?: (err: Error) => void;
  /** Used instead of a plain select when reads go through an RPC. */
  fetch?: () => Promise<Row | null>;
}): () => void {
  const supabase = requireSupabase();
  let primed = false;
  let closed = false;
  const buffered: RealtimePostgresChangesPayload<Row>[] = [];

  const handle = (payload: RealtimePostgresChangesPayload<Row>) => {
    if (payload.eventType === 'DELETE') {
      opts.onChange(null);
      return;
    }
    opts.onChange(opts.map(payload.new as Row));
  };

  const { release } = acquireChannel(
    `row:${opts.table}:${opts.keyColumn}:${opts.keyValue}`,
    { config: {} },
    (channel) => {
      channel.on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: opts.table,
          filter: `${opts.keyColumn}=eq.${opts.keyValue}`,
        },
        (payload) => {
          const typed = payload as RealtimePostgresChangesPayload<Row>;
          if (closed) return;
          if (!primed) {
            buffered.push(typed);
            return;
          }
          handle(typed);
        },
      );
    },
    (status, err) => {
      if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        opts.onError?.(err ?? new Error(`Realtime ${status}`));
      }
      if (status !== 'SUBSCRIBED' || primed || closed) return;

      void (async () => {
        try {
          let row: Row | null;
          if (opts.fetch) {
            row = await opts.fetch();
          } else {
            const { data, error } = await supabase
              .from(opts.table)
              .select('*')
              .eq(opts.keyColumn, opts.keyValue)
              .maybeSingle();
            if (error) throw new Error(error.message);
            row = (data as Row) ?? null;
          }
          if (closed) return;
          primed = true;
          opts.onChange(row ? opts.map(row) : null);
          for (const payload of buffered) handle(payload);
          buffered.length = 0;
        } catch (err) {
          if (!closed) opts.onError?.(err instanceof Error ? err : new Error(String(err)));
        }
      })();
    },
  );

  return () => {
    closed = true;
    release();
  };
}
