import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Banner, Button, Field, Panel, inputClass } from '../components/ui';
import type { TransportMode } from '../types';
import { supabaseConfigured, missingConfigKeys, storageConfigured } from '../lib/supabaseConfig';

/**
 * The session helpers pull in the Supabase client, so they are imported on demand:
 * the home screen itself stays small for the devices that only pass through it.
 */
const sessionLib = () => import('../lib/session');

function normalizeCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .slice(0, 4);
}

function isValidCode(code: string): boolean {
  return /^[0-9A-Z]{4}$/.test(code);
}

export function HomeScreen() {
  const navigate = useNavigate();
  const [code, setCode] = useState('');
  const [court, setCourt] = useState('1');
  const [transport, setTransport] = useState<TransportMode>('peer');
  const [busy, setBusy] = useState<'none' | 'create' | 'join'>('none');
  const [error, setError] = useState<string | null>(null);

  const startReferee = async () => {
    setBusy('create');
    setError(null);
    try {
      const { createSession } = await sessionLib();
      const created = await createSession(court.trim() || '1', transport);
      navigate(`/ref/${created}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create a session.');
      setBusy('none');
    }
  };

  const joinCamera = async () => {
    const clean = normalizeCode(code);
    if (!isValidCode(clean)) {
      setError('Enter the 4-character code shown on the referee tablet.');
      return;
    }
    setBusy('join');
    setError(null);
    try {
      const { getSession } = await sessionLib();
      const session = await getSession(clean);
      if (!session) {
        setError(`No session ${clean}. Check the code on the referee screen.`);
        setBusy('none');
        return;
      }
      if (!session.active) {
        setError(`Session ${clean} has been closed.`);
        setBusy('none');
        return;
      }
      navigate(`/camera/${clean}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not reach the session.');
      setBusy('none');
    }
  };

  return (
    <main className="mx-auto flex min-h-full w-full max-w-lg flex-col gap-5 px-4 pt-[max(1.5rem,var(--safe-top))] pb-[max(1.5rem,var(--safe-bottom))]">
      <header className="pt-4 text-center">
        <h1 className="text-4xl font-black tracking-tight text-ink-200">
          Replay<span className="text-lime-signal">Post</span>
        </h1>
        <p className="mt-2 text-sm text-ink-400">
          Line-call appeals for pickleball. Phones on the court, replay on the bench.
        </p>
      </header>

      {!supabaseConfigured && (
        <Banner tone="warn" title="Supabase is not configured">
          Live sessions need{' '}
          <code className="text-xs">{missingConfigKeys.join(', ')}</code> in your environment. Demo
          mode and manual clip review work without it — see the README.
        </Banner>
      )}

      {error && <Banner tone="error">{error}</Banner>}

      <Panel title="Referee">
        <div className="flex flex-col gap-4 p-4">
          <Field label="Court number" hint="Goes into the challenge log and the CSV export.">
            <input
              className={inputClass}
              value={court}
              onChange={(e) => setCourt(e.target.value)}
              inputMode="numeric"
              maxLength={8}
              placeholder="1"
            />
          </Field>
          <Field
            label="Clip transport"
            hint={
              transport === 'peer'
                ? 'Phone straight to this laptop. Fastest on a good LAN, but blocked by Wi-Fi that isolates clients.'
                : transport === 'storage'
                  ? 'Via Supabase Storage. Works on any network that reaches the internet, and costs nothing on the free tier.'
                  : 'Runs both at once and times each one, so you can see which actually wins on this court.'
            }
          >
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  ['peer', 'Direct'],
                  ['storage', 'Upload'],
                  ['both', 'Both'],
                ] as [TransportMode, string][]
              ).map(([id, label]) => (
                <Button
                  key={id}
                  size="sm"
                  tone={transport === id ? 'primary' : 'ghost'}
                  pressed={transport === id}
                  disabled={id !== 'peer' && !storageConfigured}
                  onClick={() => setTransport(id)}
                  title={
                    id !== 'peer' && !storageConfigured
                      ? 'Storage is switched off for this build'
                      : undefined
                  }
                >
                  {label}
                </Button>
              ))}
            </div>
          </Field>

          <Button
            tone="primary"
            size="lg"
            onClick={() => void startReferee()}
            disabled={busy !== 'none' || !supabaseConfigured}
          >
            {busy === 'create' ? 'Creating…' : 'Start as Referee'}
          </Button>
        </div>
      </Panel>

      <Panel title="Camera">
        <div className="flex flex-col gap-4 p-4">
          <Field label="Session code" hint="4 characters, shown large on the referee screen.">
            <input
              className={`${inputClass} tnum text-center text-3xl font-black tracking-[0.4em] uppercase`}
              value={code}
              onChange={(e) => setCode(normalizeCode(e.target.value))}
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              inputMode="text"
              maxLength={4}
              placeholder="----"
              onKeyDown={(e) => {
                if (e.key === 'Enter') void joinCamera();
              }}
            />
          </Field>
          <Button
            tone="primary"
            size="lg"
            onClick={() => void joinCamera()}
            disabled={busy !== 'none' || !supabaseConfigured}
          >
            {busy === 'join' ? 'Joining…' : 'Join as Camera'}
          </Button>
        </div>
      </Panel>

      <Panel title="No hardware">
        <div className="flex flex-col gap-3 p-4">
          <p className="text-sm text-ink-400">
            Build four synthetic angles in this browser, or load your own clips, and use the full
            replay viewer with no phones and no backend.
          </p>
          <Button tone="neutral" size="lg" onClick={() => navigate('/demo')}>
            Open demo &amp; manual mode
          </Button>
        </div>
      </Panel>

      <footer className="mt-auto pt-4 text-center text-xs text-ink-400">
        No accounts. A session code is the only key — treat it like one.
      </footer>
    </main>
  );
}
