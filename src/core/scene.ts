/**
 * Model -> display list. The output is plain data (rect batches, line batches, polylines,
 * text), so any 2D backend can paint it: Canvas2D today, Flutter's CustomPainter tomorrow.
 * Only rows inside the viewport are ever touched.
 */
import type { ChartModel, Hit } from './model.ts';
import { clamp, fmtCompact, fmtCountdown, fmtCrosshairTime, fmtDuration, fmtPct, fmtPrice, niceTicks, pickTimeStep, timeLabel } from './scale.ts';
import { FLAG } from './types.ts';

export type Cmd =
  | { t: 'rects'; d: number[]; fill: string } // x,y,w,h quads
  | { t: 'lines'; d: number[]; stroke: string; width: number; dash?: number[] } // x1,y1,x2,y2 segments
  | { t: 'poly'; d: number[]; stroke: string; width: number; fillTo?: number; grad?: [string, string] }
  | { t: 'rrect'; x: number; y: number; w: number; h: number; r: number; fill?: string; stroke?: string }
  | { t: 'text'; x: number; y: number; s: string; color: string; size: number; bold?: boolean; align?: 'l' | 'c' | 'r' }
  /** Everything until the matching 'pop' is drawn at `alpha`, with x' = a*x + b and y' = c*y + d. */
  | { t: 'push'; alpha: number; a: number; b: number; c: number; d: number }
  | { t: 'pop' }
  | { t: 'clip'; x: number; y: number; w: number; h: number }
  | { t: 'unclip' };

export interface Theme {
  bg: string;
  grid: string;
  border: string;
  text: string;
  dim: string;
  up: string;
  down: string;
  volUp: string;
  volDown: string;
  line: string;
  area: [string, string];
  ema: string[];
  compare: string;
  cross: string;
  tagBg: string;
  tagText: string;
  onColor: string;
  card: string;
  lens: string;
  lensEdge: string;
  profile: string;
  poc: string;
  gap: string;
  warn: string;
  backfill: string;
  muted: string;
}

export const THEMES: Record<'dark' | 'light', Theme> = {
  dark: {
    bg: '#0b0d12',
    grid: 'rgba(255,255,255,0.045)',
    border: 'rgba(255,255,255,0.10)',
    text: '#e6e9ef',
    dim: '#8189a0',
    up: '#35d399',
    down: '#ff5d73',
    volUp: 'rgba(53,211,153,0.28)',
    volDown: 'rgba(255,93,115,0.28)',
    line: '#8fb0ff',
    area: ['rgba(143,176,255,0.30)', 'rgba(143,176,255,0)'],
    ema: ['#ffc861', '#5ad1e6', '#ff9d7a'],
    compare: '#d99bff',
    cross: 'rgba(230,233,239,0.45)',
    tagBg: '#2a3040',
    tagText: '#f4f6fa',
    onColor: '#0b0d12',
    card: 'rgba(22,26,36,0.94)',
    lens: 'rgba(143,176,255,0.09)',
    lensEdge: 'rgba(143,176,255,0.7)',
    profile: 'rgba(143,176,255,0.30)',
    poc: 'rgba(255,200,97,0.85)',
    gap: 'rgba(255,93,115,0.07)',
    warn: '#ffb454',
    backfill: '#5aa9ff',
    muted: '#5b6275',
  },
  light: {
    bg: '#ffffff',
    grid: 'rgba(16,24,40,0.06)',
    border: 'rgba(16,24,40,0.12)',
    text: '#111827',
    dim: '#6b7280',
    up: '#0e9f6e',
    down: '#e0334d',
    volUp: 'rgba(14,159,110,0.25)',
    volDown: 'rgba(224,51,77,0.25)',
    line: '#3b5bdb',
    area: ['rgba(59,91,219,0.22)', 'rgba(59,91,219,0)'],
    ema: ['#d98300', '#0891b2', '#c2410c'],
    compare: '#8b3fd9',
    cross: 'rgba(17,24,39,0.45)',
    tagBg: '#111827',
    tagText: '#ffffff',
    onColor: '#ffffff',
    card: 'rgba(255,255,255,0.96)',
    lens: 'rgba(59,91,219,0.07)',
    lensEdge: 'rgba(59,91,219,0.7)',
    profile: 'rgba(59,91,219,0.25)',
    poc: 'rgba(217,131,0,0.9)',
    gap: 'rgba(224,51,77,0.06)',
    warn: '#c77700',
    backfill: '#2563eb',
    muted: '#9ca3af',
  },
};

