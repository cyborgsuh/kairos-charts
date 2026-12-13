/**
 * Chart state + the actions that change it. No drawing, no DOM, no timers:
 * the host injects a clock and a text measurer, and gets told which layers went stale.
 */
import { computeLens, type LensStats } from './lens.ts';
import { clamp, decimalsFor, fmtPrice } from './scale.ts';
import { buildSeries, type Cmd, type Theme } from './scene.ts';
import { Series, type FeedStats } from './series.ts';
import { FLAG, parseTimeframe, type Bar, type FeedEvent, type FeedStatus, type ScaleMode, type SeriesType, type Timeframe, type Tool } from './types.ts';
import { ViewSeries } from './view.ts';

export interface ChartOptions {
  symbol?: string;
  /** Resolution of the bars you feed in (and of bars built from ticks). Default '1m'. */
  baseInterval?: string;
  /** Selectable timeframes; each must be a multiple of baseInterval. */
  timeframes?: string[];
  timeframe?: string;
  /** Elastic timeframe: zooming out/in steps through timeframes instead of squashing candles. */
  elastic?: boolean;
  type?: SeriesType;
  scale?: ScaleMode;
  theme?: 'dark' | 'light';
  volume?: boolean;
  /** EMA overlay periods, e.g. [20, 50]. */
  ema?: number[];
  /** Sparkline mode: no axes, legend or gestures chrome. */
  compact?: boolean;
  /** Gaps up to this many slots are drawn to scale; longer ones collapse into a labelled seam. */
  maxGapSlots?: number;
  /** A live feed with no event for this long is shown as stale. */
  staleAfterMs?: number;
  utc?: boolean;
  precision?: number;
  /** Let one-finger vertical drags scroll the page instead of the chart. */
  pageScroll?: boolean;
  /** Keep at most this many base bars; the oldest are evicted. Default 0 = unlimited. */
  maxBars?: number;
  /** Eased scale changes, timeframe cross-fades, tick pulse. The web host defaults this to the user's reduced-motion setting. */
  motion?: boolean;
  /** Override individual theme colours. */
  colors?: Partial<Theme>;
  /** Show the in-chart OHLC legend. Default true. Turn off when the host page shows its own readout. */
  legend?: boolean;
  /** CSS font-family for chart labels (web host only). */
  font?: string;
}

export interface Env {
  now(): number;
  measure(text: string, size: number, bold: boolean): number;
}

export const BASE = 1;
export const OVERLAY = 2;

export const MIN_SPACING = 0.5;
export const MAX_SPACING = 80;
const ELASTIC_UP = 3.2; // candles thinner than this -> next timeframe up
const ELASTIC_DOWN = 5.6; // only step down if candles would still be this wide (hysteresis)

export interface Lens {
  from: number; // inclusive, ms
  end: number; // exclusive, ms. Stored as time, so the range is identical at every timeframe.
  live: boolean; // end follows the newest bar
}

export interface Hit {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

type Listener = (payload: unknown) => void;

export class ChartModel {
  readonly series: Series;
  readonly view = new ViewSeries();
  readonly tfs: Timeframe[];
  readonly baseMs: number;
  readonly env: Env;
  tfIndex = 0;
  elastic: boolean;
  type: SeriesType;
  scale: ScaleMode;
  theme: 'dark' | 'light';
  symbol: string;
  showVolume: boolean;
  ema: number[];
  compact: boolean;
  legend: boolean;
  utc: boolean;
  maxGapSlots: number;
  staleAfterMs: number;
  precisionOpt: number | undefined;
  decimals = 2;

  spacing = 8;
  right = 0;
  pinned = true;
  /** The price range being drawn. With motion on it eases towards `target`. */
  price = { auto: true, min: 0, max: 1 };
  private target = { min: 0, max: 1 };
  private priceReady = false;
  motion: boolean;
  colors: Partial<Theme> | undefined;
  compare: { label: string; series: Series; view: ViewSeries } | null = null;
  /** Previous timeframe's candles, cross-fading out after a switch. Times and prices, not pixels, so it tracks further zooming. */
  ghost: { cmds: Cmd[]; tL: number; tR: number; pw: number; ph: number; min: number; max: number; age: number } | null = null;
  pulse: { age: number; up: boolean } | null = null;
  lensAge = 1e9;
  /** Bars still to travel when gliding back to the live edge. */
  private liveOffset = 0;
  private cmpCache: { key: string; out: { vals: Float64Array; pct: number } | null } | null = null;
  w = 0;
  h = 0;
  dpr = 1;
  axisW = 0;
  cross: { x: number; y: number } | null = null;
  lens: Lens | null = null;
  tool: Tool = 'pan';
  status: FeedStatus = 'live';
  lastEventAt = 0;
  hits: Hit[] = [];
  animating = false;
  invalidate: (layers: number) => void = () => {};

