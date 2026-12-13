/**
 * The rows the chart actually draws: base bars aggregated to the active timeframe.
 * One row = one slot on the time scale, so index <-> pixel math stays linear.
 *
 * Missing intervals are made explicit instead of silently closing up:
 *  - short gap (<= maxGapSlots) -> EMPTY rows, drawn to scale as a "no data" band
 *  - long gap (weekend, outage) -> collapsed; the next row carries BREAK + the skipped ms
 */
import type { BarStore } from './store.ts';
import { FLAG, bucketStart } from './types.ts';

export class ViewSeries {
  n = 0;
  tf = 60_000;
  time = new Float64Array(0);
  open = new Float64Array(0);
  high = new Float64Array(0);
  low = new Float64Array(0);
  close = new Float64Array(0);
  volume = new Float64Array(0);
  /** Milliseconds skipped by a collapsed break before this row (0 = contiguous). */
  gap = new Float64Array(0);
  /** Index of the first base bar in this row (EMPTY rows point at the next real one). */
  baseStart = new Int32Array(0);
  count = new Int32Array(0);
  flags = new Uint8Array(0);
  private cap = 0;

  private ensure(cap: number): void {
    if (cap <= this.cap) return;
    cap = Math.max(cap, this.cap * 2, 256);
    const grow = <T extends Float64Array | Int32Array | Uint8Array>(a: T): T => {
      const b = new (a.constructor as new (n: number) => T)(cap);
      b.set(a.subarray(0, this.n));
      return b;
    };
    this.time = grow(this.time);
    this.open = grow(this.open);
    this.high = grow(this.high);
    this.low = grow(this.low);
    this.close = grow(this.close);
    this.volume = grow(this.volume);
    this.gap = grow(this.gap);
    this.baseStart = grow(this.baseStart);
    this.count = grow(this.count);
    this.flags = grow(this.flags);
    this.cap = cap;
  }

  /**
   * Re-aggregate from the row containing base index `fromBase` to the end.
   * A live tick only touches the last row, so the common case is O(bars per bucket).
   * Returns the first row index that changed.
   */
  rebuild(base: BarStore, tf: number, baseInterval: number, maxGapSlots: number, fromBase = 0): number {
    if (tf !== this.tf) {
      this.tf = tf;
      fromBase = 0;
    }
    // Resume at the last real row that starts strictly before the change.
    let k = 0;
    if (fromBase > 0 && this.n > 0) {
      let lo = 0;
      let hi = this.n;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (this.baseStart[mid] < fromBase) lo = mid + 1;
        else hi = mid;
      }
      k = lo - 1;
      while (k > 0 && this.flags[k] & FLAG.EMPTY) k--;
      if (k < 0) k = 0;
    }
    let i = k > 0 ? this.baseStart[k] : 0;
    this.n = k;
    const expected = Math.max(1, Math.round(tf / baseInterval));
    let prev = k > 0 ? this.time[k - 1] : NaN;

    while (i < base.n) {
      const b = bucketStart(base.time[i], tf);
      const start = i;
      const o = base.open[i];
      let h = -Infinity;
      let l = Infinity;
      let v = 0;
      let fl = 0;
      while (i < base.n && bucketStart(base.time[i], tf) === b) {
        if (base.high[i] > h) h = base.high[i];
        if (base.low[i] < l) l = base.low[i];
        v += base.volume[i];
        fl |= base.flags[i];
        i++;
      }
      let gapMs = 0;
      if (prev === prev) {
        const missing = Math.round((b - prev) / tf) - 1;
        if (missing > 0 && missing <= maxGapSlots) {
          this.ensure(this.n + missing + 1);
          for (let j = 1; j <= missing; j++) this.put(prev + j * tf, NaN, NaN, NaN, NaN, 0, 0, start, 0, FLAG.EMPTY);
        } else if (missing > 0) {
          gapMs = b - prev - tf;
          fl |= FLAG.BREAK;
        }
      }
      if (i - start < expected) fl |= FLAG.PARTIAL;
      this.ensure(this.n + 1);
      this.put(b, o, h, l, base.close[i - 1], v, gapMs, start, i - start, fl);
      prev = b;
    }
    return k;
  }

  private put(t: number, o: number, h: number, l: number, c: number, v: number, gap: number, bs: number, cnt: number, fl: number): void {
    const n = this.n++;
    this.time[n] = t;
    this.open[n] = o;
    this.high[n] = h;
    this.low[n] = l;
    this.close[n] = c;
    this.volume[n] = v;
    this.gap[n] = gap;
    this.baseStart[n] = bs;
    this.count[n] = cnt;
    this.flags[n] = fl;
  }

  /** Last row with time <= t (-1 if none). */
  rowAt(t: number): number {
    let lo = 0;
    let hi = this.n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.time[mid] <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }

  /** Row i spans logical [i-0.5, i+0.5) and time [time[i], time[i]+tf). */
  timeAt(index: number): number {
    if (this.n === 0) return 0;
    const k = Math.min(this.n - 1, Math.max(0, Math.round(index)));
    return this.time[k] + (index - k + 0.5) * this.tf;
  }

  indexAt(t: number): number {
    if (this.n === 0) return 0;
    const k = this.rowAt(t);
    if (k < 0) return -0.5 + (t - this.time[0]) / this.tf;
    const f = (t - this.time[k]) / this.tf;
    // Times inside a collapsed break map onto the seam.
    return k - 0.5 + (k < this.n - 1 ? Math.min(f, 1) : f);
  }
}
