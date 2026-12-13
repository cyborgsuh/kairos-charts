// A separate, strict TypeScript project that consumes only the built package
// (dist/kairos.js + dist/kairos.d.ts). `npm run typecheck` compiles it, so the published
// types are proven usable without any special compiler flags.
import { createChart, FLAG, type Bar, type Chart, type ChartOptions, type LensStats, type Tick } from '../../dist/kairos.js';

const options: ChartOptions = { symbol: 'BTC-USD', timeframes: ['1m', '5m', '1h'], elastic: true, ema: [20] };
const chart: Chart = createChart(document.body, options);

const bars: Bar[] = [{ time: 0, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 }];
const tick: Tick = { time: 60_000, price: 1.6, size: 1, id: 'a' };
chart.setHistory(bars, { asOf: 59_999 });
chart.update(tick);
chart.update([tick, { time: 120_000, open: 1.6, high: 1.7, low: 1.5, close: 1.6, seq: 2 }]);
chart.setCompare('ETH-USD', bars);
chart.updateCompare(tick);

const off: () => void = chart.on('crosshair', (bar) => {
  if (bar && bar.flags & FLAG.BACKFILL) console.log('backfilled bar', bar.time);
});
chart.on('needHistory', ({ before }) => chart.mergeHistory(bars.filter((b) => b.time < before)));
chart.on('lens', (stats: LensStats | null) => console.log(stats?.vwap));
// @ts-expect-error unknown events are a compile error
chart.on('nope', () => {});
// @ts-expect-error so are unknown scale modes
chart.setOptions({ scale: 'cubic' });

const frameMs: number = chart.stats().frameMs;
console.log(chart.state().timeframe, frameMs);
off();
chart.destroy();
