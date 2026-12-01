import { CLOCK, ICE_SERVERS, TRANSFER, type PositionId } from '../config';
import { decode, encode, type CameraToRef, type RefToCamera } from './protocol';
import * as firestoreSignaling from './signaling';

/**
 * Everything the peer layer needs from a signaling transport.
 *
 * Firestore is the production implementation. Keeping it behind an interface
 * means the connection logic — offer/answer, trickle ICE, reconnect, chunked
 * transfer — can be exercised end to end with an in-memory transport, without a
 * Firebase project or an emulator.
 */
export interface SignalingPort {
  publishOffer(code: string, cameraId: string, offer: RTCSessionDescriptionInit): Promise<void>;
  publishAnswer(code: string, cameraId: string, answer: RTCSessionDescriptionInit): Promise<void>;
  watchOffer(
    code: string,
    cameraId: string,
    onOffer: (offer: RTCSessionDescriptionInit, at: number) => void,
  ): () => void;
  watchAnswer(
    code: string,
    cameraId: string,
    onAnswer: (answer: RTCSessionDescriptionInit) => void,
  ): () => void;
  addCandidate(
    code: string,
    cameraId: string,
    side: 'offer' | 'answer',
    candidate: RTCIceCandidate,
  ): Promise<void>;
  watchCandidates(
    code: string,
    cameraId: string,
    side: 'offer' | 'answer',
    onCandidate: (candidate: RTCIceCandidateInit) => void,
  ): () => void;
  clearSignaling(code: string, cameraId: string): Promise<void>;
}

const defaultSignaling: SignalingPort = firestoreSignaling;

/**
 * PEER LINK
 * =========
 * One RTCPeerConnection per camera, carrying a single reliable, ordered
 * RTCDataChannel. Clip bytes go over this channel, so Cloud Storage (and the
 * Blaze plan it now requires) is not in the picture.
 *
 * The link is opened when a camera JOINS, not when a challenge fires. ICE
 * gathering and DTLS take a couple of seconds; paying that at join time is what
 * makes "tap to replay in under 15s" achievable.
 *
 * STUN only, no TURN. On one LAN the peers find each other via host candidates.
 * If the venue's access point enables client isolation there is no relay to fall
 * back on — which is exactly what the pre-match self-test (`runProbe`) exists to
 * reveal, and why every clip is also cached on the phone for manual recovery.
 */

export type LinkState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'failed' | 'closed';

export interface IncomingClip {
  challengeId: string;
  cameraId: string;
  blob: Blob;
  mimeType: string;
  startWallClockMs: number;
  durationMs: number;
  sizeBytes: number;
}

interface Assembly {
  header: Extract<CameraToRef, { t: 'clip-begin' }>;
  parts: ArrayBuffer[];
  received: number;
}

const CHANNEL_LABEL = 'replaypost';

function makeConnection(): RTCPeerConnection {
  return new RTCPeerConnection({ iceServers: ICE_SERVERS, iceCandidatePoolSize: 4 });
}

/** Shared send-with-backpressure. SCTP will throw if you blast past its buffer. */
async function sendChunked(
  channel: RTCDataChannel,
  blob: Blob,
  onProgress?: (sentBytes: number) => void,
  shouldAbort?: () => boolean,
): Promise<void> {
  channel.bufferedAmountLowThreshold = TRANSFER.lowWaterMark;
  const total = blob.size;
  let offset = 0;

  while (offset < total) {
    if (shouldAbort?.()) throw new Error('Transfer aborted');
    if (channel.readyState !== 'open') throw new Error('Connection closed mid-transfer');

    if (channel.bufferedAmount > TRANSFER.highWaterMark) {
      await new Promise<void>((resolve) => {
        const onLow = () => {
          channel.removeEventListener('bufferedamountlow', onLow);
          resolve();
        };
        channel.addEventListener('bufferedamountlow', onLow);
        // Belt and braces: some implementations are shy with the event.
        setTimeout(onLow, 250);
      });
      continue;
    }

    const end = Math.min(offset + TRANSFER.chunkBytes, total);
    const buf = await blob.slice(offset, end).arrayBuffer();
    channel.send(buf);
    offset = end;
    onProgress?.(offset);
  }
}

/* ------------------------------------------------------------------ camera */

export interface CameraLinkOptions {
  code: string;
  cameraId: string;
  onState: (state: LinkState, rtc: RTCPeerConnectionState) => void;
  onCollect: (challengeId: string) => void;
  onClockOffset: (offsetMs: number, rttMs: number) => void;
  onProbeRequest: (sizeBytes: number) => void;
  /** Defaults to the Firestore transport; overridden in tests. */
  signaling?: SignalingPort;
}

