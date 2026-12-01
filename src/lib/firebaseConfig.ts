/**
 * Config presence check, deliberately free of any Firebase import.
 *
 * Screens need to know whether live sessions are possible in order to render,
 * but asking that question must not drag the ~500KB Firestore SDK into the
 * first chunk every device downloads. `lib/firebase.ts` consumes this.
 */

const REQUIRED_KEYS = [
  'VITE_FIREBASE_API_KEY',
  'VITE_FIREBASE_AUTH_DOMAIN',
  'VITE_FIREBASE_PROJECT_ID',
  'VITE_FIREBASE_APP_ID',
] as const;

const env = import.meta.env as unknown as Record<string, string | undefined>;

export const firebaseEnv = {
  apiKey: env.VITE_FIREBASE_API_KEY,
  authDomain: env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: env.VITE_FIREBASE_PROJECT_ID,
  appId: env.VITE_FIREBASE_APP_ID,
  storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID,
};

export const missingConfigKeys: string[] = REQUIRED_KEYS.filter((k) => !env[k]?.trim());

export const firebaseConfigured = missingConfigKeys.length === 0;

/**
 * Cloud Storage is OPTIONAL and needs one extra value plus the Blaze plan.
 * Without it the app simply never offers the storage transport; the WebRTC
 * route is unaffected.
 */
export const storageConfigured =
  firebaseConfigured && Boolean(env.VITE_FIREBASE_STORAGE_BUCKET?.trim());

export const projectId = env.VITE_FIREBASE_PROJECT_ID ?? null;