const FS = 11;

export const palette = (m: ChartModel): Theme => (m.colors ? { ...THEMES[m.theme], ...m.colors } : THEMES[m.theme]);
const easeOut = (t: number): number => 1 - Math.pow(1 - clamp(t, 0, 1), 4);

/** Candle body / wick widths in device pixels: every body gets the same odd width. */
function candleWidths(sp: number, dpr: number): [number, number] {
  let bw = Math.floor(sp * dpr * 0.72);
  if (bw < 1) bw = 1;
  if (bw >= 3 && bw % 2 === 0) bw--;
  return [bw, Math.min(bw, Math.max(1, Math.floor(dpr)))];
}

/** Reference price for percent scale: the lens start if there is one, else the first visible close. */
export function percentBase(m: ChartModel): number {
  const ls = m.lensStats();
  if (ls) return ls.open;
  const v = m.view;
  const { from, to } = m.visible();
  for (let i = from; i <= to; i++) if (!(v.flags[i] & FLAG.EMPTY)) return v.close[i];
  return NaN;
}

function lastReal(m: ChartModel): number {
  const v = m.view;
  let i = v.n - 1;
  while (i >= 0 && v.flags[i] & FLAG.EMPTY) i--;
  return i;
}

/** Just the price series (candles, line or area) for the current viewport. */
export function buildSeries(m: ChartModel): Cmd[] {
  const T = palette(m);
  const v = m.view;
  const { plotH: ph, spacing: sp, dpr } = m;
  const out: Cmd[] = [];
  const { from, to } = m.visible();
  const px = 1 / dpr;
  const y = (p: number): number => Math.round(m.yOf(p) * dpr) / dpr;
  const [bw, ww] = candleWidths(sp, dpr);
  if (m.type === 'candles') {
    const up: number[] = [];
    const dn: number[] = [];
    if (sp * dpr < 2.2) {
      // More rows than pixels: one high-low column per device pixel instead of overdraw.
      let col = NaN;
      let hi = 0;
      let lo = 0;
      let o = 0;
      let c = 0;
      const flush = (): void => {
        if (col !== col) return;
        const top = y(hi);
        (c >= o ? up : dn).push(col / dpr, top, px, Math.max(px, y(lo) - top));
      };
      for (let i = from; i <= to; i++) {
        if (v.flags[i] & FLAG.EMPTY) continue;
        const k = Math.round(m.xOf(i) * dpr);
        if (k !== col) {
          flush();
          col = k;
          hi = v.high[i];
          lo = v.low[i];
          o = v.open[i];
        } else {
          if (v.high[i] > hi) hi = v.high[i];
          if (v.low[i] < lo) lo = v.low[i];
        }
        c = v.close[i];
      }
      flush();
    } else {
      for (let i = from; i <= to; i++) {
        if (v.flags[i] & FLAG.EMPTY) continue;
        const cx = Math.round(m.xOf(i) * dpr);
        const o = v.open[i];
        const c = v.close[i];
        const d = c >= o ? up : dn;
        const yh = y(v.high[i]);
        d.push((cx - (ww >> 1)) / dpr, yh, ww / dpr, Math.max(px, y(v.low[i]) - yh));
        const top = y(Math.max(o, c));
        d.push((cx - (bw >> 1)) / dpr, top, bw / dpr, Math.max(px, y(Math.min(o, c)) - top));
      }
    }
    out.push({ t: 'rects', d: up, fill: T.up }, { t: 'rects', d: dn, fill: T.down });
  } else {
    const lr = lastReal(m);
    const rising = lr > 0 && m.compact ? v.close[lr] >= v.close[Math.max(0, from)] : true;
    const stroke = m.compact ? (rising ? T.up : T.down) : T.line;
    const grad: [string, string] = m.compact ? [rising ? T.volUp : T.volDown, 'rgba(0,0,0,0)'] : T.area;
    let d: number[] = [];
    const flush = (): void => {
      if (d.length >= 4) out.push(m.type === 'area' ? { t: 'poly', d, stroke, width: 1.5, fillTo: ph, grad } : { t: 'poly', d, stroke, width: 1.5 });
      d = [];
    };
    for (let i = Math.max(0, from - 1); i <= Math.min(v.n - 1, to + 1); i++) {
      if (v.flags[i] & FLAG.EMPTY) flush();
      else d.push(m.xOf(i), m.yOf(v.close[i]));
    }
    flush();
  }
  return out;
}