/**
 * The camera side: offers, keeps the channel warm, answers clock pings, and
 * pushes clips on demand.
 */
export class CameraLink {
  private pc: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;
  private unsubs: (() => void)[] = [];
  private state: LinkState = 'idle';
  private closed = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDelay = 1_500;
  /** Camera clock + offset = referee clock. */
  private clockOffsetMs = 0;
  private bestRtt = Number.POSITIVE_INFINITY;

  private readonly sig: SignalingPort;

  constructor(private readonly opts: CameraLinkOptions) {
    this.sig = opts.signaling ?? defaultSignaling;
  }

  get linkState(): LinkState {
    return this.state;
  }

  get isOpen(): boolean {
    return this.channel?.readyState === 'open';
  }

  /** Referee-clock wall time. Clip timestamps use this so angles align. */
  now(): number {
    return Date.now() + this.clockOffsetMs;
  }

  get offsetMs(): number {
    return this.clockOffsetMs;
  }

  async connect(): Promise<void> {
    if (this.closed) return;
    this.teardownConnection();
    this.setState('connecting');

    // Stale SDP from a previous run would make the referee answer the wrong offer.
    await this.sig.clearSignaling(this.opts.code, this.opts.cameraId).catch(() => undefined);

    const pc = makeConnection();
    this.pc = pc;

    const channel = pc.createDataChannel(CHANNEL_LABEL, { ordered: true });
    this.channel = channel;
    channel.binaryType = 'arraybuffer';

    channel.onopen = () => {
      this.retryDelay = 1_500;
      this.setState('open');
      this.send({ t: 'hello', cameraId: this.opts.cameraId, position: null, mimeType: null });
    };
    channel.onclose = () => {
      if (!this.closed) this.scheduleReconnect();
    };
    channel.onmessage = (e) => this.handleMessage(e.data);

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        void this.sig
          .addCandidate(this.opts.code, this.opts.cameraId, 'offer', e.candidate)
          .catch(() => undefined);
      }
    };
    pc.onconnectionstatechange = () => {
      this.opts.onState(this.state, pc.connectionState);
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        if (!this.closed) this.scheduleReconnect();
      }
    };

    this.unsubs.push(
      this.sig.watchAnswer(this.opts.code, this.opts.cameraId, (answer) => {
        if (pc.signalingState === 'have-local-offer') {
          void pc.setRemoteDescription(answer).catch(() => undefined);
        }
      }),
      this.sig.watchCandidates(this.opts.code, this.opts.cameraId, 'answer', (cand) => {
        void pc.addIceCandidate(cand).catch(() => undefined);
      }),
    );

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await this.sig.publishOffer(this.opts.code, this.opts.cameraId, offer);

    // If THIS attempt has not connected in 20s, start over rather than sitting
    // dark. Captured by identity so a later attempt is never cancelled by an
    // earlier attempt's timer.
    setTimeout(() => {
      if (!this.closed && this.pc === pc && this.state === 'connecting') {
        this.scheduleReconnect();
      }
    }, 20_000);
  }

  close(): void {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.teardownConnection();
    this.setState('closed');
  }

  send(msg: CameraToRef): void {
    if (this.channel?.readyState === 'open') {
      try {
        this.channel.send(encode(msg));
      } catch {
        /* channel died between the check and the send */
      }
    }
  }

  /** Push one clip. Resolves when the last chunk has been handed to SCTP. */
  async sendClip(
    challengeId: string,
    blob: Blob,
    meta: {
      position: PositionId | null;
      mimeType: string;
      startWallClockMs: number;
      durationMs: number;
    },
    onProgress?: (pct: number) => void,
  ): Promise<void> {
    const channel = this.channel;
    if (!channel || channel.readyState !== 'open') {
      throw new Error('Not connected to the referee');
    }
    this.send({
      t: 'clip-begin',
      challengeId,
      cameraId: this.opts.cameraId,
      position: meta.position,
      mimeType: meta.mimeType,
      startWallClockMs: meta.startWallClockMs,
      durationMs: meta.durationMs,
      sizeBytes: blob.size,
    });
    await sendChunked(channel, blob, (sent) =>
      onProgress?.(Math.round((sent / Math.max(1, blob.size)) * 100)),
    );
    this.send({ t: 'clip-end', challengeId, cameraId: this.opts.cameraId });
  }

  /** Connection self-test payload: pure throughput, discarded on arrival. */
  async sendProbe(sizeBytes: number): Promise<void> {
    const channel = this.channel;
    if (!channel || channel.readyState !== 'open') throw new Error('Not connected');
    this.send({ t: 'probe-begin', sizeBytes });
    const blob = new Blob([new Uint8Array(sizeBytes)]);
    await sendChunked(channel, blob);
    this.send({ t: 'probe-end' });
  }

  private handleMessage(data: unknown): void {
    if (typeof data !== 'string') return;
    const msg = decode(data) as RefToCamera | null;
    if (!msg) return;

    switch (msg.t) {
      case 'ping': {
        // NTP-style: echo the referee's send time plus our receive/send times.
        const camRecv = Date.now();
        this.send({ t: 'pong', refSent: msg.refSent, camRecv, camSent: Date.now() });
        break;
      }
      case 'clock':
        this.adoptOffset(msg.offsetMs, msg.rttMs);
        break;
      case 'collect':
        this.opts.onCollect(msg.challengeId);
        break;
      case 'probe-request':
        this.opts.onProbeRequest(msg.sizeBytes);
        break;
      default:
        break;
    }
  }

  /**
   * The referee owns the reference clock, computes the offset from our pong and
   * sends it back as a `clock` frame. We keep the estimate from the round trip
   * with the lowest RTT, which is the least likely to have been delayed.
   */
  adoptOffset(offsetMs: number, rttMs: number): void {
    if (rttMs < this.bestRtt) {
      this.bestRtt = rttMs;
      this.clockOffsetMs = offsetMs;
      this.opts.onClockOffset(offsetMs, rttMs);
    }
  }

  private setState(s: LinkState): void {
    this.state = s;
    this.opts.onState(s, this.pc?.connectionState ?? 'new');
  }

  private scheduleReconnect(): void {
    if (this.closed || this.retryTimer) return;
    this.setState('reconnecting');
    const delay = Math.min(15_000, this.retryDelay);
    this.retryDelay = Math.min(15_000, this.retryDelay * 1.7);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect().catch(() => this.scheduleReconnect());
    }, delay);
  }

  private teardownConnection(): void {
    for (const u of this.unsubs) u();
    this.unsubs = [];

    const channel = this.channel;
    const pc = this.pc;
    this.channel = null;
    this.pc = null;

    // Detach FIRST. Closing fires onclose / onconnectionstatechange, and those
    // handlers schedule a reconnect — which would tear down again, forever.
    if (channel) {
      channel.onopen = null;
      channel.onclose = null;
      channel.onmessage = null;
      channel.onerror = null;
      try {
        channel.close();
      } catch {
        /* ignore */
      }
    }
    if (pc) {
      pc.onicecandidate = null;
      pc.onconnectionstatechange = null;
      pc.ondatachannel = null;
      try {
        pc.close();
      } catch {
        /* ignore */
      }
    }
  }
}