  private velocity = 0;
  private version = 0;
  private lensCache: { key: string; stats: LensStats | null } | null = null;
  private lensAnchor = 0;
  private askedBefore = NaN;
  private listeners = new Map<string, Set<Listener>>();

  constructor(o: ChartOptions, env: Env) {
    this.env = env;
    this.baseMs = parseTimeframe(o.baseInterval ?? '1m').ms;
    this.tfs = (o.timeframes ?? ['1m', '5m', '15m', '1h', '4h', '1D', '1W'])
      .map(parseTimeframe)
      .filter((t) => t.ms >= this.baseMs && t.ms % this.baseMs === 0)
      .sort((a, b) => a.ms - b.ms);
    if (!this.tfs.length) this.tfs = [{ label: o.baseInterval ?? '1m', ms: this.baseMs }];
    this.tfIndex = Math.max(0, this.tfs.findIndex((t) => t.label === o.timeframe));
    this.view.tf = this.tf.ms;
    this.series = new Series(this.baseMs, o.maxBars ?? 0);
    this.motion = o.motion ?? false;
    this.colors = o.colors;
    this.elastic = o.elastic ?? true;
    this.type = o.type ?? 'candles';
    this.scale = o.scale ?? 'linear';
    this.theme = o.theme ?? 'dark';
    this.symbol = o.symbol ?? '';
    this.showVolume = o.volume ?? true;
    this.ema = o.ema ?? [];
    this.compact = o.compact ?? false;
    this.legend = o.legend ?? true;
    this.utc = o.utc ?? false;
    this.maxGapSlots = o.maxGapSlots ?? 120;
    this.staleAfterMs = o.staleAfterMs ?? 5000;
    this.precisionOpt = o.precision;
  }

  // ---- derived geometry -------------------------------------------------
  get tf(): Timeframe {
    return this.tfs[this.tfIndex];
  }
  get timeH(): number {
    return this.compact ? 0 : 26;
  }
  get plotW(): number {
    return Math.max(1, this.w - this.axisW);
  }
  get plotH(): number {
    return Math.max(1, this.h - this.timeH);
  }
  get rightPad(): number {
    return this.compact ? 6 : 56;
  }
  xOf(index: number): number {
    return this.plotW - (this.right - index) * this.spacing;
  }
  indexAtX(x: number): number {
    return this.right - (this.plotW - x) / this.spacing;
  }
  /** Nearest real row under x, or -1. */
  rowAtX(x: number): number {
    return this.view.n ? clamp(Math.round(this.indexAtX(x)), 0, this.view.n - 1) : -1;
  }
  /** Inclusive visible row range (to < from when empty). */
  visible(): { from: number; to: number } {
    const left = this.right - this.plotW / this.spacing;
    return { from: Math.max(0, Math.ceil(left - 0.5)), to: Math.min(this.view.n - 1, Math.floor(this.right + 0.5)) };
  }
  yOf(p: number): number {
    const { min, max } = this.price;
    const f = this.scale === 'log' && min > 0 ? (p > 0 ? (Math.log(p) - Math.log(min)) / (Math.log(max) - Math.log(min)) : 0) : (p - min) / (max - min);
    return (1 - f) * this.plotH;
  }
  priceAtY(y: number): number {
    const { min, max } = this.price;
    const f = 1 - y / this.plotH;
    return this.scale === 'log' && min > 0 ? Math.exp(Math.log(min) + f * (Math.log(max) - Math.log(min))) : min + f * (max - min);
  }