export function buildBase(m: ChartModel): Cmd[] {
  const T = palette(m);
  const v = m.view;
  const { w: W, h: H, plotW: pw, plotH: ph, spacing: sp, dpr } = m;
  const out: Cmd[] = [{ t: 'rects', d: [0, 0, W, H], fill: T.bg }];
  if (!v.n) {
    out.push({ t: 'text', x: W / 2, y: H / 2, s: m.compact ? '' : 'Waiting for data', color: T.dim, size: FS, align: 'c' });
    return out;
  }
  const { from, to } = m.visible();
  const px = 1 / dpr;
  const snap = (n: number): number => Math.round(n * dpr) / dpr;
  const y = (p: number): number => snap(m.yOf(p));

  if (!m.compact) {
    // price grid + labels
    const grid: number[] = [];
    const base = m.scale === 'percent' ? percentBase(m) : NaN;
    const count = Math.max(2, Math.floor(ph / 52));
    const ticks =
      base === base
        ? niceTicks((m.price.min / base - 1) * 100, (m.price.max / base - 1) * 100, count).map((p) => ({ p: base * (1 + p / 100), s: fmtPct(p) }))
        : niceTicks(m.price.min, m.price.max, count).map((p) => ({ p, s: fmtPrice(p, m.decimals) }));
    let lastY = Infinity;
    for (const tk of ticks) {
      const ty = y(tk.p);
      if (ty < 8 || ty > ph - 8 || lastY - ty < 20) continue;
      lastY = ty;
      grid.push(0, ty, pw, ty);
      out.push({ t: 'text', x: pw + 8, y: ty, s: tk.s, color: T.dim, size: FS });
    }
    // time grid + labels
    const step = pickTimeStep(v.tf / sp, 92);
    const tz = m.utc ? 0 : new Date(v.time[Math.max(0, to)]).getTimezoneOffset() * 6e4;
    let lastRight = -1e9;
    for (let i = from; i <= to; i++) {
      const lab = timeLabel(v.time[i], i > 0 ? v.time[i - 1] : v.time[i] - v.tf, step, m.utc, tz);
      if (!lab) continue;
      const x = snap(m.xOf(i));
      const half = m.env.measure(lab.text, FS, lab.major) / 2;
      if (x - half < lastRight + 12 || x + half > pw - 2 || x - half < 2) continue;
      lastRight = x + half;
      grid.push(x, 0, x, ph);
      out.push({ t: 'text', x, y: ph + m.timeH / 2, s: lab.text, color: lab.major ? T.text : T.dim, size: FS, bold: lab.major, align: 'c' });
    }
    out.push({ t: 'lines', d: grid, stroke: T.grid, width: 1 });
  }

  out.push({ t: 'clip', x: 0, y: 0, w: pw, h: ph });

  // gaps: short ones to scale, long ones as a labelled seam
  const gaps: number[] = [];
  const seams: number[] = [];
  for (let i = from; i <= to; i++) {
    if (v.flags[i] & FLAG.EMPTY) {
      let j = i;
      while (j < to && v.flags[j + 1] & FLAG.EMPTY) j++;
      gaps.push(m.xOf(i) - sp / 2, 0, (j - i + 1) * sp, ph);
      i = j;
    } else if (v.flags[i] & FLAG.BREAK) {
      const x = snap(m.xOf(i) - sp / 2);
      seams.push(x, 0, x, ph);
      if (!m.compact) out.push({ t: 'text', x, y: ph - 14, s: fmtDuration(v.gap[i]) + ' gap', color: T.muted, size: 10, align: 'c' });
    }
  }
  if (gaps.length) out.push({ t: 'rects', d: gaps, fill: T.gap });
  if (seams.length) out.push({ t: 'lines', d: seams, stroke: T.muted, width: 1, dash: [2, 3] });

  const [bw] = candleWidths(sp, dpr);
  const ribbon = m.compact ? 0 : 3;

  if (m.showVolume && !m.compact) {
    let maxV = 0;
    for (let i = from; i <= to; i++) if (v.volume[i] > maxV) maxV = v.volume[i];
    if (maxV > 0) {
      const volH = ph * 0.16;
      const up: number[] = [];
      const dn: number[] = [];
      for (let i = from; i <= to; i++) {
        if (!(v.volume[i] > 0)) continue;
        const hgt = Math.max(px, snap((v.volume[i] / maxV) * volH));
        const left = (Math.round(m.xOf(i) * dpr) - (bw >> 1)) / dpr;
        (v.close[i] >= v.open[i] ? up : dn).push(left, ph - ribbon - hgt, bw / dpr, hgt);
      }
      out.push({ t: 'rects', d: up, fill: T.volUp }, { t: 'rects', d: dn, fill: T.volDown });
    }
  }

  // series, cross-fading with the previous timeframe's candles while a switch settles
  const g = m.ghost;
  if (g) {
    const e = easeOut(g.age / 260);
    const xa = m.xOf(v.indexAt(g.tL));
    const xb = m.xOf(v.indexAt(g.tR));
    const y1 = m.yOf(g.max);
    const y2 = m.yOf(g.min);
    out.push({ t: 'push', alpha: 0.35 + 0.65 * e, a: 1, b: 0, c: 1, d: 0 }, ...buildSeries(m), { t: 'pop' });
    out.push({ t: 'push', alpha: 1 - e, a: (xb - xa) / g.pw, b: xa, c: (y2 - y1) / g.ph, d: y1 }, ...g.cmds, { t: 'pop' });
  } else out.push(...buildSeries(m));

  // compare series: relative performance, rebased to the main series at the left edge
  const cmp = m.compareRebased();
  if (cmp) {
    let d: number[] = [];
    for (let i = from; i <= to; i++) {
      const val = cmp.vals[i - from];
      if (val === val) d.push(m.xOf(i), m.yOf(val));
      else if (d.length) {
        if (d.length >= 4) out.push({ t: 'poly', d, stroke: T.compare, width: 1.5 });
        d = [];
      }
    }
    if (d.length >= 4) out.push({ t: 'poly', d, stroke: T.compare, width: 1.5 });
  }

  // EMA overlays: stateless, warmed up over 4 periods before the viewport
  m.ema.forEach((period, n) => {
    const k = 2 / (period + 1);
    const d: number[] = [];
    let e = NaN;
    for (let i = Math.max(0, from - period * 4); i <= to; i++) {
      if (v.flags[i] & FLAG.EMPTY) continue;
      e = e === e ? e + (v.close[i] - e) * k : v.close[i];
      if (i >= from - 1) d.push(m.xOf(i), m.yOf(e));
    }
    if (d.length >= 4) out.push({ t: 'poly', d, stroke: T.ema[n % T.ema.length], width: 1.25 });
  });

  // integrity ribbon: provenance of every visible slot
  if (!m.compact) {
    const red: number[] = [];
    const blue: number[] = [];
    const amber: number[] = [];
    const wd = Math.max(px, sp);
    for (let i = from; i <= to; i++) {
      const f = v.flags[i];
      const d = f & FLAG.EMPTY ? red : f & FLAG.BACKFILL ? blue : f & (FLAG.CORRECTED | FLAG.LATE) ? amber : null;
      if (d) d.push(m.xOf(i) - sp / 2, ph - ribbon, wd, ribbon);
    }
    if (red.length) out.push({ t: 'rects', d: red, fill: T.down });
    if (blue.length) out.push({ t: 'rects', d: blue, fill: T.backfill });
    if (amber.length) out.push({ t: 'rects', d: amber, fill: T.warn });
  }

  // visible high / low, labelled where they happened (skipped on charts too small to spare the room)
  if (!m.compact && ph >= 220 && pw >= 300) {
    let hi = -1;
    let lo = -1;
    for (let i = from; i <= to; i++) {
      if (v.flags[i] & FLAG.EMPTY) continue;
      if (hi < 0 || v.high[i] > v.high[hi]) hi = i;
      if (lo < 0 || v.low[i] < v.low[lo]) lo = i;
    }
    if (hi >= 0 && hi !== lo) {
      for (const [i, p, dy] of [[hi, v.high[hi], -9], [lo, v.low[lo], 10]] as [number, number, number][]) {
        const x = m.xOf(i);
        const left = x > pw / 2;
        out.push({ t: 'text', x: x + (left ? -6 : 6), y: clamp(m.yOf(p) + dy, pw < 520 ? 60 : 34, ph - 10), s: fmtPrice(p, m.decimals), color: T.dim, size: 10, align: left ? 'r' : 'l' });
      }
    }
  }

  const lr = lastReal(m);
  if (lr >= 0) {
    const ly = y(v.close[lr]);
    if (m.compact) out.push({ t: 'rrect', x: m.xOf(lr) - 2.5, y: m.yOf(v.close[lr]) - 2.5, w: 5, h: 5, r: 2.5, fill: v.close[lr] >= v.close[Math.max(0, from)] ? T.up : T.down });
    else out.push({ t: 'lines', d: [0, ly, pw, ly], stroke: v.close[lr] >= v.open[lr] ? T.up : T.down, width: 1, dash: [1, 3] });
  }
  out.push({ t: 'unclip' });
  if (!m.compact) out.push({ t: 'lines', d: [snap(pw), 0, snap(pw), ph, 0, snap(ph), W, snap(ph)], stroke: T.border, width: 1 });
  return out;
}