/* ----------------------------------------------------------------- referee */

export interface RefereePeerEvents {
  onState: (cameraId: string, state: LinkState, rtc: RTCPeerConnectionState) => void;
  onClip: (clip: IncomingClip) => void;
  onClipProgress: (cameraId: string, challengeId: string, pct: number, sizeBytes: number) => void;
  onClipError: (cameraId: string, challengeId: string, message: string) => void;
  onStatus: (cameraId: string, status: Extract<CameraToRef, { t: 'status' }>) => void;
  onClockOffset: (cameraId: string, offsetMs: number, rttMs: number) => void;
  onProbeResult: (cameraId: string, bytes: number, ms: number) => void;
}

/** One camera, as held by the referee. */
class RefereePeer {
  pc: RTCPeerConnection | null = null;
  channel: RTCDataChannel | null = null;
  private unsubs: (() => void)[] = [];
  private assembly: Assembly | null = null;
  private probe: { expected: number; received: number; startedAt: number } | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private bestRtt = Number.POSITIVE_INFINITY;
  private destroyed = false;
  private rebuildTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly code: string,
    readonly cameraId: string,
    private readonly events: RefereePeerEvents,
    private readonly sig: SignalingPort = defaultSignaling,
  ) {
    this.build();
  }

  /**
   * A phone that reloads, drops off Wi-Fi, or is picked up and remounted comes
   * back with a brand new RTCPeerConnection, so it publishes a fresh offer with
   * new ICE credentials and a new DTLS fingerprint. The old connection on this
   * side cannot answer that, so the whole peer is rebuilt — including the
   * signaling watchers, which replay the current offer to the new connection.
   */
  private build(): void {
    if (this.destroyed) return;

    const pc = makeConnection();
    this.pc = pc;
    this.bestRtt = Number.POSITIVE_INFINITY;

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        void this.sig
          .addCandidate(this.code, this.cameraId, 'answer', e.candidate)
          .catch(() => undefined);
      }
    };
    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return; // a stale connection we already replaced
      const s = pc.connectionState;
      this.events.onState(
        this.cameraId,
        s === 'connected' ? 'open' : s === 'failed' ? 'failed' : 'connecting',
        s,
      );
      if (s === 'failed' || s === 'closed') this.scheduleRebuild();
    };
    pc.ondatachannel = (e) => {
      if (e.channel.label !== CHANNEL_LABEL) return;
      this.attachChannel(e.channel);
    };

    this.unsubs.push(
      this.sig.watchOffer(this.code, this.cameraId, (offer) => void this.handleOffer(offer)),
      this.sig.watchCandidates(this.code, this.cameraId, 'offer', (cand) => {
        if (this.pc !== pc) return;
        void pc.addIceCandidate(cand).catch(() => undefined);
      }),
    );
  }

  private scheduleRebuild(): void {
    if (this.destroyed || this.rebuildTimer) return;
    this.rebuildTimer = setTimeout(() => {
      this.rebuildTimer = null;
      if (this.destroyed) return;
      this.teardown();
      this.build();
    }, 1_000);
  }

  /** Detaches handlers before closing, so teardown cannot trigger a rebuild. */
  private teardown(): void {
    this.stopClockSync();
    for (const u of this.unsubs) u();
    this.unsubs = [];

    const channel = this.channel;
    const pc = this.pc;
    this.channel = null;
    this.pc = null;
    this.assembly = null;
    this.probe = null;

    if (channel) {
      channel.onopen = null;
      channel.onclose = null;
      channel.onmessage = null;
      try {
        channel.close();
      } catch {
        /* ignore */
      }
    }
    if (pc) {
      pc.onicecandidate = null;
      pc.onconnectionstatechange = null;
      pc.ondatachannel = null;
      try {
        pc.close();
      } catch {
        /* ignore */
      }
    }
  }

  private async handleOffer(offer: RTCSessionDescriptionInit): Promise<void> {
    const pc = this.pc;
    if (!pc) return;
    try {
      if (pc.signalingState === 'closed') return;
      // Ignore a repeat of an offer we already answered.
      if (pc.currentRemoteDescription?.sdp === offer.sdp) return;
      await pc.setRemoteDescription(offer);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      if (this.pc !== pc) return; // rebuilt while we were negotiating
      await this.sig.publishAnswer(this.code, this.cameraId, answer);
    } catch {
      this.events.onState(this.cameraId, 'failed', pc.connectionState);
      this.scheduleRebuild();
    }
  }

  private attachChannel(channel: RTCDataChannel): void {
    this.channel = channel;
    channel.binaryType = 'arraybuffer';

    channel.onopen = () => {
      this.events.onState(this.cameraId, 'open', this.pc?.connectionState ?? 'connected');
      this.send({ t: 'welcome', refereeId: 'referee' });
      this.startClockSync();
    };
    channel.onclose = () => {
      this.stopClockSync();
      this.events.onState(this.cameraId, 'closed', this.pc?.connectionState ?? 'closed');
    };
    channel.onmessage = (e) => this.handleMessage(e.data);
  }

  send(msg: RefToCamera): void {
    if (this.channel?.readyState === 'open') {
      try {
        this.channel.send(encode(msg));
      } catch {
        /* ignore */
      }
    }
  }

  private startClockSync(): void {
    this.stopClockSync();
    let sent = 0;
    const fire = () => {
      if (this.channel?.readyState !== 'open') return;
      this.send({ t: 'ping', refSent: Date.now() });
      sent += 1;
      if (sent < CLOCK.samples) setTimeout(fire, CLOCK.spacingMs);
    };
    fire();
    // Phone clocks drift, and a session runs for hours.
    this.pingTimer = setInterval(() => {
      sent = 0;
      fire();
    }, CLOCK.resyncMs);
  }

  private stopClockSync(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  private handleMessage(data: unknown): void {
    // Binary: either clip payload or probe payload.
    if (data instanceof ArrayBuffer) {
      if (this.probe) {
        this.probe.received += data.byteLength;
        return;
      }
      if (this.assembly) {
        this.assembly.parts.push(data);
        this.assembly.received += data.byteLength;
        const pct = Math.min(
          99,
          Math.round((this.assembly.received / Math.max(1, this.assembly.header.sizeBytes)) * 100),
        );
        this.events.onClipProgress(
          this.cameraId,
          this.assembly.header.challengeId,
          pct,
          this.assembly.header.sizeBytes,
        );
      }
      return;
    }

    if (typeof data !== 'string') return;
    const msg = decode(data) as CameraToRef | null;
    if (!msg) return;

    switch (msg.t) {
      case 'pong': {
        const refRecv = Date.now();
        const rtt = refRecv - msg.refSent;
        // Standard NTP offset estimate; keep the lowest-RTT sample.
        const offset = (msg.camRecv - msg.refSent + (msg.camSent - refRecv)) / 2;
        if (rtt < this.bestRtt) {
          this.bestRtt = rtt;
          // Camera clock + offsetForCamera = referee clock.
          const offsetForCamera = -offset;
          this.send({ t: 'clock', offsetMs: offsetForCamera, rttMs: rtt });
          this.events.onClockOffset(this.cameraId, offsetForCamera, rtt);
        }
        break;
      }
      case 'clip-begin':
        this.assembly = { header: msg, parts: [], received: 0 };
        this.events.onClipProgress(this.cameraId, msg.challengeId, 0, msg.sizeBytes);
        break;
      case 'clip-end': {
        const a = this.assembly;
        this.assembly = null;
        if (!a) return;
        const blob = new Blob(a.parts, { type: a.header.mimeType });
        this.events.onClip({
          challengeId: a.header.challengeId,
          cameraId: this.cameraId,
          blob,
          mimeType: a.header.mimeType,
          startWallClockMs: a.header.startWallClockMs,
          durationMs: a.header.durationMs,
          sizeBytes: blob.size,
        });
        this.send({ t: 'ack', challengeId: a.header.challengeId });
        break;
      }
      case 'clip-error':
        this.assembly = null;
        this.events.onClipError(this.cameraId, msg.challengeId, msg.message);
        break;
      case 'status':
        this.events.onStatus(this.cameraId, msg);
        break;
      case 'probe-begin':
        this.probe = { expected: msg.sizeBytes, received: 0, startedAt: Date.now() };
        break;
      case 'probe-end': {
        const p = this.probe;
        this.probe = null;
        if (p) this.events.onProbeResult(this.cameraId, p.received, Date.now() - p.startedAt);
        break;
      }
      default:
        break;
    }
  }

  requestProbe(sizeBytes = TRANSFER.probeBytes): void {
    this.send({ t: 'probe-request', sizeBytes });
  }

  collect(challengeId: string): void {
    this.send({ t: 'collect', challengeId });
  }

  destroy(): void {
    this.destroyed = true;
    if (this.rebuildTimer) clearTimeout(this.rebuildTimer);
    this.rebuildTimer = null;
    this.teardown();
  }
}

