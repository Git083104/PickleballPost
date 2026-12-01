import type { RealtimeChannel } from '@supabase/supabase-js';
import type { CameraDoc, CameraStatus, SessionDoc, TransportMode } from '../types';
import { acquireChannel } from './channelPool';
import { subscribeRow } from './realtime';
import { requireSupabase } from './supabase';

/**
 * Sessions, and the camera roster.
 *
 * There is no auth: knowing the 4-character code is the whole entry condition,
 * which is the right trade for a 90-minute tournament pilot and is spelled out
 * in the README and the RLS policies.
 *
 * THE ROSTER IS NOT A TABLE. It lives in Realtime Presence, so a phone that
 * walks out of range or locks its screen simply leaves the channel and vanishes
 * from the referee's list. That replaces a heartbeat write every three seconds
 * per camera plus a staleness timer on the referee — less code, far fewer
 * writes, and the disconnect detection is the transport's job rather than ours.
 */

/**
 * Crockford-style base32 without I, L, O, U, 0 and 1 — the characters people
 * misread or mistype when a code is shouted across a court.
 */
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';

export function generateCode(length = 4): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return out;
}

export function normalizeCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .slice(0, 4);
}

export function isValidCode(code: string): boolean {
  return /^[0-9A-Z]{4}$/.test(code);
}

interface SessionRow {
  [key: string]: unknown;
  code: string;
  court_number: string;
  created_at: string;
  active: boolean;
  transport: TransportMode;
}

function toSession(row: SessionRow): SessionDoc {
  return {
    code: row.code,
    courtNumber: row.court_number ?? '',
    createdAt: new Date(row.created_at).getTime(),
    active: row.active ?? true,
    transport: row.transport ?? 'peer',
  };
}

/** Creates a session, retrying on the (unlikely) code collision. */
export async function createSession(
  courtNumber: string,
  transport: TransportMode = 'peer',
): Promise<string> {
  const supabase = requireSupabase();
  for (let attempt = 0; attempt < 8; attempt++) {
    const code = generateCode();
    const { error } = await supabase
      .from('sessions')
      .insert({ code, court_number: courtNumber, active: true, transport });

    if (!error) return code;
    // 23505 = unique_violation: that code is taken, try another.
    if (error.code !== '23505') {
      throw new Error(
        `Could not create the session: ${error.message}. If this mentions a policy or a missing relation, the schema in supabase/migrations has not been run yet.`,
      );
    }
  }
  throw new Error('Could not allocate a session code. Try again.');
}

/**
 * Looked up through an RPC rather than a select, so that finding a session
 * requires knowing its code.
 */
export async function getSession(code: string): Promise<SessionDoc | null> {
  const supabase = requireSupabase();
  const { data, error } = await supabase.rpc('get_session', { p_code: code });
  if (error) throw new Error(error.message);
  const row = (Array.isArray(data) ? data[0] : data) as SessionRow | null;
  // No match yields a row of NULLs, not an absent row — see `nullRow` below.
  return nullRow(row) ? null : toSession(row!);
}

/**
 * `get_session` returns `public.sessions`, and a composite-returning function
 * yields a row of NULLs when nothing matches. PostgREST renders that as
 * `{"code": null, ...}`, which is a truthy object. Treating it as a hit would
 * let a camera "join" a session that does not exist.
 */
function nullRow(row: SessionRow | null): boolean {
  return !row || row.code === null || row.code === undefined;
}

export function subscribeSession(
  code: string,
  onChange: (session: SessionDoc | null) => void,
  onError?: (err: Error) => void,
): () => void {
  return subscribeRow<SessionRow, SessionDoc>({
    table: 'sessions',
    keyColumn: 'code',
    keyValue: code,
    map: toSession,
    onChange,
    onError,
    fetch: async () => {
      const supabase = requireSupabase();
      const { data, error } = await supabase.rpc('get_session', { p_code: code });
      if (error) throw new Error(error.message);
      const row = (Array.isArray(data) ? data[0] : data) as SessionRow | null;
      return nullRow(row) ? null : row;
    },
  });
}

export async function setCourtNumber(code: string, courtNumber: string): Promise<void> {
  const { error } = await requireSupabase()
    .from('sessions')
    .update({ court_number: courtNumber })
    .eq('code', code);
  if (error) throw new Error(error.message);
}

export async function setTransport(code: string, transport: TransportMode): Promise<void> {
  const { error } = await requireSupabase()
    .from('sessions')
    .update({ transport })
    .eq('code', code);
  if (error) throw new Error(error.message);
}

export async function closeSession(code: string): Promise<void> {
  const { error } = await requireSupabase()
    .from('sessions')
    .update({ active: false })
    .eq('code', code);
  if (error) throw new Error(error.message);
}

