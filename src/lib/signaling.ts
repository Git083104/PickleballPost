import { acquireChannel, channelFor, isSubscribed } from './channelPool';

/**
 * WebRTC SIGNALLING OVER REALTIME BROADCAST
 * =========================================
 * SDP offers, answers and ICE candidates are worthless three seconds after they
 * are produced. The Firestore version wrote them into documents and then had to
 * clean them up; Broadcast is built for exactly this kind of transient traffic,
 * so nothing is stored and there is nothing to sweep.
 *
 * THE ONE THING BROADCAST DOES NOT DO is replay. A message sent before you
 * joined the channel is gone. Firestore's `onSnapshot` handed a late-joining
 * referee the camera's existing offer; Broadcast will not.
 *
 * That is handled with a request/response handshake rather than by storing
 * anything: when the referee starts watching for a camera's offer it broadcasts
 * `request-offer`, and the camera answers with a fresh one. This covers every
 * ordering — referee first, camera first, either side reloading — because the
 * side that arrives late is always the one that asks.
 *
 * Broadcast fans out to every member of the channel, so each message carries
 * the `cameraId` it concerns and receivers ignore the rest. With two to four
 * cameras that is a handful of tiny messages per connection.
 */

interface Envelope {
  cameraId: string;
  payload?: unknown;
  side?: 'offer' | 'answer';
}

/**
 * One channel per session, on its own topic.
 *
 * Deliberately NOT the roster topic: mixing signalling into the Presence
 * channel would put every signalling listener into the camera roster.
 *
 * The channel is created lazily and kept for the life of the page. A Realtime
 * channel is not a connection — they all multiplex over one WebSocket — so
 * holding one costs nothing, and ref-counting it would mean a `send` with no
 * active listener could tear down the channel it just sent on.
 */
const topicFor = (code: string) => `signal:${code}`;

/** Handlers registered before the channel exists, attached on creation. */
type Binding = { event: string; fn: (msg: { payload: Envelope }) => void };
const bindings = new Map<string, Binding[]>();

function ensure(code: string): void {
  if (held.has(code)) return;
  const topic = topicFor(code);
  const queued = bindings.get(code) ?? [];
  const { release } = acquireChannel(
    topic,
    { config: { broadcast: { self: false } } },
    (channel) => {
      for (const b of queued) channel.on('broadcast', { event: b.event }, b.fn);
    },
  );
  held.set(code, release);
}

/** One long-lived claim per session, released by `closeSignalingChannel`. */
const held = new Map<string, () => void>();

export function closeSignalingChannel(code: string): void {
  held.get(code)?.();
  held.delete(code);
  bindings.delete(code);
}

/**
 * Broadcasting before the channel has finished joining makes supabase-js fall
 * back to a REST POST — it works, but it is slower, noisy in the console, and
 * deprecated. Waiting for the join keeps signalling on the socket.
 */
async function send(code: string, event: string, body: Envelope): Promise<void> {
  ensure(code);
  const topic = topicFor(code);
  for (let i = 0; i < 40 && !isSubscribed(topic); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const channel = channelFor(topic);
  if (!channel) return;
  await channel.send({ type: 'broadcast', event, payload: body });
}

/**
 * Listens on the session channel, filtered to one camera.
 *
 * Broadcast handlers dispatch client-side, so binding after `subscribe()` does
 * work — unlike `postgres_changes`, whose filters the server needs up front.
 * Bindings are still queued when the channel does not exist yet, so creation
 * order never matters.
 *
 * There is no way to detach a single broadcast binding, so the disposer flips a
 * flag the handler checks. Without it a reconnect would stack a second handler
 * and process every message twice.
 */
function listen(
  code: string,
  event: string,
  cameraId: string,
  handler: (body: Envelope) => void,
): () => void {
  let disposed = false;
  const fn = ({ payload }: { payload: Envelope }) => {
    if (disposed || !payload || payload.cameraId !== cameraId) return;
    handler(payload);
  };

  const existing = channelFor(topicFor(code));
  if (existing) {
    existing.on('broadcast', { event }, fn);
  } else {
    bindings.set(code, [...(bindings.get(code) ?? []), { event, fn }]);
  }
  ensure(code);

  return () => {
    disposed = true;
  };
}

/* ------------------------------------------------------------ camera side -- */

/**
 * The camera's most recent offer, kept so it can be re-sent when a referee
 * joins late and asks for one. This is in memory only; it is regenerated from
 * the live RTCPeerConnection on every reconnect anyway.
 */
const lastOffer = new Map<string, RTCSessionDescriptionInit>();

export async function publishOffer(
  code: string,
  cameraId: string,
  offer: RTCSessionDescriptionInit,
): Promise<void> {
  lastOffer.set(`${code}/${cameraId}`, offer);
  await send(code, 'offer', { cameraId, payload: offer });
}

export async function publishAnswer(
  code: string,
  cameraId: string,
  answer: RTCSessionDescriptionInit,
): Promise<void> {
  await send(code, 'answer', { cameraId, payload: answer });
}

export function watchAnswer(
  code: string,
  cameraId: string,
  onAnswer: (answer: RTCSessionDescriptionInit) => void,
): () => void {
  const stopAnswer = listen(code, 'answer', cameraId, (body) => {
    onAnswer(body.payload as RTCSessionDescriptionInit);
  });

  // A referee that joins or reloads asks for a fresh offer; answer it with
  // whatever this camera currently has.
  const stopRequest = listen(code, 'request-offer', cameraId, () => {
    const offer = lastOffer.get(`${code}/${cameraId}`);
    if (offer) void send(code, 'offer', { cameraId, payload: offer });
  });

  return () => {
    stopAnswer();
    stopRequest();
  };
}

/* ----------------------------------------------------------- referee side -- */

export function watchOffer(
  code: string,
  cameraId: string,
  onOffer: (offer: RTCSessionDescriptionInit, at: number) => void,
): () => void {
  const stop = listen(code, 'offer', cameraId, (body) => {
    onOffer(body.payload as RTCSessionDescriptionInit, Date.now());
  });

  // Broadcast has no replay, so ask rather than wait. Retried a few times
  // because the camera may still be joining the channel.
  let attempts = 0;
  const ask = () => {
    void send(code, 'request-offer', { cameraId });
    attempts += 1;
    if (attempts < 5) timer = setTimeout(ask, 1_500);
  };
  let timer: ReturnType<typeof setTimeout> = setTimeout(ask, 0);

  return () => {
    clearTimeout(timer);
    attempts = 99;
    stop();
  };
}

/* ------------------------------------------------------------------- ICE -- */

export async function addCandidate(
  code: string,
  cameraId: string,
  side: 'offer' | 'answer',
  candidate: RTCIceCandidate,
): Promise<void> {
  await send(code, 'ice', { cameraId, side, payload: candidate.toJSON() });
}

export function watchCandidates(
  code: string,
  cameraId: string,
  side: 'offer' | 'answer',
  onCandidate: (candidate: RTCIceCandidateInit) => void,
): () => void {
  return listen(code, 'ice', cameraId, (body) => {
    if (body.side !== side) return;
    onCandidate(body.payload as RTCIceCandidateInit);
  });
}

/**
 * Nothing is persisted, so there is nothing to clear. Kept so the peer layer's
 * SignalingPort contract is satisfied without special-casing the backend;
 * dropping the remembered offer is the only state there is.
 */
export async function clearSignaling(code: string, cameraId: string): Promise<void> {
  lastOffer.delete(`${code}/${cameraId}`);
}
