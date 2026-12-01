import { initializeApp, type FirebaseApp } from 'firebase/app';
import { connectFirestoreEmulator, getFirestore, type Firestore } from 'firebase/firestore';
import { connectStorageEmulator, getStorage, type FirebaseStorage } from 'firebase/storage';
import {
  firebaseConfigured,
  firebaseEnv,
  missingConfigKeys,
  storageConfigured,
} from './firebaseConfig';

/**
 * Firebase is OPTIONAL at runtime.
 *
 * Firestore carries session state, the camera roster, challenges and rulings —
 * all small documents, comfortably inside the free Spark plan. Clip *bytes*
 * never touch Firebase; they go camera-to-referee over a WebRTC data channel
 * (see `lib/peer.ts`), which is why Cloud Storage — and therefore the Blaze
 * plan it now requires — is not needed at all.
 *
 * If the config is absent the app still boots: demo mode and manual clip review
 * work entirely offline. Only live multi-device sessions need these four values.
 */

let app: FirebaseApp | null = null;
let firestore: Firestore | null = null;
let storage: FirebaseStorage | null = null;
let initError: string | null = null;

if (firebaseConfigured) {
  try {
    app = initializeApp({
      apiKey: firebaseEnv.apiKey!,
      authDomain: firebaseEnv.authDomain!,
      projectId: firebaseEnv.projectId!,
      appId: firebaseEnv.appId!,
      // Unused (no Cloud Storage), but harmless if present.
      storageBucket: firebaseEnv.storageBucket,
      messagingSenderId: firebaseEnv.messagingSenderId,
    });
    firestore = getFirestore(app);

    // Local rehearsal without touching a real project:
    //   firebase emulators:start --only firestore
    //   VITE_FIRESTORE_EMULATOR_HOST=localhost:8080 npm run dev
    const emulator = (import.meta.env as unknown as Record<string, string | undefined>)
      .VITE_FIRESTORE_EMULATOR_HOST;
    if (emulator) {
      const [host, port] = emulator.split(':');
      connectFirestoreEmulator(firestore, host || 'localhost', Number(port) || 8080);
    }

    if (storageConfigured) {
      storage = getStorage(app);
      const storageEmulator = (import.meta.env as unknown as Record<string, string | undefined>)
        .VITE_STORAGE_EMULATOR_HOST;
      if (storageEmulator) {
        const [h, p] = storageEmulator.split(':');
        connectStorageEmulator(storage, h || 'localhost', Number(p) || 9199);
      }
    }
  } catch (err) {
    initError = err instanceof Error ? err.message : String(err);
  }
}

export const firebaseInitError = initError;

/** Firestore handle, or null when the app is running without Firebase. */
export const db = firestore;

/** Cloud Storage handle, or null when the bucket is not configured. */
export const storageRef = storage;

export function requireStorage(): FirebaseStorage {
  if (!storage) {
    throw new Error(
      'Cloud Storage is not configured. Add VITE_FIREBASE_STORAGE_BUCKET and enable Storage in the Firebase console (needs the Blaze plan).',
    );
  }
  return storage;
}

/** Throws a message worth showing a user rather than a stack trace. */
export function requireDb(): Firestore {
  if (!firestore) {
    throw new Error(
      firebaseConfigured
        ? `Firebase failed to start: ${initError ?? 'unknown error'}`
        : `Firebase is not configured. Missing: ${missingConfigKeys.join(', ')}. See the README — demo mode works without it.`,
    );
  }
  return firestore;
}

export { firebaseConfigured, missingConfigKeys, projectId, storageConfigured } from './firebaseConfig';
