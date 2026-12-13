// Runs in plain Node (no DOM, no canvas): proof that the core is portable.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Gestures } from '../src/core/gestures.ts';
import { computeLens } from '../src/core/lens.ts';
import { ChartModel } from '../src/core/model.ts';
import { buildBase, buildOverlay } from '../src/core/scene.ts';
import { Series } from '../src/core/series.ts';
import { FLAG, type Bar } from '../src/core/types.ts';
import { ViewSeries } from '../src/core/view.ts';

const M = 60_000;
const T0 = Date.UTC(2026, 0, 5); // a Monday, 00:00 UTC
const bar = (i: number, c = 100 + i, v = 10): Bar => ({ time: T0 + i * M, open: c - 1, high: c + 2, low: c - 2, close: c, volume: v });
const bars = (n: number, start = 0): Bar[] => Array.from({ length: n }, (_, i) => bar(start + i));

let clock = T0;
const env = { now: () => clock, measure: (s: string) => s.length * 7 };
const model = (n = 500, o = {}): ChartModel => {
  const m = new ChartModel({ symbol: 'TEST', ...o }, env);
  m.setSize(800, 400, 2);
  m.setHistory(bars(n));
  return m;
};

test('duplicate ticks are dropped, by id and by value', () => {
  const s = new Series(M);
  s.setHistory(bars(3));
  const t = T0 + 3 * M + 1000;
  s.apply({ time: t, price: 50, size: 1, id: 'a' });
  s.apply({ time: t, price: 50, size: 1, id: 'a' });
  s.apply({ time: t + 1, price: 51, size: 2 });
  s.apply({ time: t + 1, price: 51, size: 2 });
  assert.equal(s.stats.duplicates, 2);
  assert.equal(s.store.volume[3], 3);
});

test('out-of-order tick inside a bar never moves close backwards', () => {
  const s = new Series(M);
  const t = T0 + 5000;
  s.apply({ time: t + 2000, price: 10 });
  s.apply({ time: t + 3000, price: 12 });
  s.apply({ time: t, price: 8 }); // older than both: becomes the open and the low
  const b = s.store;
  assert.deepEqual([b.open[0], b.high[0], b.low[0], b.close[0]], [8, 12, 8, 12]);
  assert.equal(s.stats.outOfOrder, 1);
});

test('late tick amends its closed bar and flags it; unknown bar is inserted in order', () => {
  const s = new Series(M);
  s.apply({ time: T0 + 1000, price: 10, size: 1 });
  s.apply({ time: T0 + 3 * M, price: 11, size: 1 });
  s.apply({ time: T0 + 2000, price: 15, size: 1 }); // closed bar 0
  assert.equal(s.store.high[0], 15);
  assert.ok(s.store.flags[0] & FLAG.CORRECTED);
  s.apply({ time: T0 + M + 5, price: 9, size: 1 }); // bar 1 never existed
  assert.deepEqual(Array.from(s.store.time.subarray(0, s.store.n)), [T0, T0 + M, T0 + 3 * M]);
  assert.ok(s.store.flags[1] & FLAG.LATE);
});

test('ticks at or before the snapshot watermark are already in history', () => {
  const s = new Series(M);
  s.setHistory(bars(3), T0 + 2 * M + 30_000);
  assert.equal(s.apply({ time: T0 + 2 * M + 30_000, price: 999 }), -1);
  assert.equal(s.apply({ time: T0 + M, price: 999 }), -1);
  assert.equal(s.stats.stale, 2);
  assert.equal(s.apply({ time: T0 + 2 * M + 31_000, price: 105 }), 2);
  assert.equal(s.store.close[2], 105);
});

test('bar events: older revisions lose, by seq or by volume', () => {
  const s = new Series(M);
  s.apply({ time: T0, open: 1, high: 3, low: 1, close: 2, volume: 10, seq: 5 });
  assert.equal(s.apply({ time: T0, open: 1, high: 2, low: 1, close: 1, volume: 4, seq: 3 }), -1);
  assert.equal(s.apply({ time: T0, open: 1, high: 3, low: 1, close: 2, volume: 10, seq: 5 }), -1);
  s.apply({ time: T0 + M, open: 2, high: 4, low: 2, close: 3, volume: 10 });
  assert.equal(s.apply({ time: T0 + M, open: 2, high: 3, low: 2, close: 2, volume: 6 }), -1);
  assert.deepEqual([s.stats.stale, s.stats.duplicates], [2, 1]);
  assert.equal(s.store.close[1], 3);
});