  // ---- events -----------------------------------------------------------
  on(type: string, fn: Listener): () => void {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(fn);
    return () => set.delete(fn);
  }
  private emit(type: string, payload: unknown): void {
    const set = this.listeners.get(type);
    if (set) for (const fn of set) fn(payload);
  }
  dispose(): void {
    this.listeners.clear();
    this.invalidate = () => {};
    this.animating = false;
  }

  // ---- data -------------------------------------------------------------
  setHistory(bars: readonly Bar[], asOf?: number): void {
    this.series.setHistory(bars, asOf);
    const s = this.series.store;
    this.decimals = this.precisionOpt ?? decimalsFor(s.n ? s.close[s.n - 1] : 1);
    this.axisW = 0;
    this.lens = null;
    this.pinned = true;
    this.price.auto = true;
    this.priceReady = false;
    this.ghost = null;
    this.pulse = null;
    this.liveOffset = 0;
    this.askedBefore = NaN;
    this.view.rebuild(s, this.tf.ms, this.baseMs, this.maxGapSlots, 0);
    this.dataChanged(true);
  }

  mergeHistory(bars: readonly Bar[], asOf?: number): void {
    this.applyChange(this.series.mergeHistory(bars, asOf));
  }

  update(events: FeedEvent | readonly FeedEvent[]): void {
    const s = this.series.store;
    const before = s.n ? s.close[s.n - 1] : NaN;
    let from = -1;
    const one = (e: FeedEvent): void => {
      const i = this.series.apply(e);
      if (i >= 0 && (from < 0 || i < from)) from = i;
    };
    if (Array.isArray(events)) for (const e of events as readonly FeedEvent[]) one(e);
    else one(events as FeedEvent);
    this.lastEventAt = this.env.now();
    if (from < 0) return this.invalidate(OVERLAY);
    this.applyChange(this.series.trim() ? 0 : from);
    const after = s.close[s.n - 1];
    if (this.motion && !this.compact && after !== before && before === before) {
      this.pulse = { age: 0, up: after >= before };
      this.kick();
    }
  }

  private applyChange(fromBase: number): void {
    if (fromBase < 0) return;
    // Views that are not following live stay anchored to the same moment in time,
    // even when rows are inserted before them (backfill, older-history paging).
    const anchor = this.pinned ? 0 : this.view.timeAt(this.right);
    this.view.rebuild(this.series.store, this.tf.ms, this.baseMs, this.maxGapSlots, fromBase);
    if (!this.pinned) this.right = this.view.indexAt(anchor);
    this.dataChanged(false);
  }

  private dataChanged(strict: boolean): void {
    this.version++;
    if (this.lens?.live && this.view.n) this.lens.end = this.view.time[this.view.n - 1] + this.tf.ms;
    this.clampView();
    this.fitPrice(strict);
    this.fitAxis();
    this.invalidate(BASE | OVERLAY);
  }

  // ---- compare series ----
  /** Overlay a second instrument as relative performance (rebased to the main series at the left edge). */
  setCompare(label: string, bars: readonly Bar[], asOf?: number): void {
    const series = new Series(this.baseMs, this.series.maxBars);
    series.setHistory(bars, asOf);
    const view = new ViewSeries();
    view.rebuild(series.store, this.tf.ms, this.baseMs, this.maxGapSlots, 0);
    this.compare = { label, series, view };
    this.dataChanged(true);
  }

  updateCompare(events: FeedEvent | readonly FeedEvent[]): void {
    const c = this.compare;
    if (!c) return;
    let from = -1;
    for (const e of Array.isArray(events) ? (events as readonly FeedEvent[]) : [events as FeedEvent]) {
      const i = c.series.apply(e);
      if (i >= 0 && (from < 0 || i < from)) from = i;
    }
    if (from < 0) return;
    c.view.rebuild(c.series.store, this.tf.ms, this.baseMs, this.maxGapSlots, c.series.trim() ? 0 : from);
    this.dataChanged(false);
  }

  clearCompare(): void {
    if (!this.compare) return;
    this.compare = null;
    this.dataChanged(true);
  }

