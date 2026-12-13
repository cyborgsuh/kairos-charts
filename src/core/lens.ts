/**
 * Range Lens: everything a trader asks about a stretch of chart, in one drag.
 * Always computed from base-resolution bars, so the numbers (and the volume profile)
 * do not change when the displayed timeframe does.
 */
import type { BarStore } from './store.ts';

export interface LensStats {
  from: number;
  to: number;
  bars: number;
  open: number;
  close: number;
  change: number;
  changePct: number;
  high: number;
  low: number;
  volume: number;
  /** Volume-weighted average price (typical price per bar). NaN when the feed has no volume. */
  vwap: number;
  /** Worst peak-to-trough fall inside the range, in percent (<= 0). */
  maxDrawdownPct: number;
  /** Volume per price bin, low to high. Falls back to time-at-price when there is no volume. */
  profile: Float64Array;
  /** Price at the middle of the busiest bin (point of control). */
  poc: number;
  volumeBased: boolean;
}

export function computeLens(base: BarStore, from: number, to: number, bins = 24): LensStats | null {
  const a = base.lowerBound(from);
  const b = base.lowerBound(to);
  if (b <= a) return null;
  let high = -Infinity;
  let low = Infinity;
  let volume = 0;
  let pv = 0;
  let peak = -Infinity;
  let dd = 0;
  for (let i = a; i < b; i++) {
    const h = base.high[i];
    const l = base.low[i];
    const v = base.volume[i];
    if (h > high) high = h;
    if (l < low) low = l;
    volume += v;
    pv += ((h + l + base.close[i]) / 3) * v;
    if (h > peak) peak = h;
    const fall = (l - peak) / peak;
    if (fall < dd) dd = fall;
  }
  const volumeBased = volume > 0;
  const profile = new Float64Array(bins);
  const span = high - low;
  if (span > 0) {
    for (let i = a; i < b; i++) {
      const w = volumeBased ? base.volume[i] : 1;
      if (w <= 0) continue;
      // Spread each bar's weight evenly over the price bins its low..high touches.
      const b0 = Math.min(bins - 1, Math.floor(((base.low[i] - low) / span) * bins));
      const b1 = Math.min(bins - 1, Math.floor(((base.high[i] - low) / span) * bins));
      const share = w / (b1 - b0 + 1);
      for (let k = b0; k <= b1; k++) profile[k] += share;
    }
  } else profile[0] = volumeBased ? volume : b - a;
  let top = 0;
  for (let k = 1; k < bins; k++) if (profile[k] > profile[top]) top = k;
  const open = base.open[a];
  const close = base.close[b - 1];
  return {
    from,
    to,
    bars: b - a,
    open,
    close,
    change: close - open,
    changePct: (close / open - 1) * 100,
    high,
    low,
    volume,
    vwap: volumeBased ? pv / volume : NaN,
    maxDrawdownPct: dd * 100,
    profile,
    poc: low + ((top + 0.5) / bins) * span,
    volumeBased,
  };
}