test('reconnect: snapshot repairs the gap without losing ticks newer than asOf', () => {
  const s = new Series(M);
  s.setHistory(bars(3));
  // feed drops for bars 3..5; live resumes inside bar 6 before the backfill lands
  s.apply({ time: T0 + 6 * M + 40_000, price: 500, size: 1 });
  const asOf = T0 + 6 * M + 20_000;
  const from = s.mergeHistory([bar(3), bar(4), bar(5), { time: T0 + 6 * M, open: 105, high: 107, low: 103, close: 106, volume: 9 }], asOf);
  assert.equal(from, 3);
  assert.equal(s.store.n, 7);
  assert.equal(s.store.close[6], 500, 'our newer close survives');
  assert.equal(s.store.high[6], 500);
  assert.equal(s.store.open[6], 105, 'snapshot knows the real open');
  assert.ok(s.store.flags[4] & FLAG.BACKFILL);
  assert.equal(s.apply({ time: asOf - 1, price: 1 }), -1, 'replayed tick is stale');
});

test('aggregation: OHLCV, short gaps kept to scale, long gaps collapsed', () => {
  const s = new Series(M);
  s.setHistory([...bars(10), ...bars(5, 13), ...bars(5, 1000)]);
  const v = new ViewSeries();
  v.rebuild(s.store, 5 * M, M, 120);
  assert.deepEqual([v.open[0], v.high[0], v.low[0], v.close[0], v.volume[0]], [99, 106, 98, 104, 50]);
  v.rebuild(s.store, M, M, 120);
  assert.equal(v.n, 10 + 3 + 5 + 5);
  assert.ok(v.flags[10] & FLAG.EMPTY && v.flags[12] & FLAG.EMPTY);
  const seam = v.rowAt(T0 + 1000 * M);
  assert.ok(v.flags[seam] & FLAG.BREAK);
  assert.equal(v.gap[seam], (1000 - 18) * M);
  assert.equal(v.time[seam - 1], T0 + 17 * M);
});

test('incremental rebuild always equals a full rebuild (randomised)', () => {
  let seed = 42;
  const rnd = (): number => ((seed = (seed * 1664525 + 1013904223) >>> 0), seed / 2 ** 32);
  for (const tf of [M, 5 * M, 60 * M]) {
    const s = new Series(M);
    const inc = new ViewSeries();
    s.setHistory(bars(50));
    inc.rebuild(s.store, tf, M, 20);
    for (let k = 0; k < 600; k++) {
      const minute = Math.floor(rnd() * 400);
      const from = rnd() < 0.2 ? s.mergeHistory([bar(minute, 50 + rnd() * 100)]) : s.apply({ time: T0 + minute * M + Math.floor(rnd() * 59_000), price: 50 + rnd() * 100, size: 1 });
      if (from >= 0) inc.rebuild(s.store, tf, M, 20, from);
    }
    const full = new ViewSeries();
    full.rebuild(s.store, tf, M, 20);
    assert.equal(inc.n, full.n);
    for (const k of ['time', 'open', 'high', 'low', 'close', 'volume', 'gap', 'baseStart', 'count', 'flags'] as const)
      assert.deepEqual(Array.from(inc[k].subarray(0, inc.n)), Array.from(full[k].subarray(0, full.n)), `${k} @ tf ${tf}`);
  }
});

test('index <-> time mapping round-trips', () => {
  const m = model();
  for (const i of [-3.2, 0, 10.25, 250.5, 499.49, 520]) assert.ok(Math.abs(m.view.indexAt(m.view.timeAt(i)) - i) < 1e-6);
});

test('live edge is followed; a panned view stays on the same bars', () => {
  const m = model();
  const r0 = m.right;
  m.update({ time: T0 + 500 * M + 1, price: 600 });
  assert.equal(m.right, r0 + 1);
  m.pan(300);
  assert.equal(m.pinned, false);
  const t = m.view.timeAt(m.right);
  m.update({ time: T0 + 501 * M + 1, price: 601 });
  m.mergeHistory(bars(200, -200)); // older history paged in on the left
  assert.ok(Math.abs(m.view.timeAt(m.right) - t) < 1);
  m.goLive();
  assert.equal(m.pinned, true);
});

test('manual timeframe switch keeps the right-edge moment and bar width', () => {
  const m = model(3000);
  m.pan(900);
  const t = m.view.timeAt(m.right);
  const sp = m.spacing;
  m.setTimeframe('15m');
  assert.equal(m.spacing, sp);
  assert.equal(m.elastic, false);
  assert.ok(Math.abs(m.view.timeAt(m.right) - t) < 1);
  assert.throws(() => m.setTimeframe('7m'));
});