/**
 * The referee's pool of camera links. Add a camera when it appears in the
 * roster; the pool answers its offer and keeps the channel warm.
 */
export class RefereeHub {
  private peers = new Map<string, RefereePeer>();

  constructor(
    private readonly code: string,
    private readonly events: RefereePeerEvents,
    private readonly sig: SignalingPort = defaultSignaling,
  ) {}

  /** Idempotent: safe to call on every roster snapshot. */
  ensure(cameraId: string): void {
    if (this.peers.has(cameraId)) return;
    this.peers.set(cameraId, new RefereePeer(this.code, cameraId, this.events, this.sig));
  }

  drop(cameraId: string): void {
    this.peers.get(cameraId)?.destroy();
    this.peers.delete(cameraId);
  }

  /** Reconcile against the roster in one call. */
  sync(cameraIds: string[]): void {
    for (const id of cameraIds) this.ensure(id);
    for (const id of [...this.peers.keys()]) {
      if (!cameraIds.includes(id)) this.drop(id);
    }
  }

  isOpen(cameraId: string): boolean {
    return this.peers.get(cameraId)?.channel?.readyState === 'open';
  }

  openCameraIds(): string[] {
    return [...this.peers.entries()]
      .filter(([, p]) => p.channel?.readyState === 'open')
      .map(([id]) => id);
  }

  collect(challengeId: string, cameraIds?: string[]): string[] {
    const targets = cameraIds ?? this.openCameraIds();
    const reached: string[] = [];
    for (const id of targets) {
      const peer = this.peers.get(id);
      if (peer?.channel?.readyState === 'open') {
        peer.collect(challengeId);
        reached.push(id);
      }
    }
    return reached;
  }

  probe(cameraId: string): void {
    this.peers.get(cameraId)?.requestProbe();
  }

  destroy(): void {
    for (const p of this.peers.values()) p.destroy();
    this.peers.clear();
  }
}
