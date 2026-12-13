/**
 * Browser host. Owns the only DOM in the library: one wrapper, two canvases
 * (base = candles/axes, overlay = crosshair/legend so hovering never repaints candles),
 * the input listeners and a render-on-demand frame. Everything is torn down in destroy().
 */
import { Gestures, type PointerKind } from '../core/gestures.ts';
import type { LensStats } from '../core/lens.ts';
import { BASE, ChartModel, OVERLAY, type ChartOptions } from '../core/model.ts';
import { fmtPrice } from '../core/scale.ts';
import { buildBase, buildOverlay } from '../core/scene.ts';
import type { FeedStats } from '../core/series.ts';
import type { Bar, FeedEvent, FeedStatus, ScaleMode, SeriesType, Tool } from '../core/types.ts';
import { font, paint } from './painter.ts';

export interface ChartState {
  timeframe: string;
  elastic: boolean;
  type: SeriesType;
  scale: ScaleMode;
  following: boolean;
  barSpacing: number;
  /** Open time of the first / last visible bar (ms). */
  from: number;
  to: number;
  health: 'live' | 'stale' | 'reconnecting' | 'offline';
}

export interface ChartEvents {
  crosshair: (Bar & { flags: number }) | null;
  timeframe: { timeframe: string; auto: boolean; elastic: boolean };
  /** The view is near the oldest bar: fetch older history and call mergeHistory(). */
  needHistory: { before: number };
  lens: LensStats | null;
}

export interface Chart {
  /** Replace all data. `asOf` = time of the newest trade inside the snapshot (enables exact replay de-dup). */
  setHistory(bars: readonly Bar[], opts?: { asOf?: number }): void;
  /** Merge a snapshot: reconnect backfill, gap repair or older-history paging. The view does not jump. */
  mergeHistory(bars: readonly Bar[], opts?: { asOf?: number }): void;
  /** Push live events: ticks ({time, price, size?, id?}) or bars ({time, open, high, low, close, volume?, seq?}). */
  update(events: FeedEvent | readonly FeedEvent[]): void;
  setTimeframe(label: string): void;
  setElastic(on: boolean): void;
  setOptions(o: Pick<ChartOptions, 'type' | 'scale' | 'theme' | 'volume' | 'ema' | 'symbol' | 'motion' | 'colors'>): void;
  /** Overlay a second instrument as relative performance, rebased at the left edge of the view. */
  setCompare(label: string, bars: readonly Bar[], opts?: { asOf?: number }): void;
  updateCompare(events: FeedEvent | readonly FeedEvent[]): void;
  clearCompare(): void;
  /** Tell the chart what the transport is doing; staleness while 'live' is detected automatically. */
  setFeedStatus(s: FeedStatus): void;
  setTool(t: Tool): void;
  setLens(from: number, to: number | 'live'): void;
  clearLens(): void;
  lens(): LensStats | null;
  goLive(): void;
  fit(): void;
  /** Paint pending changes now instead of on the next animation frame (snapshots, view transitions, tests). */
  flush(): void;
  /** Re-measure the container (automatic via ResizeObserver), or force a size. */
  resize(width?: number, height?: number): void;
  on<K extends keyof ChartEvents>(type: K, fn: (payload: ChartEvents[K]) => void): () => void;
  state(): ChartState;
  /** Feed counters plus the duration of the last rendered frame (ms). */
  stats(): FeedStats & { bars: number; rows: number; frameMs: number };
  destroy(): void;
}