  /** Compare closes for the visible rows, scaled so both series start the view at the same point. */
  compareRebased(): { vals: Float64Array; pct: number } | null {
    const c = this.compare;
    if (!c) return null;
    const { from, to } = this.visible();
    const key = `${from}|${to}|${this.version}`;
    if (this.cmpCache?.key === key) return this.cmpCache.out;
    const v = this.view;
    const cv = c.view;
    const vals = new Float64Array(Math.max(0, to - from + 1));
    let j = to >= from ? cv.rowAt(v.time[from]) : -1;
    let k = NaN; // main / compare ratio at the first row where both have data
    let base = NaN;
    let last = NaN;
    for (let i = from; i <= to; i++) {
      while (j + 1 < cv.n && cv.time[j + 1] <= v.time[i]) j++;
      const ok = j >= 0 && cv.time[j] === v.time[i] && !(cv.flags[j] & FLAG.EMPTY) && !(v.flags[i] & FLAG.EMPTY);
      if (ok && k !== k) {
        base = cv.close[j];
        k = v.close[i] / base;
      }
      vals[i - from] = ok ? cv.close[j] * k : NaN;
      if (ok) last = cv.close[j];
    }
    const out = k === k ? { vals, pct: (last / base - 1) * 100 } : null;
    this.cmpCache = { key, out };
    return out;
  }

  stats(): FeedStats & { bars: number; rows: number } {
    return { ...this.series.stats, bars: this.series.store.n, rows: this.view.n };
  }

  // ---- viewport ---------------------------------------------------------
  private pinnedRight(): number {
    return this.view.n - 0.5 + this.rightPad / this.spacing;
  }

  private clampView(): void {
    const pr = this.pinnedRight();
    if (this.pinned || this.right >= pr - 1e-6) {
      this.right = pr - this.liveOffset;
      this.pinned = true;
    } else this.right = Math.max(this.right, Math.min(pr, (this.plotW / this.spacing) * 0.3)); // bars always cover >= 30% of the plot
  }

  private viewChanged(): void {
    this.clampView();
    this.fitPrice(true);
    this.fitAxis();
    this.invalidate(BASE | OVERLAY);
    const s = this.series.store;
    if (s.n && this.right - this.plotW / this.spacing < 20 && this.askedBefore !== s.time[0]) {
      this.askedBefore = s.time[0];
      this.emit('needHistory', { before: s.time[0] });
    }
  }

  setSize(w: number, h: number, dpr: number): void {
    if (w === this.w && h === this.h && dpr === this.dpr) return;
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    this.viewChanged();
  }

  pan(dx: number): void {
    if (!this.view.n || dx === 0) return;
    this.right -= dx / this.spacing;
    this.pinned = false;
    this.viewChanged();
  }

  /** Zoom by `factor` keeping the bar under x fixed (or the live edge, when following live). */
  zoomAt(x: number, factor: number): void {
    if (!this.view.n) return;
    const s = clamp(this.spacing * factor, MIN_SPACING, MAX_SPACING);
    if (this.elastic) {
      const up = this.tfs[this.tfIndex + 1];
      const down = this.tfs[this.tfIndex - 1];
      if (factor < 1 && up && s < ELASTIC_UP) return this.switchTf(this.tfIndex + 1, x, (s * up.ms) / this.tf.ms, true);
      if (factor > 1 && down && (s * down.ms) / this.tf.ms > ELASTIC_DOWN) return this.switchTf(this.tfIndex - 1, x, (s * down.ms) / this.tf.ms, true);
    }
    const idx = this.indexAtX(x);
    this.spacing = s;
    if (!this.pinned) this.right = idx + (this.plotW - x) / s;
    this.viewChanged();
  }

  private switchTf(i: number, anchorX: number, spacing: number, auto: boolean): void {
    const t = this.view.timeAt(this.indexAtX(anchorX));
    if (this.motion && this.type === 'candles' && this.scale !== 'log' && this.view.n && !this.compact) {
      this.ghost = { cmds: buildSeries(this), tL: this.view.timeAt(this.right - this.plotW / this.spacing), tR: this.view.timeAt(this.right), pw: this.plotW, ph: this.plotH, min: this.price.min, max: this.price.max, age: 0 };
      this.kick();
    }
    this.tfIndex = i;
    this.view.rebuild(this.series.store, this.tf.ms, this.baseMs, this.maxGapSlots, 0);
    const c = this.compare;
    if (c) c.view.rebuild(c.series.store, this.tf.ms, this.baseMs, this.maxGapSlots, 0);
    this.spacing = clamp(spacing, MIN_SPACING, MAX_SPACING);
    if (!this.pinned) this.right = this.view.indexAt(t) + (this.plotW - anchorX) / this.spacing;
    this.version++;
    this.viewChanged();
    this.emit('timeframe', { timeframe: this.tf.label, auto, elastic: this.elastic });
  }

