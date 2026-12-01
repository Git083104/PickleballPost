import { positionShort } from '../config';
import type { ChallengeDoc, ClipMeta } from '../types';

/**
 * CSV export of the challenge log — the artefact the tournament keeps.
 * Columns are exactly the ones asked for, plus the two measured latencies,
 * because the whole point of the pilot is to find out whether the 15-second
 * target holds in a real gym.
 */

const COLUMNS = [
  'time',
  'court',
  'ruling',
  'seconds_to_decide',
  'angles_available',
  'angle_positions',
  'first_clip_seconds',
  'all_clips_seconds',
  // Upload analysis: per-route medians for this challenge, so a spreadsheet can
  // answer "which transport is faster here" without opening the app.
  'direct_ms_median',
  'upload_ms_median',
  'download_ms_median',
  'harvest_ms_median',
  'won_by',
  'route_failures',
  'source',
  'notes',
] as const;

function escapeCell(value: unknown): string {
  const s = value === null || value === undefined ? '' : String(value);
  // Guard against a leading =, +, - or @ being treated as a formula in Excel.
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export interface LogRow {
  challenge: ChallengeDoc;
  clips: ClipMeta[];
}

function median(values: number[]): string {
  if (values.length === 0) return '';
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!.toFixed(0);
}

/** Pulls one timing field off every clip that has it. */
function pick(clips: ClipMeta[], get: (t: NonNullable<ClipMeta['timings']>) => number | null | undefined): number[] {
  const out: number[] = [];
  for (const clip of clips) {
    const value = clip.timings ? get(clip.timings) : null;
    if (typeof value === 'number' && Number.isFinite(value)) out.push(value);
  }
  return out;
}

/** Which route delivered the angles the referee actually watched. */
function wonBy(clips: ClipMeta[]): string {
  const wins = new Set(
    clips.map((c) => c.timings?.wonBy).filter((w): w is 'peer' | 'storage' => Boolean(w)),
  );
  if (wins.size === 0) return '';
  if (wins.size > 1) return 'mixed';
  return [...wins][0] === 'peer' ? 'direct' : 'upload';
}

/** Counts routes that errored, so a quiet failure cannot hide in the medians. */
function routeFailures(clips: ClipMeta[]): string {
  let direct = 0;
  let upload = 0;
  for (const clip of clips) {
    if (clip.timings?.peerError) direct += 1;
    if (clip.timings?.uploadError) upload += 1;
  }
  if (direct === 0 && upload === 0) return '';
  const parts: string[] = [];
  if (direct) parts.push(`direct:${direct}`);
  if (upload) parts.push(`upload:${upload}`);
  return parts.join(' ');
}

export function challengeLogToCsv(rows: LogRow[]): string {
  const lines = [COLUMNS.join(',')];
  for (const { challenge, clips } of rows) {
    const ready = clips.filter((c) => c.transferState === 'ready');
    lines.push(
      [
        new Date(challenge.createdAtMs).toISOString(),
        challenge.courtNumber,
        challenge.ruling ?? 'NO RULING',
        challenge.secondsToDecide ?? '',
        ready.length,
        ready
          .map((c) => (c.position ? positionShort(c.position) : c.cameraId))
          .sort()
          .join(' | '),
        challenge.firstClipMs === null ? '' : (challenge.firstClipMs / 1000).toFixed(2),
        challenge.allClipsMs === null ? '' : (challenge.allClipsMs / 1000).toFixed(2),
        median(pick(clips, (t) => t.peerMs)),
        median(pick(clips, (t) => t.uploadMs)),
        median(pick(clips, (t) => t.downloadMs)),
        median(pick(clips, (t) => t.harvestMs)),
        wonBy(clips),
        routeFailures(clips),
        challenge.source,
        challenge.notes,
      ]
        .map(escapeCell)
        .join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

export function downloadCsv(filename: string, csv: string): void {
  // BOM so Excel opens UTF-8 correctly.
  const blob = new Blob([`﻿${csv}`], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