export function newCameraId(): string {
  return `cam-${generateCode(6).toLowerCase()}`;
}

/* ------------------------------------------------------------- the roster -- */

/** Shared Presence + Broadcast channel for one session. */
export const sessionChannelName = (code: string) => `session:${code}`;

export type CameraPresence = Omit<CameraDoc, 'lastHeartbeat'>;

/**
 * Joins the session channel and publishes this camera's state into Presence.
 *
 * The returned `update` merges a patch and re-tracks it; Presence replaces the
 * whole payload per client, so the current state is kept here rather than being
 * read back from the server.
 */
export function joinRoster(
  code: string,
  cameraId: string,
  initial: CameraPresence,
): {
  channel: RealtimeChannel;
  update: (patch: Partial<CameraPresence>) => void;
  leave: () => void;
} {
  let state: CameraPresence = { ...initial };
  let tracking = false;

  const { channel, release } = acquireChannel(
    sessionChannelName(code),
    { config: { presence: { key: cameraId } } },
    () => undefined,
    (status) => {
      if (status === 'SUBSCRIBED' && !tracking) {
        tracking = true;
        void channel.track(state);
      }
    },
  );

  return {
    channel,
    update: (patch) => {
      state = { ...state, ...patch };
      if (tracking) void channel.track(state);
    },
    leave: () => {
      tracking = false;
      void channel.untrack();
      release();
    },
  };
}

/**
 * Referee side: watch who is on the court right now.
 *
 * Presence gives the full roster on join (the `sync` event) and then every
 * join/leave, so there is no initial-fetch race and nothing to time out.
 */
export function subscribeCameras(
  code: string,
  onChange: (cameras: CameraDoc[]) => void,
  onError?: (err: Error) => void,
  /**
   * Presence key for this tab's channel. A camera MUST pass its own id: the key
   * is fixed when the channel is created, and the camera screen watches the
   * roster (to grey out taken positions) before it joins it, so the watcher is
   * usually what creates the channel.
   */
  presenceKey?: string,
): () => void {
  const key = presenceKey ?? `ref-${Math.random().toString(36).slice(2, 8)}`;

  /**
   * Assigned only after `acquireChannel` returns, but the presence handlers it
   * binds — and the subscribe callback — can fire first. Guarding on null
   * rather than assuming assignment: the previous version threw a TypeError
   * here, which the caller's try/catch swallowed, and the symptom was an
   * empty roster with a completely clean console.
   */
  let channel: RealtimeChannel | null = null;

  const emit = () => {
    if (!channel) return;
    const state = channel.presenceState<CameraPresence & { presence_ref: string }>();
    const cameras: CameraDoc[] = [];
    for (const [key, entries] of Object.entries(state)) {
      const latest = entries[entries.length - 1];
      if (!latest || !key.startsWith('cam-')) continue;
      cameras.push({
        id: key,
        position: latest.position ?? null,
        status: (latest.status as CameraStatus) ?? 'joining',
        // Presence membership IS the liveness signal, so this is only here to
        // satisfy the shared shape; nothing reads it as a staleness check.
        lastHeartbeat: Date.now(),
        mimeType: latest.mimeType ?? null,
        batteryPct: latest.batteryPct ?? null,
        charging: latest.charging ?? null,
        clockOffsetMs: latest.clockOffsetMs ?? null,
        rtcState: latest.rtcState ?? 'unknown',
        resolution: latest.resolution ?? null,
        frameRate: latest.frameRate ?? null,
        userAgent: latest.userAgent ?? null,
        lastError: latest.lastError ?? null,
      });
    }
    onChange(cameras);
  };

  const acquired = acquireChannel(
    sessionChannelName(code),
    { config: { presence: { key } } },
    (ch) => {
      ch.on('presence', { event: 'sync' }, emit)
        .on('presence', { event: 'join' }, emit)
        .on('presence', { event: 'leave' }, emit);
    },
    (status, err) => {
      if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        onError?.(err ?? new Error(`Roster channel ${status}`));
      }
      // Deliberately does NOT track: this is a read-only view of the roster.
      // The referee has no business appearing in the list of cameras, and a
      // camera announces itself through joinRoster instead.
      if (status === 'SUBSCRIBED') emit();
    },
  );
  channel = acquired.channel;
  // The pool replays SUBSCRIBED to late acquirers, so a channel that was
  // already live still produces a first emit.
  emit();

  return () => acquired.release();
}

/**
 * Presence membership is the liveness signal: if a camera is in the list it is
 * connected. These remain so callers keep a single shape across both backends.
 */
export function isStale(): boolean {
  return false;
}

export function effectiveStatus(camera: CameraDoc): CameraStatus {
  return camera.status;
}
