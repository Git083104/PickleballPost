import { positionShort } from '../config';
import { challengeLogToCsv, downloadCsv, type LogRow } from '../lib/csv';
import type { ChallengeDoc, ClipMeta } from '../types';
import { Button, Panel, formatClock } from './ui';

/**
 * The challenge log — the tournament's record, and the pilot's data set.
 * Exports exactly the columns asked for plus the two measured latencies.
 */
export function ChallengeLog({
  challenges,
  clipsByChallenge,
  court,
  onReopen,
  activeId,
}: {
  challenges: ChallengeDoc[];
  clipsByChallenge: Record<string, ClipMeta[]>;
  court: string;
  onReopen: (challenge: ChallengeDoc) => void;
  activeId: string | null;
}) {
  const rows: LogRow[] = challenges.map((challenge) => ({
    challenge,
    clips: clipsByChallenge[challenge.id] ?? [],
  }));

  const exportCsv = () => {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    downloadCsv(`replaypost-court${court || 'x'}-${stamp}.csv`, challengeLogToCsv(rows));
  };

  const ruled = challenges.filter((c) => c.ruling !== null);
  const medianDecide = (() => {
    const times = ruled
      .map((c) => c.secondsToDecide)
      .filter((n): n is number => typeof n === 'number')
      .sort((a, b) => a - b);
    if (times.length === 0) return null;
    return times[Math.floor(times.length / 2)]!;
  })();

  return (
    <Panel
      title={`Challenge log (${challenges.length})`}
      action={
        <div className="flex items-center gap-3">
          {medianDecide !== null && (
            <span className="tnum text-xs text-ink-400">median {medianDecide.toFixed(1)}s</span>
          )}
          <Button size="sm" tone="neutral" onClick={exportCsv} disabled={challenges.length === 0}>
            Export CSV
          </Button>
        </div>
      }
    >
      {challenges.length === 0 ? (
        <p className="p-6 text-center text-sm text-ink-400">
          No challenges yet. Every tap of CHALLENGE lands here with its ruling, the time it took to
          decide, and which angles were available.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-200 text-left text-sm">
            <thead>
              <tr className="border-b border-ink-700/70 text-[10px] tracking-wider text-ink-400 uppercase">
                <th className="px-3 py-2 font-semibold">Time</th>
                <th className="px-3 py-2 font-semibold">Court</th>
                <th className="px-3 py-2 font-semibold">Ruling</th>
                <th className="px-3 py-2 font-semibold">Decide</th>
                <th className="px-3 py-2 font-semibold">Angles</th>
                <th className="px-3 py-2 font-semibold">1st clip</th>
                <th className="px-3 py-2 font-semibold">All</th>
                <th className="px-3 py-2 font-semibold">Notes</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {rows.map(({ challenge, clips }) => {
                const ready = clips.filter((c) => c.transferState === 'ready');
                return (
                  <tr
                    key={challenge.id}
                    className={`border-b border-ink-800 ${challenge.id === activeId ? 'bg-ink-800/60' : ''}`}
                  >
                    <td className="tnum px-3 py-2 whitespace-nowrap text-ink-400">
                      {formatClock(challenge.createdAtMs)}
                    </td>
                    <td className="px-3 py-2">{challenge.courtNumber}</td>
                    <td className="px-3 py-2">
                      <RulingBadge ruling={challenge.ruling} />
                    </td>
                    <td className="tnum px-3 py-2">
                      {challenge.secondsToDecide === null
                        ? '—'
                        : `${challenge.secondsToDecide.toFixed(1)}s`}
                    </td>
                    <td className="px-3 py-2 text-xs text-ink-400">
                      {ready.length === 0
                        ? '—'
                        : ready
                            .map((c) => (c.position ? positionShort(c.position) : '?'))
                            .join(', ')}
                    </td>
                    <td className="tnum px-3 py-2 text-xs">
                      {challenge.firstClipMs === null
                        ? '—'
                        : `${(challenge.firstClipMs / 1000).toFixed(1)}s`}
                    </td>
                    <td className="tnum px-3 py-2 text-xs">
                      {challenge.allClipsMs === null
                        ? '—'
                        : `${(challenge.allClipsMs / 1000).toFixed(1)}s`}
                    </td>
                    <td className="max-w-64 truncate px-3 py-2 text-xs text-ink-400">
                      {challenge.notes || (challenge.source !== 'live' ? challenge.source : '')}
                    </td>
                    <td className="px-3 py-2">
                      <Button size="sm" tone="ghost" onClick={() => onReopen(challenge)}>
                        reopen
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

function RulingBadge({ ruling }: { ruling: ChallengeDoc['ruling'] }) {
  if (ruling === null) {
    return <span className="text-xs text-ink-400">no ruling</span>;
  }
  const tone =
    ruling === 'IN'
      ? 'bg-emerald-500/20 text-emerald-400'
      : ruling === 'OUT'
        ? 'bg-red-signal/20 text-red-signal'
        : 'bg-amber-signal/20 text-amber-signal';
  return (
    <span className={`rounded-md px-2 py-0.5 text-xs font-bold ${tone}`}>{ruling}</span>
  );
}
