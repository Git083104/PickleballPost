/**
 * Live Supabase check. Dev-only, excluded from the production build.
 *
 * `devtest.html` proves the peer layer (CameraLink / RefereeHub / chunked
 * transfer) against an in-memory SignalingPort. This proves the OTHER half: that
 * Realtime, RLS and Storage actually behave against a real project.
 *
 * It uses TWO independent Supabase clients in one page, because that is exactly
 * what a referee and a camera are — separate sockets. Broadcast is configured
 * with `self: false`, so one client never hears its own messages, and two
 * channels on the same client would not hear each other either.
 *
 * Everything it creates is namespaced to one throwaway session code and cleaned
 * up at the end.
 */

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { supabaseEnv, supabaseConfigured, CLIP_BUCKET } from './lib/supabaseConfig';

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

function makeClient(): SupabaseClient {
  return createClient(supabaseEnv.url!, supabaseEnv.anonKey!, {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { params: { eventsPerSecond: 40 } },
  });
}

const CODE = `T${Math.random().toString(36).slice(2, 4).toUpperCase()}X`.slice(0, 4);

async function run() {
  if (!supabaseConfigured) {
    check(false, 'Supabase is configured', 'set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY');
    return;
  }
  log(`      using throwaway session code ${CODE}`);

  const referee = makeClient(); // stands in for the laptop
  const camera = makeClient(); // stands in for a phone

  /* ----------------------------------------------------------- 1. RLS write */
  const { error: insertErr } = await referee
    .from('sessions')
    .insert({ code: CODE, court_number: '7', active: true, transport: 'both' });
  check(!insertErr, 'anon can create a session (RLS insert policy)', insertErr?.message ?? '');
  if (insertErr) return;

  /* ---------------------------------------------------------- 2. the RPC */
  const { data: found, error: rpcErr } = await camera.rpc('get_session', { p_code: CODE });
  const foundRow = (Array.isArray(found) ? found[0] : found) as { code?: string } | null;
  check(!rpcErr && foundRow?.code === CODE, 'get_session finds it by code', rpcErr?.message ?? '');

  const { data: missing } = await camera.rpc('get_session', { p_code: 'ZZZZ' });
  const missingRow = (Array.isArray(missing) ? missing[0] : missing) as { code?: string } | null;
  // A composite-returning function yields a row of NULLs, not an absent row.
  check(
    !missingRow || missingRow.code === null || missingRow.code === undefined,
    'a non-existent code yields no usable row',
    JSON.stringify(missingRow)?.slice(0, 60) ?? 'null',
  );

  /* ------------------------------------------------------------ 3. Presence */
  let seenByReferee: string[] = [];
  const rosterTopic = `session:${CODE}`;
  const camId = 'cam-livetest';

  const refRoster = referee.channel(rosterTopic, {
    config: { presence: { key: 'ref-livetest' } },
  });
  const sync = () => {
    seenByReferee = Object.keys(refRoster.presenceState()).filter((k) => k.startsWith('cam-'));
  };
  refRoster.on('presence', { event: 'sync' }, sync).on('presence', { event: 'join' }, sync);
  await new Promise<void>((resolve) => refRoster.subscribe((s) => s === 'SUBSCRIBED' && resolve()));

  const camRoster = camera.channel(rosterTopic, { config: { presence: { key: camId } } });
  await new Promise<void>((resolve) =>
    camRoster.subscribe(async (s) => {
      if (s !== 'SUBSCRIBED') return;
      await camRoster.track({ position: 'near_baseline', status: 'recording' });
      resolve();
    }),
  );

  const presenceOk = await until('presence sync', () => seenByReferee.includes(camId), 10_000);
  check(presenceOk, 'referee sees the camera via Presence', seenByReferee.join(','));

  /* ----------------------------------------------------------- 4. Broadcast */
  // The real signalling handshake: referee asks, camera offers, referee answers.
  const sigTopic = `signal:${CODE}`;
  let gotRequest = false;
  let gotOffer: number | null = null;
  let gotAnswer = false;

  const camSig = camera.channel(sigTopic, { config: { broadcast: { self: false } } });
  camSig.on('broadcast', { event: 'request-offer' }, () => {
    gotRequest = true;
    void camSig.send({
      type: 'broadcast',
      event: 'offer',
      payload: { cameraId: camId, payload: { sdp: 'fake', type: 'offer' } },
    });
  });
  await new Promise<void>((resolve) => camSig.subscribe((s) => s === 'SUBSCRIBED' && resolve()));

  const refSig = referee.channel(sigTopic, { config: { broadcast: { self: false } } });
  refSig.on('broadcast', { event: 'offer' }, () => {
    gotOffer = Date.now();
    void refSig.send({
      type: 'broadcast',
      event: 'answer',
      payload: { cameraId: camId, payload: { sdp: 'fake', type: 'answer' } },
    });
  });
  camSig.on('broadcast', { event: 'answer' }, () => {
    gotAnswer = true;
  });
  await new Promise<void>((resolve) => refSig.subscribe((s) => s === 'SUBSCRIBED' && resolve()));

  const started = Date.now();
  await refSig.send({ type: 'broadcast', event: 'request-offer', payload: { cameraId: camId } });

  check(await until('request-offer', () => gotRequest, 8_000), 'camera receives request-offer');
  check(await until('offer', () => gotOffer !== null, 8_000), 'referee receives the offer');
  check(await until('answer', () => gotAnswer, 8_000), 'camera receives the answer');
  log(`      full signalling round trip: ${Date.now() - started}ms`);

  /* --------------------------------------------- 5. postgres_changes + RLS */
  let challengeSeen = false;
  const chTopic = `table:challenges:${CODE}`;
  const chChannel = camera
    .channel(chTopic)
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'challenges', filter: `session_code=eq.${CODE}` },
      () => {
        challengeSeen = true;
      },
    );
  await new Promise<void>((resolve) =>
    chChannel.subscribe((s, err) => {
      if (s === 'SUBSCRIBED') resolve();
      if (s === 'CHANNEL_ERROR' || s === 'TIMED_OUT') {
        log(`      challenges channel ${s}: ${err?.message ?? ''}`);
        resolve();
      }
    }),
  );

  const challengeId = `${Date.now()}-live`;
  const tChallenge = Date.now();
  const { error: chErr } = await referee.from('challenges').insert({
    id: challengeId,
    session_code: CODE,
    created_at_ms: Date.now(),
    status: 'collecting',
    court_number: '7',
    angles_expected: 1,
    source: 'live',
  });
  check(!chErr, 'referee can create a challenge', chErr?.message ?? '');

  const sawIt = await until('challenge change event', () => challengeSeen, 12_000);
  check(
    sawIt,
    'camera sees the challenge via postgres_changes',
    sawIt ? `${Date.now() - tChallenge}ms` : 'is the table in the supabase_realtime publication?',
  );

  /* ------------------------------------------------------------- 6. Storage */
  const bytes = new Uint8Array(256 * 1024);
  crypto.getRandomValues(bytes.subarray(0, 1024));
  const blob = new Blob([bytes], { type: 'video/mp4' });
  const objectPath = `sessions/${CODE}/challenges/${challengeId}/${camId}.mp4`;

  const upStart = performance.now();
  const { error: upErr } = await camera.storage
    .from(CLIP_BUCKET)
    .upload(objectPath, blob, { contentType: 'video/mp4', upsert: true });
  const upMs = performance.now() - upStart;
  check(!upErr, 'camera can upload a clip to Storage', upErr?.message ?? `${upMs.toFixed(0)}ms`);

  if (!upErr) {
    const { data: signed, error: signErr } = await camera.storage
      .from(CLIP_BUCKET)
      .createSignedUrl(objectPath, 600);
    check(!signErr && !!signed?.signedUrl, 'signed URL issued', signErr?.message ?? '');

    if (signed?.signedUrl) {
      const dlStart = performance.now();
      const res = await fetch(signed.signedUrl, { cache: 'no-store' });
      const got = await res.blob();
      const dlMs = performance.now() - dlStart;
      check(res.ok && got.size === blob.size, 'referee can download it intact', `${got.size} bytes`);
      log(
        `      storage round trip: up ${upMs.toFixed(0)}ms / down ${dlMs.toFixed(0)}ms for ${(blob.size / 1024).toFixed(0)} KB`,
      );
    }

    const { error: delErr } = await referee.storage.from(CLIP_BUCKET).remove([objectPath]);
    check(!delErr, 'referee can delete it again (nothing persists)', delErr?.message ?? '');
  }

  /* --------------------------------------------------------------- cleanup */
  await referee.from('clips').delete().eq('session_code', CODE);
  await referee.from('challenges').delete().eq('session_code', CODE);
  // Sessions have no delete policy by design; this one expires in 12 hours.
  await referee.from('sessions').update({ active: false }).eq('code', CODE);

  for (const ch of [refRoster, camRoster, camSig, refSig, chChannel]) {
    await ch.unsubscribe();
  }
  await referee.removeAllChannels();
  await camera.removeAllChannels();

  log('');
  log(failures === 0 ? 'LIVETEST_RESULT: ALL PASS' : `LIVETEST_RESULT: ${failures} FAILURE(S)`);
}

run().catch((err) => {
  log(`FAIL  harness threw: ${err instanceof Error ? err.message : String(err)}`);
  log('LIVETEST_RESULT: HARNESS ERROR');
});
