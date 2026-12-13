/** Shared data contracts. Everything in src/core is DOM-free (see tsconfig.core.json). */

/** OHLCV bar. `time` = bar open, epoch milliseconds. */
export interface Bar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
  /** Optional monotonically increasing revision. Older revisions of the same bar are dropped. */
  seq?: number;
}

/** A single trade. `id` makes de-duplication exact; without it we fall back to (time, price, size). */
export interface Tick {
  time: number;
  price: number;
  size?: number;
  id?: string | number;
}

export type FeedEvent = Bar | Tick;
export type SeriesType = 'candles' | 'line' | 'area';
export type ScaleMode = 'linear' | 'log' | 'percent';
export type FeedStatus = 'live' | 'reconnecting' | 'offline';
export type Tool = 'pan' | 'lens';

/** Per-row provenance bits. The integrity ribbon and legend read these. */
export const FLAG = {
  LIVE: 1, // built from live events (not from a history snapshot)
  CORRECTED: 2, // changed after the fact by a late event
  LATE: 4, // inserted out of order
  BACKFILL: 8, // arrived through mergeHistory after a gap/reconnect
  EMPTY: 16, // slot with no data (short gap kept to scale)
  BREAK: 32, // long gap collapsed into a seam before this row
  PARTIAL: 64, // aggregated from fewer base bars than the timeframe holds
} as const;

export interface Timeframe {
  label: string;
  ms: number;
}

const UNIT: Record<string, number> = { s: 1e3, m: 6e4, h: 36e5, D: 864e5, d: 864e5, W: 6048e5, w: 6048e5 };

export function parseTimeframe(label: string): Timeframe {
  const m = /^(\d+)([smhDdWw])$/.exec(label);
  if (!m) throw new Error(`kairos: bad timeframe "${label}" (use e.g. 1m, 15m, 4h, 1D, 1W)`);
  return { label, ms: Number(m[1]) * UNIT[m[2]] };
}

const WEEK = 6048e5;
/** Bucket start for time `t`. Epoch-aligned (UTC); weeks start Monday (epoch was a Thursday). */
export function bucketStart(t: number, ms: number): number {
  const off = ms % WEEK === 0 ? 4 * 864e5 : 0;
  return Math.floor((t - off) / ms) * ms + off;
}

export const isTick = (e: FeedEvent): e is Tick => (e as Tick).price !== undefined;
