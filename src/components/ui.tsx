import type { ReactNode } from 'react';

type ButtonTone = 'primary' | 'neutral' | 'ghost' | 'danger' | 'in' | 'out' | 'unclear';

const toneClasses: Record<ButtonTone, string> = {
  primary:
    'bg-lime-signal text-ink-950 hover:bg-lime-signal/85 active:bg-lime-signal/70 disabled:bg-ink-700 disabled:text-ink-400',
  neutral:
    'bg-ink-700 text-ink-200 hover:bg-ink-600 active:bg-ink-600/80 disabled:bg-ink-800 disabled:text-ink-400',
  ghost:
    'bg-transparent text-ink-200 ring-1 ring-inset ring-ink-600 hover:bg-ink-800 disabled:text-ink-400',
  danger: 'bg-red-signal text-white hover:bg-red-signal/85 disabled:bg-ink-700',
  in: 'bg-emerald-500 text-ink-950 hover:bg-emerald-400 disabled:bg-ink-700 disabled:text-ink-400',
  out: 'bg-red-signal text-white hover:bg-red-signal/85 disabled:bg-ink-700 disabled:text-ink-400',
  unclear:
    'bg-amber-signal text-ink-950 hover:bg-amber-signal/85 disabled:bg-ink-700 disabled:text-ink-400',
};

export function Button({
  children,
  onClick,
  tone = 'neutral',
  size = 'md',
  disabled,
  className = '',
  type = 'button',
  title,
  ariaLabel,
  pressed,
}: {
  children: ReactNode;
  onClick?: () => void;
  tone?: ButtonTone;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  disabled?: boolean;
  className?: string;
  type?: 'button' | 'submit';
  title?: string;
  ariaLabel?: string;
  pressed?: boolean;
}) {
  const sizes = {
    sm: 'px-3 py-1.5 text-sm rounded-lg',
    md: 'px-4 py-2.5 text-base rounded-xl',
    lg: 'px-6 py-4 text-lg rounded-2xl',
    xl: 'px-8 py-6 text-2xl rounded-3xl',
  }[size];
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={ariaLabel}
      aria-pressed={pressed}
      className={`font-semibold transition-colors select-none disabled:cursor-not-allowed ${sizes} ${toneClasses[tone]} ${className}`}
    >
      {children}
    </button>
  );
}

export function Panel({
  children,
  className = '',
  title,
  action,
}: {
  children: ReactNode;
  className?: string;
  title?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <section
      className={`rounded-2xl bg-ink-900 ring-1 ring-inset ring-ink-700/70 ${className}`}
    >
      {(title || action) && (
        <header className="flex items-center justify-between gap-3 border-b border-ink-700/70 px-4 py-3">
          <h2 className="text-sm font-semibold tracking-wide text-ink-200 uppercase">{title}</h2>
          {action}
        </header>
      )}
      {children}
    </section>
  );
}

export function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
}) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-xs font-semibold tracking-wide text-ink-400 uppercase">
        {label}
      </span>
      {children}
      {hint && <span className="mt-1 block text-xs text-ink-400">{hint}</span>}
    </label>
  );
}

export const inputClass =
  'w-full rounded-xl bg-ink-800 px-4 py-3 text-base text-ink-200 ring-1 ring-inset ring-ink-600 outline-none placeholder:text-ink-400 focus:ring-2 focus:ring-sky-signal';

export function Banner({
  tone = 'info',
  title,
  children,
  action,
}: {
  tone?: 'info' | 'warn' | 'error' | 'ok';
  title?: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  const tones = {
    info: 'bg-sky-signal/10 text-sky-signal ring-sky-signal/30',
    warn: 'bg-amber-signal/10 text-amber-signal ring-amber-signal/30',
    error: 'bg-red-signal/10 text-red-signal ring-red-signal/30',
    ok: 'bg-lime-signal/10 text-lime-signal ring-lime-signal/30',
  }[tone];
  return (
    <div className={`rounded-xl px-4 py-3 text-sm ring-1 ring-inset ${tones}`} role="status">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          {title && <p className="font-semibold">{title}</p>}
          {children && <div className="text-ink-200/90">{children}</div>}
        </div>
        {action}
      </div>
    </div>
  );
}

export function Spinner({ className = 'size-4' }: { className?: string }) {
  return (
    <svg className={`animate-spin ${className}`} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path
        d="M21 12a9 9 0 0 0-9-9"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function Stat({
  label,
  value,
  tone = 'default',
}: {
  label: string;
  value: ReactNode;
  tone?: 'default' | 'good' | 'warn' | 'bad';
}) {
  const colors = {
    default: 'text-ink-200',
    good: 'text-lime-signal',
    warn: 'text-amber-signal',
    bad: 'text-red-signal',
  }[tone];
  return (
    <div className="rounded-xl bg-ink-800/60 px-3 py-2">
      <div className="text-[10px] font-semibold tracking-wider text-ink-400 uppercase">
        {label}
      </div>
      <div className={`tnum text-lg font-bold ${colors}`}>{value}</div>
    </div>
  );
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function formatSeconds(ms: number): string {
  const s = ms / 1000;
  return `${s.toFixed(1)}s`;
}

export function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}