const FLAG_NOTES: [number, string][] = [
  [FLAG.BACKFILL, 'backfilled after reconnect'],
  [FLAG.CORRECTED, 'corrected by a late event'],
  [FLAG.LATE, 'arrived out of order'],
];

export function buildOverlay(m: ChartModel): { cmds: Cmd[]; hits: Hit[] } {
  const T = palette(m);
  const v = m.view;
  const { plotW: pw, plotH: ph, spacing: sp } = m;
  const out: Cmd[] = [];
  const hits: Hit[] = [];
  if (!v.n) return { cmds: out, hits };
  const meas = (s: string, size = FS, bold = false): number => m.env.measure(s, size, bold);
  const fp = (p: number): string => fmtPrice(p, m.decimals);
  const crossRow = m.cross ? m.rowAtX(m.cross.x) : -1;
  const lr = lastReal(m);

  if (m.compact) {
    if (crossRow >= 0) {
      const x = m.xOf(crossRow);
      out.push({ t: 'lines', d: [x, 0, x, ph], stroke: T.cross, width: 1 });
    }
    return { cmds: out, hits };
  }

  // ---- legend (flows and wraps, so it survives phone widths) ----
  let lx = 10;
  let ly = 15;
  const narrow = pw < 520;
  const put = (s: string, color: string, bold = false, gapAfter = 8, keepWith = ''): void => {
    const wd = meas(s, FS, bold);
    // `keepWith` = the value that follows a label, so "H" never ends a line on its own
    if (lx > 10 && lx + wd + (keepWith ? 4 + meas(keepWith) : 0) > pw - 70) {
      lx = 10;
      ly += 16;
    }
    out.push({ t: 'text', x: lx, y: ly, s, color, size: FS, bold });
    lx += wd + gapAfter;
  };
  const row = crossRow >= 0 ? crossRow : lr;
  if (m.symbol) put(m.symbol, T.text, true);
  put(m.tf.label + (m.elastic ? ' auto' : ''), m.elastic ? T.line : T.dim, false, 12);
  if (!m.legend) {
    if (row >= 0 && v.flags[row] & FLAG.EMPTY) put('no data in this interval', T.down);
  } else if (row >= 0 && !(v.flags[row] & FLAG.EMPTY)) {
    const o = v.open[row];
    const c = v.close[row];
    const col = c >= o ? T.up : T.down;
    let prev = row - 1;
    while (prev >= 0 && v.flags[prev] & FLAG.EMPTY) prev--;
    const ref = prev >= 0 ? v.close[prev] : o;
    // Phones get the essentials until the user actually inspects a bar.
    const fields = narrow && crossRow < 0 ? [['C', c]] : [['O', o], ['H', v.high[row]], ['L', v.low[row]], ['C', c]];
    for (const [k, val] of fields as [string, number][]) {
      put(k, T.dim, false, 4, fp(val));
      put(fp(val), col);
    }
    put(fmtPct((c / ref - 1) * 100), col);
    if (m.showVolume && v.volume[row] > 0 && !(narrow && crossRow < 0)) {
      put('Vol', T.dim, false, 4);
      put(fmtCompact(v.volume[row]), T.text);
    }
  } else if (row >= 0) put('no data in this interval', T.down);
  const cmpL = m.compareRebased();
  if (cmpL && m.compare) {
    put('vs ' + m.compare.label, T.compare, true, 6);
    put(fmtPct(cmpL.pct) + ' in view', T.compare);
  }
  if (crossRow >= 0) {
    const f = v.flags[crossRow];
    const notes = FLAG_NOTES.filter(([bit]) => f & bit).map(([, s]) => s);
    if (f & FLAG.BREAK) notes.push(`first bar after a ${fmtDuration(v.gap[crossRow])} gap`);
    const expected = Math.round(v.tf / m.baseMs);
    if (f & FLAG.PARTIAL && crossRow < v.n - 1 && !(f & FLAG.EMPTY)) notes.push(`built from ${v.count[crossRow]} of ${expected} bars`);
    if (notes.length) {
      lx = 10;
      ly += 16;
      put(notes.join(' · '), T.warn);
    }
  }
  const legendBottom = ly + 12;

  // ---- lens ----
  const ls = m.lensStats();
  if (m.lens && ls) {
    const x0 = m.xOf(Math.max(0, v.rowAt(m.lens.from))) - sp / 2;
    const x1 = m.xOf(Math.max(0, v.rowAt(m.lens.end - 1))) + sp / 2;
    out.push({ t: 'clip', x: 0, y: 0, w: pw, h: ph });
    out.push({ t: 'rects', d: [x0, 0, x1 - x0, ph], fill: T.lens });
    out.push({ t: 'lines', d: [x0, 0, x0, ph, x1, 0, x1, ph], stroke: T.lensEdge, width: 1 });
    const bins = ls.profile.length;
    const span = ls.high - ls.low;
    let maxP = 0;
    let top = 0;
    for (let k = 0; k < bins; k++) if (ls.profile[k] > maxP) (maxP = ls.profile[k]), (top = k);
    if (maxP > 0 && span > 0) {
      const maxW = clamp((x1 - x0) * 0.45, 26, 150);
      const bars: number[] = [];
      const poc: number[] = [];
      for (let k = 0; k < bins; k++) {
        const yt = m.yOf(ls.low + ((k + 1) / bins) * span);
        const yb = m.yOf(ls.low + (k / bins) * span);
        (k === top ? poc : bars).push(x0, yt + 0.5, (ls.profile[k] / maxP) * maxW, Math.max(1, yb - yt - 1));
      }
      out.push({ t: 'rects', d: bars, fill: T.profile }, { t: 'rects', d: poc, fill: T.poc });
      const py = m.yOf(ls.poc);
      out.push({ t: 'lines', d: [x0, py, x1, py], stroke: T.poc, width: 1, dash: [3, 3] });
    }
    out.push({ t: 'unclip' });
    const col = ls.change >= 0 ? T.up : T.down;
    const lines: [string, string, boolean][] = [
      [`${fmtPct(ls.changePct)}  ${ls.change >= 0 ? '+' : ''}${fp(ls.change)}`, col, true],
      [`${fmtDuration(ls.to - ls.from)} · ${ls.bars} base bars${m.lens.live ? ' · live' : ''}`, T.dim, false],
      [`H ${fp(ls.high)}  L ${fp(ls.low)}`, T.text, false],
      [ls.volumeBased ? `Vol ${fmtCompact(ls.volume)}  VWAP ${fp(ls.vwap)}` : 'no volume in feed', T.text, false],
      [`Max DD ${fmtPct(ls.maxDrawdownPct)}  POC ${fp(ls.poc)}${ls.volumeBased ? '' : ' (time)'}`, T.text, false],
    ];
    const cw = Math.max(...lines.map(([s, , b]) => meas(s, b ? 13 : FS, b))) + 40;
    const ch = lines.length * 17 + 14;
    const cx = clamp((x0 + x1) / 2 - cw / 2, 6, Math.max(6, pw - cw - 6));
    const cy = legendBottom + 4;
    const le = easeOut(m.lensAge / 220);
    out.push({ t: 'push', alpha: le, a: 1, b: 0, c: 1, d: (1 - le) * 10 });
    out.push({ t: 'rrect', x: cx, y: cy, w: cw, h: ch, r: 8, fill: T.card, stroke: T.border });
    lines.forEach(([s, color, bold], i) => out.push({ t: 'text', x: cx + 12, y: cy + 16 + i * 17, s, color, size: bold ? 13 : FS, bold }));
    out.push({ t: 'text', x: cx + cw - 14, y: cy + 14, s: '×', color: T.dim, size: 14, align: 'c' });
    out.push({ t: 'pop' });
    hits.push({ id: 'lensClose', x: cx + cw - 30, y: cy, w: 30, h: 30 });
  }

  // ---- feed health ----
  const health = m.health();
  const healthy = health.state === 'live';
  if (m.lastEventAt || !healthy) {
    const s = health.state === 'live' ? 'LIVE' : health.state === 'stale' ? `STALE ${Math.floor(health.silentMs / 1000)}s` : health.state.toUpperCase();
    const color = healthy ? T.up : health.state === 'offline' ? T.down : T.warn;
    const wd = meas(s, 10, true);
    const bx = pw - wd - 26;
    out.push({ t: 'rrect', x: bx, y: 6, w: wd + 20, h: 18, r: 9, fill: T.card, stroke: T.border });
    out.push({ t: 'rrect', x: bx + 6, y: 12, w: 6, h: 6, r: 3, fill: color });
    out.push({ t: 'text', x: bx + 15, y: 15.5, s, color: healthy ? T.dim : color, size: 10, bold: true });
  }

  // ---- last price tag with bar-close countdown ----
  if (lr >= 0) {
    const c = v.close[lr];
    const ty = clamp(m.yOf(c), 9, ph - 22);
    const showCount = healthy && lr === v.n - 1;
    const fill = !healthy ? T.muted : c >= v.open[lr] ? T.up : T.down;
    out.push({ t: 'rrect', x: pw + 1, y: ty - 9, w: m.axisW - 2, h: showCount ? 31 : 18, r: 3, fill });
    out.push({ t: 'text', x: pw + 8, y: ty, s: fp(c), color: T.onColor, size: FS, bold: true });
    if (showCount) out.push({ t: 'text', x: pw + 8, y: ty + 14, s: fmtCountdown(v.time[lr] + v.tf - m.env.now()), color: T.onColor, size: 10 });
  }

  // ---- tick pulse: a ring at the price each time it moves ----
  if (m.pulse && lr >= 0) {
    const e = clamp(m.pulse.age / 700, 0, 1);
    const r = 3 + 13 * easeOut(e);
    const cx = m.xOf(lr);
    const cy = m.yOf(v.close[lr]);
    const color = m.pulse.up ? T.up : T.down;
    out.push({ t: 'clip', x: 0, y: 0, w: pw, h: ph });
    out.push({ t: 'push', alpha: (1 - e) * 0.7, a: 1, b: 0, c: 1, d: 0 }, { t: 'rrect', x: cx - r, y: cy - r, w: 2 * r, h: 2 * r, r, stroke: color }, { t: 'pop' });
    out.push({ t: 'unclip' });
  }

  // ---- crosshair ----
  if (m.cross && crossRow >= 0) {
    const x = Math.round(m.xOf(crossRow)) + 0.5;
    const cy = Math.round(m.cross.y) + 0.5;
    out.push({ t: 'lines', d: [x, 0, x, ph, 0, cy, pw, cy], stroke: T.cross, width: 1, dash: [4, 4] });
    const p = m.priceAtY(m.cross.y);
    const base = m.scale === 'percent' ? percentBase(m) : NaN;
    out.push({ t: 'rrect', x: pw + 1, y: cy - 9, w: m.axisW - 2, h: 18, r: 3, fill: T.tagBg });
    out.push({ t: 'text', x: pw + 8, y: cy, s: base === base ? fmtPct((p / base - 1) * 100) : fp(p), color: T.tagText, size: FS });
    const ts = fmtCrosshairTime(v.time[crossRow], v.tf, m.utc);
    const tw = meas(ts) + 14;
    const tx = clamp(x - tw / 2, 0, Math.max(0, pw - tw));
    out.push({ t: 'rrect', x: tx, y: ph + 3, w: tw, h: 19, r: 3, fill: T.tagBg });
    out.push({ t: 'text', x: tx + tw / 2, y: ph + 13, s: ts, color: T.tagText, size: FS, align: 'c' });
  }

  // ---- back to live ----
  if (!m.pinned) {
    const s = 'Live →';
    const wd = meas(s, FS, true) + 22;
    const bx = pw - wd - 10;
    const by = ph - 40;
    out.push({ t: 'rrect', x: bx, y: by, w: wd, h: 26, r: 13, fill: T.card, stroke: T.border });
    out.push({ t: 'text', x: bx + wd / 2, y: by + 13.5, s, color: T.text, size: FS, bold: true, align: 'c' });
    hits.push({ id: 'live', x: bx - 6, y: by - 6, w: wd + 12, h: 38 });
  }
  return { cmds: out, hits };
}