test('elastic timeframe: zoom out steps up, zoom back in steps down, without oscillating', () => {
  const m = model(60_000);
  m.pan(40_000);
  const seen: string[] = [];
  m.on('timeframe', (e) => seen.push((e as { timeframe: string }).timeframe));
  const t = m.view.timeAt(m.indexAtX(400));
  for (let i = 0; i < 40; i++) m.zoomAt(400, 0.9);
  assert.deepEqual(seen, ['5m', '15m', '1h']);
  assert.ok(Math.abs(m.view.timeAt(m.indexAtX(400)) - t) < m.tf.ms, 'the moment under the cursor stays put');
  for (let i = 0; i < 40; i++) m.zoomAt(400, 1 / 0.9);
  assert.deepEqual(seen, ['5m', '15m', '1h', '15m', '5m', '1m']);
  // jiggling around a threshold must not flap
  const n = seen.length;
  for (let i = 0; i < 20; i++) m.zoomAt(400, i % 2 ? 1.05 : 1 / 1.05);
  assert.ok(seen.length - n <= 1);
});

test('same view gives the same price scale regardless of how you got there', () => {
  const m = model(2000);
  m.pan(500);
  const a = { ...m.price };
  m.pan(700);
  m.zoomAt(300, 0.7);
  m.zoomAt(300, 1 / 0.7);
  m.pan(-700);
  assert.ok(Math.abs(m.price.min - a.min) < 1e-9 && Math.abs(m.price.max - a.max) < 1e-9);
});

test('axis width never changes while ticks stream in (no layout jump)', () => {
  const m = model();
  const w = m.axisW;
  for (let i = 0; i < 300; i++) m.update({ time: T0 + 500 * M + i * 1000, price: 590 + Math.sin(i) * 5, id: i });
  assert.equal(m.axisW, w);
});

test('scene only contains what the viewport needs', () => {
  const m = model(200_000);
  const rects = buildBase(m)
    .filter((c) => c.t === 'rects')
    .reduce((n, c) => n + (c as { d: number[] }).d.length / 4, 0);
  const { from, to } = m.visible();
  assert.ok(to - from < 120);
  assert.ok(rects < (to - from + 1) * 3 + 10, `${rects} rects for ${to - from + 1} visible bars`);
  m.fit(); // 200k bars at 0.5px: decimated to one column per device pixel
  const cols = buildBase(m).filter((c) => c.t === 'rects').reduce((n, c) => n + (c as { d: number[] }).d.length / 4, 0);
  assert.ok(cols < 800 * 2 * 3, `${cols} rects at full zoom-out`);
});

test('lens statistics come from base bars and survive timeframe changes', () => {
  const m = model(600, { elastic: false });
  m.setLens(T0 + 100 * M, T0 + 199 * M);
  const a = m.lensStats()!;
  assert.equal(a.bars, 100);
  assert.equal(a.open, 199);
  assert.equal(a.close, 299);
  assert.equal(a.volume, 1000);
  assert.equal(a.high, 301);
  assert.equal(a.low, 198);
  assert.ok(Math.abs(a.profile.reduce((x, y) => x + y, 0) - 1000) < 1e-6);
  m.setTimeframe('5m');
  assert.deepEqual({ ...m.lensStats()!, profile: 0 }, { ...a, profile: 0 });
  const dd = computeLens(Object.assign(new Series(M), {}).store, 0, 1);
  assert.equal(dd, null);
});

test('live lens keeps tracking the newest bar', () => {
  const m = model(100);
  m.setLens(T0 + 50 * M, 'live');
  m.update({ time: T0 + 105 * M, price: 300, size: 5 });
  assert.equal(m.lens!.end, T0 + 106 * M);
  assert.equal(m.lensStats()!.close, 300);
});

test('feed health: stale after silence, explicit transport states win', () => {
  const m = model();
  clock = T0 + 1000;
  m.update({ time: T0 + 500 * M, price: 1 });
  assert.equal(m.health().state, 'live');
  clock += 6000;
  assert.equal(m.health().state, 'stale');
  m.setStatus('reconnecting');
  assert.equal(m.health().state, 'reconnecting');
});

