/**
 * Update rules for one symbol at base resolution. This file is the whole answer to
 * "what happens when the feed misbehaves":
 *
 *  - Duplicate tick (same id, or same time+price+size when no id) ......... dropped
 *  - Tick at or before the snapshot watermark (already inside history) .... dropped
 *  - Out-of-order tick inside the forming bar ..... merged; close only moves forward in time
 *  - Late tick for a closed bar ................... merged into that bar, bar flagged CORRECTED
 *  - Late tick for a bar we never had ............. bar inserted in order, flagged LATE
 *  - Bar event (full OHLCV state) ................. replaces; older revisions dropped by `seq`,
 *                                                   or by volume monotonicity when no seq
 *  - Snapshot after a reconnect (mergeHistory) .... authoritative up to `asOf`; bars holding
 *                                                   ticks newer than `asOf` are merged, not lost
 *
 * Every method returns the lowest base index whose content changed (-1 = nothing changed),
 * so the aggregated view can be rebuilt from exactly there.
 */
import { BarStore } from './store.ts';
import { FLAG, bucketStart, isTick, type Bar, type FeedEvent, type Tick } from './types.ts';

const RECENT_IDS = 8192;

export interface FeedStats {
  applied: number;
  duplicates: number;
  stale: number;
  outOfOrder: number;
  corrected: number;
  backfilled: number;
  invalid: number;
}

const zeroStats = (): FeedStats => ({
  applied: 0,
  duplicates: 0,
  stale: 0,
  outOfOrder: 0,
  corrected: 0,
  backfilled: 0,
  invalid: 0,
});

const validBar = (b: Bar): boolean =>
  Number.isFinite(b.time) &&
  Number.isFinite(b.open) &&
  Number.isFinite(b.high) &&
  Number.isFinite(b.low) &&
  Number.isFinite(b.close);

export class Series {
  readonly store = new BarStore();
  stats: FeedStats = zeroStats();
  /** Ticks with time <= watermark are already contained in snapshot bars. */
  watermark = -Infinity;
  private newest = -Infinity;
  private ids = new Set<string | number>();
  private ring: (string | number | undefined)[] = new Array(RECENT_IDS);
  private ringAt = 0;
  readonly interval: number;
  /** 0 = keep everything. Otherwise the oldest bars are evicted once the store overshoots by 25%. */
  readonly maxBars: number;

  constructor(interval: number, maxBars = 0) {
    this.interval = interval;
    this.maxBars = maxBars;
  }

  /** Evict the oldest bars if over budget. Returns true when rows were removed (indices shifted). */
  trim(): boolean {
    const s = this.store;
    if (!this.maxBars || s.n <= this.maxBars * 1.25) return false;
    s.dropHead(s.n - this.maxBars);
    return true;
  }

  private clean(bars: readonly Bar[]): Bar[] {
    const out: Bar[] = [];
    for (const b of bars) {
      if (validBar(b)) out.push(b);
      else this.stats.invalid++;
    }
    // Stable sort: for equal times the later array entry wins on write.
    return out.sort((a, b) => a.time - b.time);
  }

  private write(i: number, b: Bar, flags: number): void {
    const s = this.store;
    s.time[i] = bucketStart(b.time, this.interval);
    s.open[i] = b.open;
    s.high[i] = Math.max(b.high, b.open, b.close);
    s.low[i] = Math.min(b.low, b.open, b.close);
    s.close[i] = b.close;
    s.volume[i] = b.volume ?? 0;
    s.first[i] = 0;
    s.last[i] = 0;
    s.seq[i] = b.seq ?? 0;
    s.flags[i] = flags;
  }

  /** Replace everything with a snapshot. `asOf` = time of the newest trade inside it. */
  setHistory(bars: readonly Bar[], asOf?: number): number {
    const s = this.store;
    s.clear();
    this.stats = zeroStats();
    this.ids.clear();
    this.ring.fill(undefined);
    this.newest = -Infinity;
    for (const b of this.clean(bars)) {
      const t = bucketStart(b.time, this.interval);
      if (s.n > 0 && s.time[s.n - 1] === t) this.write(s.n - 1, b, 0);
      else {
        s.insert(s.n);
        this.write(s.n - 1, b, 0);
      }
    }
    // Without asOf, assume the last bar is still forming and let ticks into it.
    this.watermark = asOf ?? (s.n ? s.time[s.n - 1] - 1 : -Infinity);
    return 0;
  }

