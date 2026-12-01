import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDocs,
  onSnapshot,
  setDoc,
} from 'firebase/firestore';
import { requireDb } from './firebase';

/**
 * WebRTC signaling over Firestore.
 *
 * The camera is the offerer (it knows when it joins); the referee answers. Both
 * sides trickle ICE candidates into their own subcollection and read the other's.
 *
 * Documents live under the camera they belong to, so cleaning up a camera cleans
 * up its signaling state:
 *
 *   sessions/{code}/cameras/{cameraId}
 *     rtc/offer           { sdp, type }
 *     rtc/answer          { sdp, type }
 *     rtc/offer/cand/*    camera -> referee candidates
 *     rtc/answer/cand/*   referee -> camera candidates
 */

const offerDoc = (code: string, cameraId: string) =>
  doc(requireDb(), 'sessions', code, 'cameras', cameraId, 'rtc', 'offer');
const answerDoc = (code: string, cameraId: string) =>
  doc(requireDb(), 'sessions', code, 'cameras', cameraId, 'rtc', 'answer');
const offerCands = (code: string, cameraId: string) =>
  collection(requireDb(), 'sessions', code, 'cameras', cameraId, 'rtc', 'offer', 'cand');
const answerCands = (code: string, cameraId: string) =>
  collection(requireDb(), 'sessions', code, 'cameras', cameraId, 'rtc', 'answer', 'cand');

export async function publishOffer(
  code: string,
  cameraId: string,
  offer: RTCSessionDescriptionInit,
): Promise<void> {
  await setDoc(offerDoc(code, cameraId), {
    sdp: offer.sdp ?? '',
    type: offer.type,
    at: Date.now(),
  });
}

export async function publishAnswer(
  code: string,
  cameraId: string,
  answer: RTCSessionDescriptionInit,
): Promise<void> {
  await setDoc(answerDoc(code, cameraId), {
    sdp: answer.sdp ?? '',
    type: answer.type,
    at: Date.now(),
  });
}

export function watchOffer(
  code: string,
  cameraId: string,
  onOffer: (offer: RTCSessionDescriptionInit, at: number) => void,
): () => void {
  return onSnapshot(offerDoc(code, cameraId), (snap) => {
    const d = snap.data();
    if (d?.sdp && d?.type) onOffer({ sdp: d.sdp as string, type: d.type as RTCSdpType }, Number(d.at ?? 0));
  });
}

export function watchAnswer(
  code: string,
  cameraId: string,
  onAnswer: (answer: RTCSessionDescriptionInit) => void,
): () => void {
  return onSnapshot(answerDoc(code, cameraId), (snap) => {
    const d = snap.data();
    if (d?.sdp && d?.type) onAnswer({ sdp: d.sdp as string, type: d.type as RTCSdpType });
  });
}

export async function addCandidate(
  code: string,
  cameraId: string,
  side: 'offer' | 'answer',
  candidate: RTCIceCandidate,
): Promise<void> {
  const col = side === 'offer' ? offerCands(code, cameraId) : answerCands(code, cameraId);
  await addDoc(col, { ...candidate.toJSON(), at: Date.now() });
}

export function watchCandidates(
  code: string,
  cameraId: string,
  side: 'offer' | 'answer',
  onCandidate: (candidate: RTCIceCandidateInit) => void,
): () => void {
  const col = side === 'offer' ? offerCands(code, cameraId) : answerCands(code, cameraId);
  return onSnapshot(col, (snap) => {
    for (const change of snap.docChanges()) {
      if (change.type !== 'added') continue;
      const d = change.doc.data();
      onCandidate({
        candidate: d.candidate as string,
        sdpMid: (d.sdpMid as string | null) ?? null,
        sdpMLineIndex: (d.sdpMLineIndex as number | null) ?? null,
        usernameFragment: (d.usernameFragment as string | null) ?? null,
      });
    }
  });
}

/** Clears stale SDP and candidates so a reconnect starts from a clean slate. */
export async function clearSignaling(code: string, cameraId: string): Promise<void> {
  const jobs: Promise<unknown>[] = [
    deleteDoc(offerDoc(code, cameraId)).catch(() => undefined),
    deleteDoc(answerDoc(code, cameraId)).catch(() => undefined),
  ];
  for (const col of [offerCands(code, cameraId), answerCands(code, cameraId)]) {
    const snap = await getDocs(col).catch(() => null);
    if (snap) for (const d of snap.docs) jobs.push(deleteDoc(d.ref).catch(() => undefined));
  }
  await Promise.all(jobs);
}