test('gestures: drag pans, long-press scrubs, pinch zooms, tap on the pill goes live', () => {
  const m = model(2000, { elastic: false });
  let fire: (() => void) | null = null;
  const g = new Gestures(m, { set: (fn) => ((fire = fn), 1), clear: () => (fire = null) });
  g.down(1, 400, 200, 'touch');
  g.move(1, 600, 200, 'touch');
  g.up(1, 'touch');
  assert.equal(m.pinned, false);
  assert.equal(m.cross, null);

  g.down(1, 400, 200, 'touch');
  fire!();
  g.move(1, 380, 180, 'touch');
  assert.deepEqual(m.cross, { x: 380, y: 180 });
  const right = m.right;
  g.up(1, 'touch');
  assert.equal(m.right, right, 'scrubbing does not pan');
  assert.equal(m.cross, null);

  const sp = m.spacing;
  g.down(1, 300, 200, 'touch');
  g.down(2, 500, 200, 'touch');
  g.move(2, 700, 200, 'touch');
  g.up(2, 'touch');
  g.up(1, 'touch');
  assert.ok(m.spacing > sp * 1.9);

  m.hits = buildOverlay(m).hits;
  const live = m.hits.find((h) => h.id === 'live')!;
  g.down(1, live.x + 10, live.y + 10, 'mouse');
  g.up(1, 'mouse');
  assert.equal(m.pinned, true);

  g.down(1, 400, 200, 'mouse', true); // shift-drag = lens
  g.move(1, 200, 200, 'mouse');
  g.up(1, 'mouse');
  assert.ok(m.lens && m.lens.end > m.lens.from);
  assert.ok(buildOverlay(m).hits.some((h) => h.id === 'lensClose'));
});

test('compare series: rebased to the main series at the left edge, any pan or timeframe', () => {
  const m = model(600, { elastic: false });
  m.setCompare('OTHER', bars(600).map((b) => ({ ...b, open: b.open * 3, high: b.high * 3, low: b.low * 3, close: b.close * 3 })));
  const { from, to } = m.visible();
  const c = m.compareRebased()!;
  assert.equal(c.vals.length, to - from + 1);
  assert.ok(Math.abs(c.vals[0] - m.view.close[from]) < 1e-9, 'starts on the main series');
  assert.ok(Math.abs(c.pct - (m.view.close[to] / m.view.close[from] - 1) * 100) < 1e-9, 'a 3x copy has the same % move');
  m.setTimeframe('5m');
  assert.ok(Math.abs(m.compareRebased()!.vals[0] - m.view.close[m.visible().from]) < 1e-9);
  m.updateCompare({ time: T0 + 599 * M + 5, price: 9000 });
  assert.ok(m.price.max > 2000, 'autoscale makes room for the compare line');
  m.clearCompare();
  assert.equal(m.compareRebased(), null);
});

test('soak: a week of ticks with maxBars stays bounded and stays correct', () => {
  const m = new ChartModel({ maxBars: 2000 }, env);
  m.setSize(800, 400, 2);
  m.setHistory(bars(100));
  let p = 100;
  const t0 = T0 + 100 * M;
  for (let i = 0; i < 600_000; i++) {
    p += Math.sin(i * 0.001) * 0.01;
    m.update({ time: t0 + i * 1000, price: p, size: 1, id: i });
    if (i % 5 === 0) m.update({ time: t0 + i * 1000, price: p, size: 1, id: i }); // duplicate
  }
  const s = m.stats();
  assert.ok(s.bars <= 2500, `${s.bars} bars kept`);
  assert.equal(s.rows, s.bars);
  assert.equal(s.duplicates, 120_000);
  assert.equal(s.applied, 600_000);
  assert.equal(m.series.store.close[s.bars - 1], p);
  assert.equal(m.pinned, true);
});

test('motion: animations are driven only by step(dt), and always settle', () => {
  const m = model(6000, { motion: true });
  m.pan(3000);
  for (let i = 0; i < 12; i++) m.zoomAt(400, 0.9); // crosses 1m -> 5m
  assert.equal(m.tf.label, '5m');
  assert.ok(m.ghost, 'old candles are kept for the cross-fade');
  assert.ok(buildBase(m).some((c) => c.t === 'push'));
  m.update({ time: T0 + 6000 * M, price: 9999 });
  assert.ok(m.pulse);
  m.goLive();
  assert.equal(m.animating, true);
  let frames = 0;
  while (m.animating && frames++ < 400) m.step(16);
  assert.ok(frames < 120, `settled in ${frames} frames`);
  assert.equal(m.ghost, null);
  assert.equal(m.pulse, null);
  assert.equal(m.right, m.view.n - 0.5 + m.rightPad / m.spacing, 'glide ends exactly on the live edge');
  const shown = { ...m.price };
  m.fitPrice(true);
  while (m.animating) m.step(16);
  assert.ok(Math.abs(m.price.min - shown.min) < 1e-9 && Math.abs(m.price.max - shown.max) < 1e-9, 'eased scale lands on the exact fit');
});