  /** Merge a snapshot into existing data: reconnect backfill, gap repair, or older-history paging. */
  mergeHistory(bars: readonly Bar[], asOf?: number): number {
    const s = this.store;
    if (s.n === 0) return this.setHistory(bars, asOf);
    const firstT = s.time[0];
    let from = -1;
    let maxT = -Infinity;
    for (const b of this.clean(bars)) {
      const t = bucketStart(b.time, this.interval);
      if (t > maxT) maxT = t;
      const i = s.lowerBound(t);
      if (i < s.n && s.time[i] === t) {
        // Our bar may hold live ticks newer than the snapshot: keep what the snapshot cannot know.
        const fresher = asOf !== undefined && s.last[i] > asOf;
        const vol = b.volume ?? 0;
        const next: Bar = fresher
          ? {
              time: t,
              open: b.open,
              high: Math.max(b.high, s.high[i]),
              low: Math.min(b.low, s.low[i]),
              close: s.close[i],
              volume: Math.max(vol, s.volume[i]),
            }
          : b;
        if (
          next.open === s.open[i] &&
          next.high === s.high[i] &&
          next.low === s.low[i] &&
          next.close === s.close[i] &&
          (next.volume ?? 0) === s.volume[i]
        )
          continue;
        const first = s.first[i];
        const last = s.last[i];
        this.write(i, next, s.flags[i] | FLAG.BACKFILL);
        if (fresher) {
          s.first[i] = first;
          s.last[i] = last;
        }
        this.stats.backfilled++;
      } else {
        s.insert(i);
        const prepend = t < firstT;
        this.write(i, b, prepend ? 0 : FLAG.BACKFILL);
        if (!prepend) this.stats.backfilled++;
      }
      if (from < 0 || i < from) from = i;
    }
    if (maxT > -Infinity) this.watermark = Math.max(this.watermark, asOf ?? maxT - 1);
    return from;
  }

  apply(e: FeedEvent): number {
    return isTick(e) ? this.applyTick(e) : this.applyBar(e);
  }

  private seen(key: string | number): boolean {
    if (this.ids.has(key)) return true;
    const old = this.ring[this.ringAt];
    if (old !== undefined) this.ids.delete(old);
    this.ring[this.ringAt] = key;
    this.ringAt = (this.ringAt + 1) % RECENT_IDS;
    this.ids.add(key);
    return false;
  }

  private applyTick(tick: Tick): number {
    const t = tick.time;
    const p = tick.price;
    const q = tick.size ?? 0;
    if (!Number.isFinite(t) || !Number.isFinite(p) || !(q >= 0)) {
      this.stats.invalid++;
      return -1;
    }
    if (this.seen(tick.id ?? `${t}|${p}|${q}`)) {
      this.stats.duplicates++;
      return -1;
    }
    if (t <= this.watermark) {
      this.stats.stale++;
      return -1;
    }
    if (t < this.newest) this.stats.outOfOrder++;
    else this.newest = t;
    this.stats.applied++;

    const s = this.store;
    const b = bucketStart(t, this.interval);
    const lastI = s.n - 1;
    const i = lastI < 0 || b > s.time[lastI] ? s.n : b === s.time[lastI] ? lastI : s.lowerBound(b);
    if (i === s.n || s.time[i] !== b) {
      s.insert(i);
      this.write(i, { time: b, open: p, high: p, low: p, close: p, volume: q }, FLAG.LIVE | (i < s.n - 1 ? FLAG.LATE : 0));
      s.first[i] = s.last[i] = t;
      return i;
    }
    if (p > s.high[i]) s.high[i] = p;
    if (p < s.low[i]) s.low[i] = p;
    s.volume[i] += q;
    // Snapshot bars (first === 0) keep their open: the snapshot saw the real first trade.
    if (s.first[i] !== 0 && t < s.first[i]) {
      s.open[i] = p;
      s.first[i] = t;
    }
    if (t >= s.last[i]) {
      s.close[i] = p;
      s.last[i] = t;
    }
    s.flags[i] |= FLAG.LIVE;
    if (i < lastI) {
      s.flags[i] |= FLAG.CORRECTED;
      this.stats.corrected++;
    }
    return i;
  }

  private applyBar(bar: Bar): number {
    if (!validBar(bar)) {
      this.stats.invalid++;
      return -1;
    }
    const s = this.store;
    const t = bucketStart(bar.time, this.interval);
    const i = s.lowerBound(t);
    if (i < s.n && s.time[i] === t) {
      const vol = bar.volume ?? 0;
      const same =
        bar.open === s.open[i] && bar.high === s.high[i] && bar.low === s.low[i] && bar.close === s.close[i] && vol === s.volume[i];
      if (bar.seq !== undefined && s.seq[i] > 0) {
        if (bar.seq === s.seq[i]) return this.drop('duplicates');
        if (bar.seq < s.seq[i]) return this.drop('stale');
      } else {
        if (same) return this.drop('duplicates');
        // Volume only grows inside a bar, so a smaller volume is an older revision.
        if (vol < s.volume[i]) return this.drop('stale');
      }
      const first = s.first[i];
      const last = s.last[i];
      this.write(i, bar, s.flags[i] | FLAG.LIVE | (i < s.n - 1 ? FLAG.CORRECTED : 0));
      s.first[i] = first;
      s.last[i] = last;
      if (i < s.n - 1) this.stats.corrected++;
    } else {
      s.insert(i);
      const late = i < s.n - 1;
      this.write(i, bar, FLAG.LIVE | (late ? FLAG.LATE : 0));
      if (late) this.stats.outOfOrder++;
    }
    this.stats.applied++;
    return i;
  }

  private drop(k: 'duplicates' | 'stale'): number {
    this.stats[k]++;
    return -1;
  }
}
