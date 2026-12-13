/**
 * Columnar bar storage. One typed array per field: compact, cache-friendly, and the
 * same shape ports directly to Dart's Float64List.
 */
const F64 = ['time', 'open', 'high', 'low', 'close', 'volume', 'first', 'last', 'seq'] as const;
type F64Name = (typeof F64)[number];

export class BarStore {
  n = 0;
  time!: Float64Array;
  open!: Float64Array;
  high!: Float64Array;
  low!: Float64Array;
  close!: Float64Array;
  volume!: Float64Array;
  /** Time of the first / last tick merged into a live bar (0 for snapshot bars). */
  first!: Float64Array;
  last!: Float64Array;
  seq!: Float64Array;
  flags!: Uint8Array;
  private cap = 0;

  constructor(capacity = 1024) {
    this.alloc(capacity);
  }

  private alloc(cap: number): void {
    for (const k of F64) {
      const next = new Float64Array(cap);
      if (this[k]) next.set(this[k].subarray(0, this.n));
      this[k as F64Name] = next;
    }
    const f = new Uint8Array(cap);
    if (this.flags) f.set(this.flags.subarray(0, this.n));
    this.flags = f;
    this.cap = cap;
  }

  clear(): void {
    this.n = 0;
  }

  /** First index whose time >= t (n if none). */
  lowerBound(t: number): number {
    let lo = 0;
    let hi = this.n;
    const a = this.time;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (a[mid] < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Forget the k oldest rows. */
  dropHead(k: number): void {
    for (const key of F64) this[key].copyWithin(0, k, this.n);
    this.flags.copyWithin(0, k, this.n);
    this.n -= k;
  }

  /** Open a zeroed row at index i, shifting later rows right. */
  insert(i: number): void {
    if (this.n === this.cap) this.alloc(this.cap * 2);
    if (i < this.n) {
      for (const k of F64) this[k].copyWithin(i + 1, i, this.n);
      this.flags.copyWithin(i + 1, i, this.n);
    }
    for (const k of F64) this[k][i] = 0;
    this.flags[i] = 0;
    this.n++;
  }
}
