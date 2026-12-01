import { TARGET_SECONDS_TO_REPLAY } from '../config';
import type { Ruling } from '../types';
import { Button, Panel, inputClass } from './ui';

/**
 * The decision controls. Three big targets, because the referee is standing up,
 * under time pressure, and possibly being watched by a crowd.
 */
export function RulingPanel({
  ruling,
  notes,
  onRuling,
  onNotes,
  onSave,
  elapsedMs,
  saved,
  disabled,
  hint,
}: {
  ruling: Ruling | null;
  notes: string;
  onRuling: (r: Ruling) => void;
  onNotes: (n: string) => void;
  onSave: () => void;
  /** Time since the challenge was tapped; null in demo mode. */
  elapsedMs: number | null;
  saved: boolean;
  disabled?: boolean;
  hint?: string;
}) {
  const overTarget = elapsedMs !== null && elapsedMs / 1000 > TARGET_SECONDS_TO_REPLAY * 2;

  return (
    <Panel
      title="Ruling"
      action={
        elapsedMs !== null ? (
          <span
            className={`tnum text-sm font-bold ${overTarget ? 'text-amber-signal' : 'text-ink-400'}`}
          >
            {(elapsedMs / 1000).toFixed(1)}s since challenge
          </span>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-3 p-4">
        <div className="grid grid-cols-3 gap-2">
          <Button
            tone={ruling === 'IN' ? 'in' : 'ghost'}
            size="lg"
            pressed={ruling === 'IN'}
            disabled={disabled}
            onClick={() => onRuling('IN')}
          >
            IN
          </Button>
          <Button
            tone={ruling === 'OUT' ? 'out' : 'ghost'}
            size="lg"
            pressed={ruling === 'OUT'}
            disabled={disabled}
            onClick={() => onRuling('OUT')}
          >
            OUT
          </Button>
          <Button
            tone={ruling === 'UNCLEAR' ? 'unclear' : 'ghost'}
            size="lg"
            pressed={ruling === 'UNCLEAR'}
            disabled={disabled}
            onClick={() => onRuling('UNCLEAR')}
          >
            UNCLEAR
          </Button>
        </div>
        <p className="text-xs text-ink-400">
          UNCLEAR means the replay does not settle it — the original call stands.
        </p>

        <textarea
          className={`${inputClass} min-h-20 resize-y`}
          value={notes}
          onChange={(e) => onNotes(e.target.value)}
          placeholder="Notes (optional) — which angle decided it, who appealed, anything the log should remember."
          disabled={disabled}
        />

        <Button
          tone="primary"
          size="lg"
          onClick={onSave}
          disabled={disabled || !ruling || saved}
        >
          {saved ? 'Ruling saved' : 'Save ruling'}
        </Button>

        {hint && <p className="text-xs text-ink-400">{hint}</p>}
      </div>
    </Panel>
  );
}