  /** Manual switch: same bar width, same right-edge moment. Turns elastic off (the user chose). */
  setTimeframe(label: string): void {
    const i = this.tfs.findIndex((t) => t.label === label);
    if (i < 0) throw new Error(`kairos: timeframe "${label}" is not in options.timeframes`);
    this.elastic = false;
    if (i === this.tfIndex) return this.emit('timeframe', { timeframe: label, auto: false, elastic: false });
    this.switchTf(i, this.plotW, this.spacing, false);
  }

  setElastic(on: boolean): void {
    this.elastic = on;
    this.emit('timeframe', { timeframe: this.tf.label, auto: false, elastic: on });
  }

  goLive(): void {
    // With motion on, glide there instead of teleporting (capped so a long way back still arrives fast).
    if (this.motion && !this.pinned) {
      this.liveOffset = Math.min(this.pinnedRight() - this.right, (this.plotW / this.spacing) * 1.5);
      this.kick();
    }
    this.pinned = true;
    this.velocity = 0;
    this.viewChanged();
  }

  /** Show all data. */
  fit(): void {
    if (!this.view.n) return;
    this.spacing = clamp((this.plotW - this.rightPad) / this.view.n, MIN_SPACING, MAX_SPACING);
    this.pinned = true;
    this.viewChanged();
  }

  private kick(): void {
    this.animating = true;
    this.invalidate(OVERLAY);
  }

  fling(pxPerMs: number): void {
    this.velocity = Math.abs(pxPerMs) > 0.05 ? pxPerMs : 0;
    if (this.velocity) this.kick();
  }

  /**
   * Advance every running animation by dt ms. The host calls this once per frame while
   * `animating` is true; nothing here reads a clock, so it is deterministic and portable.
   */
  step(dt: number): void {
    let more = false;
    let layers = 0;
    if (this.velocity) {
      this.pan(this.velocity * dt);
      this.velocity *= Math.exp(-dt / 320);
      if (Math.abs(this.velocity) < 0.03 || this.pinned) this.velocity = 0;
      else more = true;
    }
    if (this.liveOffset) {
      this.liveOffset *= Math.exp(-dt / 85);
      if (this.liveOffset < 0.02 || !this.pinned) this.liveOffset = 0;
      else more = true;
      this.clampView();
      this.fitPrice(true);
      layers |= BASE | OVERLAY;
    }
    const p = this.price;
    const t = this.target;
    if (p.auto && (p.min !== t.min || p.max !== t.max)) {
      const k = 1 - Math.exp(-dt / 60);
      p.min += (t.min - p.min) * k;
      p.max += (t.max - p.max) * k;
      if (Math.abs(t.min - p.min) + Math.abs(t.max - p.max) < (t.max - t.min) * 0.002) {
        p.min = t.min;
        p.max = t.max;
      } else more = true;
      layers |= BASE | OVERLAY;
    }
    if (this.ghost) {
      this.ghost.age += dt;
      if (this.ghost.age >= 260) this.ghost = null;
      else more = true;
      layers |= BASE;
    }
    if (this.pulse) {
      this.pulse.age += dt;
      if (this.pulse.age >= 700) this.pulse = null;
      else more = true;
      layers |= OVERLAY;
    }
    if (this.lensAge < 220) {
      this.lensAge += dt;
      more = true;
      layers |= OVERLAY;
    }
    this.animating = more;
    if (layers) this.invalidate(layers);
  }

