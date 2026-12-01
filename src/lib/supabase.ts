import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { missingConfigKeys, supabaseConfigured, supabaseEnv } from './supabaseConfig';

/**
 * Supabase is OPTIONAL at runtime.
 *
 * Postgres carries session state, challenges, rulings and clip metadata.
 * Realtime carries the camera roster (Presence) and WebRTC signalling
 * (Broadcast). Storage carries clip bytes for the Upload transport.
 *
 * If the config is absent the app still boots: demo mode and manual clip review
 * work entirely offline. Only live multi-device sessions need these values.
 */

let client: SupabaseClient | null = null;
let initError: string | null = null;

if (supabaseConfigured) {
  try {
    client = createClient(supabaseEnv.url!, supabaseEnv.anonKey!, {
      auth: {
        // No accounts: a session code is the only key. Persisting or refreshing
        // a session would be pure overhead.
        persistSession: false,
        autoRefreshToken: false,
      },
      realtime: {
        // Signalling is chatty for a second or two while peers connect, and
        // the default of 10/sec throttles ICE candidates into a slow start.
        params: { eventsPerSecond: 40 },
      },
    });
  } catch (err) {
    initError = err instanceof Error ? err.message : String(err);
  }
}

// Dev-only handle for debugging Realtime from the console. Stripped from
// production builds by the import.meta.env.DEV guard.
if (import.meta.env.DEV && client) {
  (window as unknown as Record<string, unknown>).__supabase = client;
}

export const supabaseInitError = initError;

/** Supabase handle, or null when running without a backend. */
export const supabase = client;

/** Throws a message worth showing a user rather than a stack trace. */
export function requireSupabase(): SupabaseClient {
  if (!client) {
    throw new Error(
      supabaseConfigured
        ? `Supabase failed to start: ${initError ?? 'unknown error'}`
        : `Supabase is not configured. Missing: ${missingConfigKeys.join(', ')}. See the README — demo mode works without it.`,
    );
  }
  return client;
}

export {
  CLIP_BUCKET,
  missingConfigKeys,
  projectRef,
  storageConfigured,
  supabaseConfigured,
} from './supabaseConfig';
