/**
 * Dev-only end-to-end harness. Not part of the app bundle; served by `vite dev`
 * at /devtest.html and excluded from the production build.
 *
 * It wires a real CameraLink to a real RefereeHub inside one page over an
 * in-memory SignalingPort, then exercises the parts that are hard to test at a
 * desk and expensive to get wrong at a tournament:
 *
 *   1. offer/answer + trickle ICE until the data channel opens
 *   2. NTP-style clock sync over that channel
 *   3. the staggered rolling buffer producing a playable clip on demand
 *   4. chunked clip transfer with backpressure, and reassembly into a Blob
 *   5. the reassembled clip actually decoding in a <video>
 */

import { BUFFER, TRANSFER } from './config';
import { challengeLogToCsv } from './lib/csv';
import { summarize } from './components/TransferAnalysis';
import { clipObjectPath } from './lib/storageTransport';
import type { ClipMeta } from './types';
import { CameraLink, RefereeHub, type SignalingPort } from './lib/peer';
import { StaggeredRecorder, createSimulatedStream, pickMimeType } from './lib/recorder';

const out = document.getElementById('out') as HTMLPreElement;
const log = (line: string) => {
  out.textContent += `${line}\n`;
  console.log(line);
};
let failures = 0;
const check = (ok: boolean, label: string, detail = '') => {
  if (!ok) failures += 1;
  log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`);
};

/** In-memory stand-in for the Firestore signaling collection. */
function memorySignaling(): SignalingPort {
  const offers = new Map<string, RTCSessionDescriptionInit>();
  const answers = new Map<string, RTCSessionDescriptionInit>();
  const offerWatchers = new Map<string, ((o: RTCSessionDescriptionInit, at: number) => void)[]>();
  const answerWatchers = new Map<string, ((a: RTCSessionDescriptionInit) => void)[]>();
  const candWatchers = new Map<string, ((c: RTCIceCandidateInit) => void)[]>();
  const key = (code: string, id: string, extra = '') => `${code}/${id}${extra}`;

  return {
    async publishOffer(code, id, offer) {
      offers.set(key(code, id), offer);
      for (const w of offerWatchers.get(key(code, id)) ?? []) w(offer, Date.now());
    },
    async publishAnswer(code, id, answer) {
      answers.set(key(code, id), answer);
      for (const w of answerWatchers.get(key(code, id)) ?? []) w(answer);
    },
    watchOffer(code, id, cb) {
      const k = key(code, id);
      offerWatchers.set(k, [...(offerWatchers.get(k) ?? []), cb]);
      const existing = offers.get(k);
      if (existing) queueMicrotask(() => cb(existing, Date.now()));
      return () => offerWatchers.set(k, (offerWatchers.get(k) ?? []).filter((w) => w !== cb));
    },
    watchAnswer(code, id, cb) {
      const k = key(code, id);
      answerWatchers.set(k, [...(answerWatchers.get(k) ?? []), cb]);
      const existing = answers.get(k);
      if (existing) queueMicrotask(() => cb(existing));
      return () => answerWatchers.set(k, (answerWatchers.get(k) ?? []).filter((w) => w !== cb));
    },
    async addCandidate(code, id, side, candidate) {
      for (const w of candWatchers.get(key(code, id, `:${side}`)) ?? []) w(candidate.toJSON());
    },
    watchCandidates(code, id, side, cb) {
      const k = key(code, id, `:${side}`);
      candWatchers.set(k, [...(candWatchers.get(k) ?? []), cb]);
      return () => candWatchers.set(k, (candWatchers.get(k) ?? []).filter((w) => w !== cb));
    },
    async clearSignaling() {
      /* nothing persistent to clear */
    },
  };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(label: string, predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await wait(100);
  }
  log(`      timed out waiting for ${label} after ${timeoutMs}ms`);
  return false;
}

async function run() {
  const CODE = 'TEST';
  const CAM = 'cam-devtest';
  const sig = memorySignaling();

  const mimeType = pickMimeType();
  check(Boolean(mimeType), 'a supported recording MIME type exists', mimeType ?? 'none');
  if (!mimeType) return;

  /* ---------------------------------------------------------- 1. connection */
  let received: { blob: Blob; durationMs: number; startWallClockMs: number } | null = null;
  let progressSeen = 0;
  let refClockOffset: number | null = null;
  let probe: { bytes: number; ms: number } | null = null;

  const hub = new RefereeHub(
    CODE,
    {
      onState: (id, state) => log(`      referee: ${id} -> ${state}`),
      onClip: (clip) => {
        received = {
          blob: clip.blob,
          durationMs: clip.durationMs,
          startWallClockMs: clip.startWallClockMs,
        };
      },
      onClipProgress: () => {
        progressSeen += 1;
      },
      onClipError: (_id, _ch, message) => log(`      referee clip error: ${message}`),
      onStatus: () => undefined,
      onClockOffset: (_id, offsetMs) => {
        refClockOffset = offsetMs;
      },
      onProbeResult: (_id, bytes, ms) => {
        probe = { bytes, ms };
      },
    },
    sig,
  );

  let camOffset: number | null = null;
  let collectCalled: string | null = null;

  const link = new CameraLink({
    code: CODE,
    cameraId: CAM,
    signaling: sig,
    onState: (s) => log(`      camera: ${s}`),
    onCollect: (challengeId) => {
      collectCalled = challengeId;
    },
    onClockOffset: (offsetMs) => {
      camOffset = offsetMs;
    },
    onProbeRequest: (bytes) => void link.sendProbe(bytes).catch(() => undefined),
  });

  hub.ensure(CAM);
  await link.connect();

  const connected = await until('data channel open', () => link.isOpen && hub.isOpen(CAM), 15_000);
  check(connected, 'peer connection and data channel open');
  if (!connected) return;

  /* ------------------------------------------------------------ 2. clock sync */
  const synced = await until('clock sync', () => refClockOffset !== null && camOffset !== null, 5_000);
  check(synced, 'NTP-style clock sync completed over the data channel');
  check(
    camOffset !== null && Math.abs(camOffset) < 1_000,
    'clock offset is sane for a loopback peer',
    `${camOffset === null ? 'null' : Math.round(camOffset)}ms`,
  );

  /* ------------------------------------------------------- 3. rolling buffer */
  const stream = createSimulatedStream('devtest');
  const recorder = new StaggeredRecorder({
    stream,
    mimeType,
    now: () => link.now(),
    onError: (err) => log(`      recorder error: ${err.message}`),
  });
  recorder.start();

  // Wait past the stagger so both legs are running and a full-length clip exists.
  const warmup = BUFFER.staggerMs + 2_000;
  log(`      buffering for ${(warmup / 1000).toFixed(0)}s (stagger is ${BUFFER.staggerMs / 1000}s)…`);
  await wait(warmup);

  const harvestStart = performance.now();
  const segment = await recorder.harvest();
  const harvestMs = performance.now() - harvestStart;

  check(segment !== null, 'harvest produced a segment');
  if (!segment) return;
  check(
    segment.blob.size > 0,
    'harvested segment has bytes',
    `${(segment.blob.size / 1024).toFixed(0)} KB`,
  );
  check(
    segment.durationMs >= BUFFER.staggerMs * 0.85,
    `harvested clip covers at least the guaranteed ${BUFFER.staggerMs / 1000}s`,
    `${(segment.durationMs / 1000).toFixed(2)}s`,
  );
  check(harvestMs < 4_000, 'harvest returns quickly', `${harvestMs.toFixed(0)}ms`);
  check(recorder.isRunning, 'recorder resumed buffering after the harvest');

  /* ---------------------------------------------------------- 4. clip transfer */
  hub.collect('challenge-1');
  const gotCollect = await until('collect signal', () => collectCalled !== null, 3_000);
  check(gotCollect, 'challenge fan-out reached the camera', collectCalled ?? '');

  const sendStart = performance.now();
  await link.sendClip(
    'challenge-1',
    segment.blob,
    {
      position: 'near_baseline',
      mimeType: segment.mimeType,
      startWallClockMs: segment.startWallClockMs,
      durationMs: segment.durationMs,
    },
    () => undefined,
  );
  const arrived = await until('clip arrival', () => received !== null, 20_000);
  const sendMs = performance.now() - sendStart;

  check(arrived, 'clip reassembled on the referee side');
  if (!received) return;
  const got = received as { blob: Blob; durationMs: number; startWallClockMs: number };
  check(
    got.blob.size === segment.blob.size,
    'received byte count matches what was sent',
    `${got.blob.size} vs ${segment.blob.size}`,
  );
  check(progressSeen > 1, 'transfer reported progress', `${progressSeen} updates`);
  check(
    got.startWallClockMs === segment.startWallClockMs,
    'clip timestamp survived the wire',
  );
  log(
    `      transferred ${(segment.blob.size / 1024).toFixed(0)} KB in ${sendMs.toFixed(0)}ms (${((segment.blob.size * 8) / (sendMs / 1000) / 1e6).toFixed(1)} Mbit/s), chunk ${TRANSFER.chunkBytes / 1024} KB`,
  );

  /* ---------------------------------------------------------- 5. it decodes */
  const url = URL.createObjectURL(got.blob);
  const video = document.createElement('video');
  video.muted = true;
  video.preload = 'auto';
  video.src = url;
  const decoded = await new Promise<boolean>((resolve) => {
    video.onloadeddata = () => resolve(true);
    video.onerror = () => resolve(false);
    setTimeout(() => resolve(false), 8_000);
  });
  check(decoded, 'received clip decodes in a <video> element');
  check(
    decoded && video.videoWidth > 0,
    'received clip has real frames',
    `${video.videoWidth}x${video.videoHeight}`,
  );

  /* ------------------------------------------------------- 6. self-test probe */
  hub.probe(CAM);
  const probed = await until('probe result', () => probe !== null, 15_000);
  check(probed, 'connection self-test probe completed');
  if (probe) {
    const p = probe as { bytes: number; ms: number };
    check(p.bytes === TRANSFER.probeBytes, 'probe moved the expected byte count');
  }

  recorder.stop();
  stream.getTracks().forEach((t) => t.stop());
  link.close();
  hub.destroy();
  URL.revokeObjectURL(url);

  /* ------------------------------------------------------------ 7. CSV export */
  const csv = challengeLogToCsv([
    {
      challenge: {
        id: 'c1',
        createdAtMs: 1764500000000,
        status: 'ruled',
        courtNumber: '3',
        ruling: 'OUT',
        notes: 'Called it, said "out"\nsecond line',
        decidedAtMs: 1764500009400,
        secondsToDecide: 9.4,
        anglesExpected: 2,
        firstClipMs: 4200,
        allClipsMs: 6100,
        source: 'live',
      },
      clips: [
        {
          cameraId: 'a',
          position: 'near_baseline',
          mimeType: 'video/mp4',
          startWallClockMs: 0,
          durationMs: 9000,
          sizeBytes: 1,
          transferState: 'ready',
          progressPct: 100,
          syncOffsetMs: 0,
        },
        {
          cameraId: 'b',
          position: 'left_sideline',
          mimeType: 'video/mp4',
          startWallClockMs: 0,
          durationMs: 9000,
          sizeBytes: 1,
          transferState: 'failed',
          progressPct: 10,
          syncOffsetMs: 0,
        },
      ],
    },
  ]);
  const csvLines = csv.trim().split('\r\n');
  check(csvLines[0]!.startsWith('time,court,ruling,seconds_to_decide,angles_available'), 'CSV header matches the requested columns');
  check(csv.includes(',3,OUT,9.4,1,'), 'CSV counts only clips that actually arrived', '1 of 2');
  check(csv.includes('"Called it, said ""out""'), 'CSV escapes quotes and embedded newlines');
  // The per-route analysis columns sit between the latencies and `source`, and
  // are empty for a challenge recorded before timings existed.
  check(csv.includes(',4.20,6.10,'), 'CSV carries both measured latencies');
  check(csv.includes(',4.20,6.10,,,,,,,live,'), 'CSV leaves the analysis columns empty when untimed');

  /* ------------------------------------------- 8. transport analysis plumbing */
  check(
    clipObjectPath('AB12', 'ch-1', 'cam-9', 'video/mp4;codecs=avc1') ===
      'sessions/AB12/challenges/ch-1/cam-9.mp4',
    'storage object path is derived from the codec',
  );
  check(
    clipObjectPath('AB12', 'ch-1', 'cam-9', 'video/webm;codecs=vp9').endsWith('.webm'),
    'webm clips get a webm extension',
  );

  const mk = (t: ClipMeta['timings']): ClipMeta => ({
    cameraId: `c${Math.random()}`,
    position: 'near_baseline',
    mimeType: 'video/mp4',
    startWallClockMs: 0,
    durationMs: 9000,
    sizeBytes: 1000,
    transferState: 'ready',
    progressPct: 100,
    syncOffsetMs: 0,
    timings: t,
  });
  const base = { harvestMs: 5, downloadMs: null, totalMs: null, uploadError: null, peerError: null };
  const sum = summarize([
    mk({ ...base, peerMs: 100, uploadMs: 900, downloadMs: 300, totalMs: null, wonBy: 'peer' }),
    mk({ ...base, peerMs: 200, uploadMs: 700, downloadMs: 300, totalMs: null, wonBy: 'peer' }),
    mk({ ...base, peerMs: 300, uploadMs: 500, downloadMs: 100, totalMs: null, wonBy: 'storage' }),
  ]);
  check(sum.peerSamples === 3 && sum.storageSamples === 3, 'analysis counts both routes');
  check(sum.peerMedianMs === 200, 'direct median is correct', String(sum.peerMedianMs));
  // Storage cost must include the download leg, else the comparison is unfair.
  check(sum.storageMedianMs === 1000, 'upload median includes the download leg', String(sum.storageMedianMs));
  check(sum.peerWins === 2 && sum.storageWins === 1, 'win counts are tallied');

  const csv2 = challengeLogToCsv([
    {
      challenge: {
        id: 'c2',
        createdAtMs: 1764500000000,
        status: 'ruled',
        courtNumber: '1',
        ruling: 'IN',
        notes: '',
        decidedAtMs: 1764500005000,
        secondsToDecide: 5,
        anglesExpected: 2,
        firstClipMs: 3000,
        allClipsMs: 4000,
        source: 'live',
      },
      clips: [
        mk({ ...base, peerMs: 120, uploadMs: 800, downloadMs: 200, totalMs: null, wonBy: 'peer' }),
        mk({ ...base, peerMs: null, peerError: 'channel closed', uploadMs: 900, downloadMs: 250, totalMs: null, wonBy: 'storage' }),
      ],
    },
  ]);
  check(csv2.includes('direct_ms_median,upload_ms_median,download_ms_median'), 'CSV carries the per-route columns');
  check(csv2.includes(',120,900,250,5,mixed,direct:1,'), 'CSV records medians, the winner and route failures', csv2.trim().split('\r\n')[1]!.slice(-60));

  log('');
  log(failures === 0 ? 'DEVTEST_RESULT: ALL PASS' : `DEVTEST_RESULT: ${failures} FAILURE(S)`);
}

run().catch((err) => {
  log(`FAIL  harness threw: ${err instanceof Error ? err.message : String(err)}`);
  log('DEVTEST_RESULT: HARNESS ERROR');
});