  // ---- price scale ------------------------------------------------------
  /**
   * Auto-fit price to the visible rows. `strict` (user moved the viewport) fits exactly, so the
   * same view always gives the same scale. Live updates use hysteresis so the axis does not
   * twitch on every tick.
   */
  fitPrice(strict: boolean): void {
    if (!this.price.auto) return;
    const v = this.view;
    const { from, to } = this.visible();
    let lo = Infinity;
    let hi = -Infinity;
    const candles = this.type === 'candles';
    for (let i = from; i <= to; i++) {
      if (v.flags[i] & FLAG.EMPTY) continue;
      const h = candles ? v.high[i] : v.close[i];
      const l = candles ? v.low[i] : v.close[i];
      if (h > hi) hi = h;
      if (l < lo) lo = l;
    }
    const cmpV = this.compareRebased();
    if (cmpV) for (const c of cmpV.vals) if (c === c) (c > hi && (hi = c)), c < lo && (lo = c);
    if (!(hi >= lo)) return;
    const log = this.scale === 'log' && lo > 0;
    const f = log ? Math.log : (x: number) => x;
    const inv = log ? Math.exp : (x: number) => x;
    const a = f(lo);
    const b = f(hi);
    const span = b - a || Math.abs(a) * 0.002 || 1;
    const top = this.compact ? 0.12 : 0.1;
    const bottom = this.compact ? 0.12 : this.showVolume ? 0.24 : 0.1;
    const inner = 1 - top - bottom;
    const tMin = a - (span * bottom) / inner;
    const tMax = b + (span * top) / inner;
    if (!strict) {
      const cMin = f(this.target.min);
      const cMax = f(this.target.max);
      const cSpan = cMax - cMin;
      if (a >= cMin + cSpan * bottom * 0.5 && b <= cMax - cSpan * top * 0.5 && cSpan <= (tMax - tMin) * 1.35) return;
    }
    this.target.min = inv(tMin);
    this.target.max = inv(tMax);
    if (this.motion && this.priceReady) this.kick();
    else {
      this.price.min = this.target.min;
      this.price.max = this.target.max;
      this.priceReady = true;
    }
  }

  /** Axis width only ever grows for a given history, so new digits never shove the plot sideways. */
  private fitAxis(): void {
    if (this.compact) return;
    const sample = this.scale === 'percent' ? '+100.00%' : fmtPrice(Math.max(Math.abs(this.price.max), Math.abs(this.price.min)), this.decimals);
    const need = Math.max(58, Math.ceil((this.env.measure(sample, 11, false) + 20) / 8) * 8);
    if (need > this.axisW) {
      this.axisW = need;
      this.clampView();
    }
  }

  scalePrice(factor: number, anchorY = this.plotH / 2): void {
    const p = this.priceAtY(anchorY);
    const log = this.scale === 'log' && this.price.min > 0;
    if (log) {
      const lp = Math.log(p);
      this.price.min = Math.exp(lp - (lp - Math.log(this.price.min)) * factor);
      this.price.max = Math.exp(lp + (Math.log(this.price.max) - lp) * factor);
    } else {
      this.price.min = p - (p - this.price.min) * factor;
      this.price.max = p + (this.price.max - p) * factor;
    }
    this.price.auto = false;
    this.target.min = this.price.min;
    this.target.max = this.price.max;
    this.invalidate(BASE | OVERLAY);
  }

  panPrice(dy: number): void {
    if (this.price.auto || dy === 0) return;
    const a = this.priceAtY(0);
    const b = this.priceAtY(dy);
    const log = this.scale === 'log' && this.price.min > 0;
    if (log) {
      const k = a / b;
      this.price.min *= k;
      this.price.max *= k;
    } else {
      this.price.min += a - b;
      this.price.max += a - b;
    }
    this.target.min = this.price.min;
    this.target.max = this.price.max;
    this.invalidate(BASE | OVERLAY);
  }

  resetPrice(): void {
    this.price.auto = true;
    this.fitPrice(true);
    this.invalidate(BASE | OVERLAY);
  }

  // ---- presentation -----------------------------------------------------
  set(o: Pick<ChartOptions, 'type' | 'scale' | 'theme' | 'volume' | 'ema' | 'symbol' | 'motion' | 'colors'>): void {
    if (o.type) this.type = o.type;
    if (o.scale) this.scale = o.scale;
    if (o.theme) this.theme = o.theme;
    if (o.volume !== undefined) this.showVolume = o.volume;
    if (o.ema) this.ema = o.ema;
    if (o.symbol !== undefined) this.symbol = o.symbol;
    if (o.motion !== undefined) this.motion = o.motion;
    if ('colors' in o) this.colors = o.colors;
    this.priceReady = false; // a presentation change snaps, it does not glide
    this.fitPrice(true);
    this.fitAxis();
    this.invalidate(BASE | OVERLAY);
  }

