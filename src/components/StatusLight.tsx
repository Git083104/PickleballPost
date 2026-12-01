import type { CameraStatus } from '../types';

export const STATUS_META: Record<
  CameraStatus,
  { label: string; color: string; text: string; pulse: boolean }
> = {
  joining: { label: 'Connecting', color: '#38bdf8', text: 'text-sky-signal', pulse: true },
  ready: { label: 'Buffering', color: '#38bdf8', text: 'text-sky-signal', pulse: true },
  recording: { label: 'Recording', color: '#c8ff3d', text: 'text-lime-signal', pulse: true },
  sending: { label: 'Sending clip', color: '#ffb224', text: 'text-amber-signal', pulse: true },
  error: { label: 'Problem', color: '#ff4d4f', text: 'text-red-signal', pulse: false },
  disconnected: { label: 'Disconnected', color: '#ff4d4f', text: 'text-red-signal', pulse: true },
};

/**
 * The thing a person 30 feet away has to be able to read at a glance: is this
 * phone actually recording?
 */
export function StatusLight({
  status,
  size = 'lg',
  detail,
}: {
  status: CameraStatus;
  size?: 'sm' | 'lg';
  detail?: string;
}) {
  const meta = STATUS_META[status];
  if (size === 'sm') {
    return (
      <span className="inline-flex items-center gap-2">
        <span
          className={`size-2.5 shrink-0 rounded-full ${meta.pulse ? 'pulse-ring' : ''}`}
          style={{ background: meta.color, ['--pulse-color' as string]: meta.color }}
        />
        <span className={`text-sm font-semibold ${meta.text}`}>{meta.label}</span>
      </span>
    );
  }

  return (
    <div className="flex flex-col items-center gap-4">
      <div
        className={`flex size-36 items-center justify-center rounded-full ${meta.pulse ? 'pulse-ring' : ''}`}
        style={{
          background: `radial-gradient(circle at 35% 30%, ${meta.color}, color-mix(in oklab, ${meta.color} 45%, #060a14))`,
          ['--pulse-color' as string]: meta.color,
        }}
        role="img"
        aria-label={`Status: ${meta.label}`}
      >
        <span className="text-5xl" aria-hidden="true">
          {status === 'recording'
            ? '●'
            : status === 'sending'
              ? '↑'
              : status === 'error' || status === 'disconnected'
                ? '!'
                : '…'}
        </span>
      </div>
      <div className="text-center">
        <p className={`text-3xl font-black tracking-tight ${meta.text}`}>{meta.label}</p>
        {detail && <p className="mt-1 text-sm text-ink-400">{detail}</p>}
      </div>
    </div>
  );
}