export function createChart(container: HTMLElement, options: ChartOptions = {}): Chart {
  const doc = container.ownerDocument;
  const win = doc.defaultView as Window & typeof globalThis;
  const root = doc.createElement('div');
  root.style.cssText =
    'position:relative;width:100%;height:100%;overflow:hidden;outline:none;user-select:none;-webkit-user-select:none;' +
    '-webkit-touch-callout:none;-webkit-tap-highlight-color:transparent;touch-action:' +
    (options.pageScroll ? 'pan-y' : 'none');
  root.tabIndex = 0;
  root.setAttribute('role', 'img');
  const mk = (): HTMLCanvasElement => {
    const c = doc.createElement('canvas');
    c.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;display:block';
    root.appendChild(c);
    return c;
  };
  const baseC = mk();
  const overC = mk();
  const bctx = baseC.getContext('2d', { alpha: false }) as CanvasRenderingContext2D;
  const octx = overC.getContext('2d') as CanvasRenderingContext2D;
  container.appendChild(root);

  // Text widths are measured once per (style, string) and cached; the cache is bounded.
  const family = options.font;
  const widths = new Map<string, number>();
  const measure = (s: string, size: number, bold: boolean): number => {
    const key = size + (bold ? 'b' : 'n') + s;
    let w = widths.get(key);
    if (w === undefined) {
      if (widths.size > 4000) widths.clear();
      octx.font = font(size, bold, family);
      w = octx.measureText(s).width;
      widths.set(key, w);
    }
    return w;
  };

  const reduced = win.matchMedia('(prefers-reduced-motion: reduce)');
  const model = new ChartModel({ ...options, motion: options.motion ?? !reduced.matches }, { now: () => Date.now(), measure });
  const gestures = new Gestures(model, { set: (fn, ms) => win.setTimeout(fn, ms), clear: (h) => win.clearTimeout(h as number) });

  let dead = false;
  let dirty = 0;
  let raf = 0;
  let inFrame = false;
  let lastTs = 0;
  let forced: [number, number] | null = null;
  let frameMs = 0;

  const render = (ts: number): void => {
    raf = 0;
    if (dead) return;
    inFrame = true;
    const t0 = win.performance.now();
    if (model.animating) model.step(lastTs ? Math.min(48, ts - lastTs) : 16);
    if (dirty & BASE) paint(bctx, buildBase(model), model.w, model.h, model.dpr, false, family);
    if (dirty & OVERLAY) {
      const o = buildOverlay(model);
      model.hits = o.hits;
      paint(octx, o.cmds, model.w, model.h, model.dpr, true, family);
    }
    if (dirty & BASE) frameMs = win.performance.now() - t0;
    dirty = 0;
    inFrame = false;
    lastTs = model.animating ? ts : 0;
    if (model.animating) raf = win.requestAnimationFrame(render);
  };
  model.invalidate = (layers) => {
    dirty |= layers;
    if (!raf && !inFrame && !dead) raf = win.requestAnimationFrame(render);
  };

  const resize = (width?: number, height?: number): void => {
    if (dead) return;
    if (width !== undefined && height !== undefined) {
      forced = [width, height];
      root.style.width = width + 'px';
      root.style.height = height + 'px';
    }
    const w = forced ? forced[0] : root.clientWidth;
    const h = forced ? forced[1] : root.clientHeight;
    const dpr = win.devicePixelRatio || 1;
    if (!w || !h || (w === model.w && h === model.h && dpr === model.dpr)) return;
    for (const c of [baseC, overC]) {
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
    }
    model.setSize(w, h, dpr);
    // Resizing a canvas clears it: repaint in the same task so there is never a blank frame.
    dirty = BASE | OVERLAY;
    if (raf) win.cancelAnimationFrame(raf);
    render(win.performance.now());
  };

  const ro = typeof win.ResizeObserver === 'function' ? new win.ResizeObserver(() => resize()) : null;
  ro?.observe(root);
  const ac = new AbortController();
  const on = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void, passive = true): void =>
    root.addEventListener(type, fn as EventListener, { signal: ac.signal, passive });
  if (!ro) win.addEventListener('resize', () => resize(), { signal: ac.signal });

  // devicePixelRatio changes (browser zoom, dragging to another monitor)
  let mq: MediaQueryList | null = null;
  const onDpr = (): void => {
    mq?.removeEventListener('change', onDpr);
    mq = win.matchMedia(`(resolution: ${win.devicePixelRatio || 1}dppx)`);
    mq.addEventListener('change', onDpr);
    resize();
  };
  onDpr();

  const at = (e: MouseEvent): [number, number] => {
    const r = root.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  on('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    try {
      root.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic events have no active pointer */
    }
    const [x, y] = at(e);
    gestures.down(e.pointerId, x, y, e.pointerType as PointerKind, e.shiftKey);
  });
  on('pointermove', (e) => {
    const [x, y] = at(e);
    gestures.move(e.pointerId, x, y, e.pointerType as PointerKind);
    if (e.pointerType === 'mouse' && !model.compact) root.style.cursor = y >= model.plotH ? 'ew-resize' : x >= model.plotW ? 'ns-resize' : 'crosshair';
  });
  on('pointerup', (e) => gestures.up(e.pointerId, e.pointerType as PointerKind));
  on('pointercancel', (e) => gestures.cancel(e.pointerId));
  on('pointerleave', () => gestures.leave());
  on('dblclick', (e) => gestures.doubleTap(...at(e)));
  on(
    'wheel',
    (e) => {
      const pinch = e.ctrlKey || e.metaKey;
      // With pageScroll on, a plain vertical wheel belongs to the page.
      if (options.pageScroll && !pinch && Math.abs(e.deltaY) >= Math.abs(e.deltaX)) return;
      e.preventDefault();
      const k = e.deltaMode === 1 ? 16 : 1;
      const [x, y] = at(e);
      gestures.wheel(x, y, e.deltaX * k, e.deltaY * k, pinch);
    },
    false,
  );
  on(
    'keydown',
    (e) => {
      if (gestures.key(e.key)) e.preventDefault();
    },
    false,
  );

  // One 1 Hz timer: bar-close countdown, staleness badge, and the accessible summary.
  const describe = (): void => {
    const s = model.series.store;
    root.setAttribute('aria-label', `${model.symbol || 'Price'} chart, ${model.tf.label}${s.n ? ', last ' + fmtPrice(s.close[s.n - 1], model.decimals) : ''}`);
  };
  const tick = model.compact
    ? 0
    : win.setInterval(() => {
        describe();
        model.invalidate(OVERLAY);
      }, 1000);
  describe();
  resize();

  const guard = <A extends unknown[]>(fn: (...a: A) => void) => (...a: A): void => {
    if (!dead) fn(...a);
  };

  const api: Chart = {
    setHistory: guard((bars, o) => model.setHistory(bars, o?.asOf)),
    mergeHistory: guard((bars, o) => model.mergeHistory(bars, o?.asOf)),
    update: guard((e) => model.update(e)),
    setTimeframe: guard((l) => model.setTimeframe(l)),
    setElastic: guard((on) => model.setElastic(on)),
    setOptions: guard((o) => model.set(o)),
    setFeedStatus: guard((s) => model.setStatus(s)),
    setTool: guard((t) => model.setTool(t)),
    setLens: guard((a, b) => model.setLens(a, b)),
    clearLens: guard(() => model.clearLens()),
    setCompare: guard((label, bars, o) => model.setCompare(label, bars, o?.asOf)),
    updateCompare: guard((e) => model.updateCompare(e)),
    clearCompare: guard(() => model.clearCompare()),
    lens: () => (dead ? null : model.lensStats()),
    goLive: guard(() => model.goLive()),
    fit: guard(() => model.fit()),
    flush: () => {
      if (dead || !dirty) return;
      if (raf) win.cancelAnimationFrame(raf);
      render(win.performance.now());
    },
    resize,
    on: (type, fn) => (dead ? () => {} : model.on(type, fn as (p: unknown) => void)),
    state: () => {
      const { from, to } = model.visible();
      const v = model.view;
      return {
        timeframe: model.tf.label,
        elastic: model.elastic,
        type: model.type,
        scale: model.scale,
        following: model.pinned,
        barSpacing: model.spacing,
        from: to >= from ? v.time[from] : 0,
        to: to >= from ? v.time[to] : 0,
        health: model.health().state,
      };
    },
    stats: () => ({ ...model.stats(), frameMs }),
    destroy: () => {
      if (dead) return;
      dead = true;
      ac.abort();
      ro?.disconnect();
      mq?.removeEventListener('change', onDpr);
      if (raf) win.cancelAnimationFrame(raf);
      if (tick) win.clearInterval(tick);
      gestures.dispose();
      model.dispose();
      // Zero-size the canvases so the backing stores are released right away (Safari holds them otherwise).
      baseC.width = baseC.height = overC.width = overC.height = 0;
      root.remove();
    },
  };
  return Object.freeze(api);
}