  setStatus(s: FeedStatus): void {
    this.status = s;
    this.invalidate(OVERLAY);
  }

  /** 'live' | 'stale' | 'reconnecting' | 'offline' as the user should see it right now. */
  health(): { state: 'live' | 'stale' | 'reconnecting' | 'offline'; silentMs: number } {
    const silentMs = this.lastEventAt ? this.env.now() - this.lastEventAt : 0;
    if (this.status !== 'live') return { state: this.status, silentMs };
    return { state: this.lastEventAt && silentMs > this.staleAfterMs ? 'stale' : 'live', silentMs };
  }

  // ---- crosshair --------------------------------------------------------
  setCross(x: number, y: number): void {
    const inside = x >= 0 && x < this.plotW && y >= 0 && y < this.plotH;
    const prevRow = this.cross ? this.rowAtX(this.cross.x) : -1;
    this.cross = inside ? { x, y } : null;
    this.invalidate(OVERLAY);
    const row = this.cross ? this.rowAtX(x) : -1;
    if (row !== prevRow) this.emit('crosshair', row < 0 ? null : this.rowBar(row));
  }

  clearCross(): void {
    if (!this.cross) return;
    this.cross = null;
    this.invalidate(OVERLAY);
    this.emit('crosshair', null);
  }

  rowBar(i: number): (Bar & { flags: number }) | null {
    const v = this.view;
    if (i < 0 || i >= v.n) return null;
    return { time: v.time[i], open: v.open[i], high: v.high[i], low: v.low[i], close: v.close[i], volume: v.volume[i], flags: v.flags[i] };
  }

  // ---- lens -------------------------------------------------------------
  setTool(t: Tool): void {
    this.tool = t;
  }

  lensStart(x: number): void {
    const i = this.rowAtX(x);
    if (i < 0) return;
    this.lensAnchor = this.view.time[i];
    this.lens = { from: this.lensAnchor, end: this.lensAnchor + this.tf.ms, live: false };
    this.invalidate(OVERLAY);
  }

  lensMove(x: number): void {
    const i = this.rowAtX(x);
    if (i < 0 || !this.lens) return;
    const t = this.view.time[i];
    this.lens = { from: Math.min(t, this.lensAnchor), end: Math.max(t, this.lensAnchor) + this.tf.ms, live: false };
    this.invalidate(OVERLAY);
  }

  lensEnd(): void {
    if (!this.lens) return;
    if (this.lens.end - this.lens.from <= this.tf.ms) return this.clearLens();
    // A lens that ends on the newest bar keeps tracking it: "what happened since X" stays live.
    this.lens.live = this.lens.end >= this.view.time[this.view.n - 1] + this.tf.ms;
    this.lensIn();
    this.invalidate(BASE | OVERLAY);
    this.emit('lens', this.lensStats());
  }

  setLens(from: number, to: number | 'live'): void {
    const v = this.view;
    if (!v.n) return;
    const live = to === 'live';
    this.lensIn();
    this.lens = { from: v.time[Math.max(0, v.rowAt(from))], end: (live ? v.time[v.n - 1] : v.time[Math.max(0, v.rowAt(to))]) + this.tf.ms, live };
    this.invalidate(BASE | OVERLAY);
    this.emit('lens', this.lensStats());
  }

  private lensIn(): void {
    if (!this.motion) return;
    this.lensAge = 0;
    this.kick();
  }

  clearLens(): void {
    if (!this.lens) return;
    this.lens = null;
    this.invalidate(BASE | OVERLAY);
    this.emit('lens', null);
  }

  lensStats(): LensStats | null {
    const l = this.lens;
    if (!l) return null;
    const key = `${l.from}|${l.end}|${this.version}`;
    if (this.lensCache?.key !== key) this.lensCache = { key, stats: computeLens(this.series.store, l.from, l.end) };
    return this.lensCache.stats;
  }

  hit(id: string): void {
    if (id === 'live') this.goLive();
    else if (id === 'lensClose') this.clearLens();
  }

  hitAt(x: number, y: number): string | null {
    for (const h of this.hits) if (x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h) return h.id;
    return null;
  }
}
