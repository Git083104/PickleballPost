/**
 * Config presence check, deliberately free of any Supabase import.
 *
 * Screens need to know whether live sessions are possible in order to render,
 * but asking that question must not drag the Supabase client into the first
 * chunk every device downloads. `lib/supabase.ts` consumes this.
 */

const REQUIRED_KEYS = ['VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY'] as const;

const env = import.meta.env as unknown as Record<string, string | undefined>;

export const supabaseEnv = {
  url: env.VITE_SUPABASE_URL,
  anonKey: env.VITE_SUPABASE_ANON_KEY,
};

export const missingConfigKeys: string[] = REQUIRED_KEYS.filter((k) => !env[k]?.trim());

export const supabaseConfigured = missingConfigKeys.length === 0;

/**
 * The Upload transport needs a Storage bucket. It costs nothing extra —
 * Storage is on the Supabase free tier — so it is on by default and only
 * switches off if you explicitly set the flag to 'false'.
 */
export const storageConfigured =
  supabaseConfigured && env.VITE_SUPABASE_STORAGE !== 'false';

export const CLIP_BUCKET = env.VITE_SUPABASE_CLIP_BUCKET?.trim() || 'clips';

/** Project ref, for showing which backend a session is talking to. */
export const projectRef = (() => {
  try {
    return supabaseEnv.url ? new URL(supabaseEnv.url).hostname.split('.')[0]! : null;
  } catch {
    return null;
  }
})();
