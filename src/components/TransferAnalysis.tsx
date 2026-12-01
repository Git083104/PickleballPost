import { positionShort } from '../config';
import type { ClipMeta, TransportMode } from '../types';
import { Button, Panel, formatBytes } from './ui';

/**
 * Upload analysis.
 *
 * The question this answers: on THIS court, on THIS Wi-Fi, which route actually
 * gets a clip to the bench faster — the direct LAN hop, or the round trip
 * through Cloud Storage?
 *
 * Run a few challenges in `both` mode and the table settles the argument. The
 * same numbers go into the CSV.
 */

function ms(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return value >= 1000 ? `${(value / 1000).toFixed(2)}s` : `${value.toFixed(0)}ms`;
}

function mbit(bytes: number, millis: number | null | undefined): string {
  if (!millis || millis <= 0) return '—';
  return `${((bytes * 8) / (millis / 1000) / 1e6).toFixed(1)} Mbit/s`;
}

export interface TransportSummary {
  peerSamples: number;
  storageSamples: number;
  peerMedianMs: number | null;
  storageMedianMs: number | null;
  peerWins: number;
  storageWins: number;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

export function summarize(allClips: ClipMeta[]): TransportSummary {
  const peer: number[] = [];
  const storage: number[] = [];
  let peerWins = 0;
  let storageWins = 0;

  for (const clip of allClips) {
    const t = clip.timings;
    if (!t) continue;
    if (typeof t.peerMs === 'number') peer.push(t.peerMs);
    // Storage cost is upload + download: the whole journey, to be fair to the
    // direct route, which is measured end to end.
    if (typeof t.uploadMs === 'number') {
      storage.push(t.uploadMs + (t.downloadMs ?? 0));
    }
    if (t.wonBy === 'peer') peerWins += 1;
    if (t.wonBy === 'storage') storageWins += 1;
  }

  return {
    peerSamples: peer.length,
    storageSamples: storage.length,
    peerMedianMs: median(peer),
    storageMedianMs: median(storage),
    peerWins,
    storageWins,
  };
}

export function TransferAnalysis({
  transport,
  onTransport,
  storageAvailable,
  clipsByChallenge,
  onPurge,
  purging,
  purgeResult,
}: {
  transport: TransportMode;
  onTransport: (mode: TransportMode) => void;
  storageAvailable: boolean;
  clipsByChallenge: Record<string, ClipMeta[]>;
  onPurge: () => void;
  purging: boolean;
  purgeResult: string | null;
}) {
  const all = Object.values(clipsByChallenge).flat();
  const summary = summarize(all);
  const recent = all
    .filter((c) => c.timings)
    .slice(-12)
    .reverse();

  const modes: { id: TransportMode; label: string; hint: string; needsStorage: boolean }[] = [
    { id: 'peer', label: 'Direct', hint: 'Phone to laptop over Wi-Fi. No cloud.', needsStorage: false },
    {
      id: 'storage',
      label: 'Upload',
      hint: 'Via Supabase Storage. Survives client isolation.',
      needsStorage: true,
    },
    {
      id: 'both',
      label: 'Both',
      hint: 'Race them and record every timing. Use this to measure.',
      needsStorage: true,
    },
  ];

  const verdict = (() => {
    if (summary.peerMedianMs === null || summary.storageMedianMs === null) return null;
    const faster = summary.peerMedianMs <= summary.storageMedianMs ? 'Direct' : 'Upload';
    const ratio =
      Math.max(summary.peerMedianMs, summary.storageMedianMs) /
      Math.max(1, Math.min(summary.peerMedianMs, summary.storageMedianMs));
    return `${faster} is ${ratio.toFixed(1)}× faster here (median of ${Math.min(
      summary.peerSamples,
      summary.storageSamples,
    )} paired clips).`;
  })();

  return (
    <Panel title="Transfer analysis">
      <div className="flex flex-col gap-4 p-4">
        <div>
          <p className="mb-2 text-xs font-semibold tracking-wider text-ink-400 uppercase">
            Transport
          </p>
          <div className="grid grid-cols-3 gap-2">
            {modes.map((m) => {
              const disabled = m.needsStorage && !storageAvailable;
              return (
                <Button
                  key={m.id}
                  size="sm"
                  tone={transport === m.id ? 'primary' : 'ghost'}
                  pressed={transport === m.id}
                  disabled={disabled}
                  onClick={() => onTransport(m.id)}
                  title={disabled ? 'Storage is switched off for this build' : m.hint}
                >
                  {m.label}
                </Button>
              );
            })}
          </div>
          <p className="mt-2 text-xs text-ink-400">
            {modes.find((m) => m.id === transport)?.hint}
          </p>
          {!storageAvailable && (
            <p className="mt-1 text-xs text-amber-signal">
              The upload routes are switched off by <code>VITE_SUPABASE_STORAGE=false</code>.
              Remove it to enable them — Supabase Storage is on the free tier, so there is
              nothing to pay for.
            </p>
          )}
        </div>

        {(summary.peerSamples > 0 || summary.storageSamples > 0) && (
          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-xl bg-ink-800/60 px-3 py-2">
              <div className="text-[10px] font-semibold tracking-wider text-ink-400 uppercase">
                Direct median
              </div>
              <div className="tnum text-lg font-bold text-ink-200">
                {ms(summary.peerMedianMs)}
              </div>
              <div className="text-[10px] text-ink-400">
                {summary.peerSamples} clip{summary.peerSamples === 1 ? '' : 's'} ·{' '}
                {summary.peerWins} first
              </div>
            </div>
            <div className="rounded-xl bg-ink-800/60 px-3 py-2">
              <div className="text-[10px] font-semibold tracking-wider text-ink-400 uppercase">
                Upload median
              </div>
              <div className="tnum text-lg font-bold text-ink-200">
                {ms(summary.storageMedianMs)}
              </div>
              <div className="text-[10px] text-ink-400">
                {summary.storageSamples} clip{summary.storageSamples === 1 ? '' : 's'} ·{' '}
                {summary.storageWins} first
              </div>
            </div>
          </div>
        )}

        {verdict && (
          <p className="rounded-lg bg-lime-signal/10 px-3 py-2 text-sm text-lime-signal">
            {verdict}
          </p>
        )}

        {recent.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full min-w-120 text-left text-xs">
              <thead>
                <tr className="border-b border-ink-700/70 text-[10px] tracking-wider text-ink-400 uppercase">
                  <th className="py-1.5 pr-2 font-semibold">Angle</th>
                  <th className="py-1.5 pr-2 font-semibold">Size</th>
                  <th className="py-1.5 pr-2 font-semibold">Harvest</th>
                  <th className="py-1.5 pr-2 font-semibold">Direct</th>
                  <th className="py-1.5 pr-2 font-semibold">Upload</th>
                  <th className="py-1.5 pr-2 font-semibold">Download</th>
                  <th className="py-1.5 font-semibold">Won</th>
                </tr>
              </thead>
              <tbody>
                {recent.map((clip, i) => {
                  const t = clip.timings!;
                  return (
                    <tr key={`${clip.cameraId}-${i}`} className="border-b border-ink-800">
                      <td className="py-1.5 pr-2">
                        {clip.position ? positionShort(clip.position) : clip.cameraId}
                      </td>
                      <td className="tnum py-1.5 pr-2 text-ink-400">
                        {formatBytes(clip.sizeBytes)}
                      </td>
                      <td className="tnum py-1.5 pr-2 text-ink-400">{ms(t.harvestMs)}</td>
                      <td
                        className={`tnum py-1.5 pr-2 ${t.peerError ? 'text-red-signal' : ''}`}
                        title={t.peerError ?? mbit(clip.sizeBytes, t.peerMs)}
                      >
                        {t.peerError ? 'failed' : ms(t.peerMs)}
                      </td>
                      <td
                        className={`tnum py-1.5 pr-2 ${t.uploadError ? 'text-red-signal' : ''}`}
                        title={t.uploadError ?? mbit(clip.sizeBytes, t.uploadMs)}
                      >
                        {t.uploadError ? 'failed' : ms(t.uploadMs)}
                      </td>
                      <td className="tnum py-1.5 pr-2 text-ink-400">{ms(t.downloadMs)}</td>
                      <td className="py-1.5">
                        {t.wonBy === 'peer' ? (
                          <span className="font-semibold text-lime-signal">direct</span>
                        ) : t.wonBy === 'storage' ? (
                          <span className="font-semibold text-sky-signal">upload</span>
                        ) : (
                          <span className="text-ink-400">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {storageAvailable && (
          <div className="flex flex-col gap-2 border-t border-ink-700/70 pt-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-ink-400">
                Clips are deleted from the bucket as soon as they arrive. This clears anything
                left behind.
              </span>
              <Button size="sm" tone="ghost" onClick={onPurge} disabled={purging}>
                {purging ? 'Clearing…' : 'Clear bucket'}
              </Button>
            </div>
            {purgeResult && <p className="text-xs text-lime-signal">{purgeResult}</p>}
          </div>
        )}
      </div>
    </Panel>
  );
}
