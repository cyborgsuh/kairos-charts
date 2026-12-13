# Kairos

A real-time financial charting engine written from scratch. No charting library, no framework, no runtime dependencies. About 17 kB gzipped.

```
npm install
npm run demo        # builds, then serves http://localhost:5173 (static files + REST history + WebSocket feeds)
npm test            # 22 tests, plain Node, no DOM (includes a 600,000-tick soak)
npm run typecheck   # src/core with NO DOM lib, the whole project, then a separate strict TS project against the built .d.ts
```

Put `TWELVE_DATA_API_KEY=...` in `.env` (gitignored) and the demo defaults to **real market data from Twelve Data**. Without a key it falls back to the built-in simulator.

The demo has Theme and Modes controls at the top (see "Themes and modes" below), a **Feed lab** (duplicate bursts, shuffled delivery, late revisions, silent stalls, dropped sockets, punched holes, backfill) and a **Lifecycle** button that mounts and destroys 100 charts and counts what is left behind.

## Integrating it

```js
const chart = Kairos.createChart(el, { symbol: 'BTC-USD' });   // or: import { createChart } from './dist/kairos.js'

chart.setHistory(bars, { asOf });        // snapshot: [{ time, open, high, low, close, volume }]
chart.update({ time, price, size, id }); // live tick ... or a bar: { time, open, high, low, close, volume, seq }
chart.mergeHistory(bars, { asOf });      // reconnect backfill, gap repair, older-history paging
chart.on('needHistory', ({ before }) => /* fetch older bars, then mergeHistory */);

chart.setTimeframe('15m');  chart.setElastic(true);
chart.setOptions({ type: 'line', scale: 'log', theme: 'light', ema: [20, 50], motion: false, colors: { up: '#0a0' } });
chart.setCompare('ETH-USD', bars, { asOf });  chart.updateCompare(tick);  chart.clearCompare();   // second series
chart.setFeedStatus('reconnecting');     // transport state; staleness is detected on its own
chart.setLens(from, 'live');  chart.lens();   // range statistics as data
chart.state();  chart.stats();           // view state and feed counters, for a test harness
chart.resize();                          // automatic via ResizeObserver; call it to force
chart.flush();                           // paint now, not next frame (snapshots, view transitions, tests)
chart.destroy();
```

`examples/vanilla.html` is the whole thing in one script tag. `examples/ts-consumer/` is a strict TypeScript project that imports only the built package (`dist/kairos.js` + `dist/kairos.d.ts`) with no special compiler flags; `npm run typecheck` compiles it. Constructor options also include `maxBars` (evict oldest bars), `legend`, `font`, `compact`, `pageScroll`. Times are epoch milliseconds. `baseInterval` (default `1m`) is the resolution you feed; every timeframe is aggregated from it inside the chart, so switching never refetches.

## Architecture

```
src/core/   pure TypeScript, compiled without the DOM lib (tsconfig.core.json proves it)
  store.ts     columnar typed arrays (Float64Array per field)
  series.ts    update rules: duplicates, late events, watermarks, reconnect merges
  view.ts      aggregation to the active timeframe; gaps made explicit; index <-> time
  scale.ts     tick, price and time-label math; formatting (no Intl)
  model.ts     chart state + actions (pan, zoom, fit, crosshair, lens, elastic timeframe)
  lens.ts      range statistics and volume profile
  gestures.ts  pointer streams -> actions (pan, pinch, long-press scrub, axis drags)
  scene.ts     model -> display list: rect batches, line batches, polylines, text
src/web/    the only DOM in the library
  painter.ts   display list -> Canvas2D (about 90 lines)
  chart.ts     canvases, listeners, ResizeObserver, render-on-demand frame, destroy()
```

Data flows one way: `events -> Series -> ViewSeries -> ChartModel -> display list -> painter`. The core never draws; it emits plain data. The host injects exactly two things: a clock and a text measurer.

**Porting to Flutter** means rewriting `src/web/` only: `painter.ts` becomes a `CustomPainter` switching over the same nine commands, `chart.ts` becomes a widget forwarding `Listener` pointer events into `Gestures` and calling `model.step(dt)` from a `Ticker`. Typed arrays map to `Float64List`. Candle geometry is already computed on the device-pixel grid inside the core (it takes `dpr` as an input), so crispness is not a canvas trick that gets lost in translation.

## Update rules

All of them live in `src/core/series.ts`, and each has a test.

| Situation | What happens |
|---|---|
| Duplicate tick (same `id`; or same time+price+size when there is no id) | Dropped, counted |
| Tick at or before the snapshot's `asOf` | Dropped: it is already inside a history bar |
| Out-of-order tick inside the forming bar | Merged. High, low and volume update; close only moves forward in time |
| Late tick for a closed bar | Merged into that bar; bar flagged *corrected* |
| Late tick for a bar that never existed | Bar inserted in order; flagged *late* |
| Bar event | Replaces the bar. Older revisions lose by `seq`, or by volume (volume only grows inside a bar) when there is no `seq` |
| Snapshot after a reconnect | Authoritative up to `asOf`. A bar holding ticks newer than `asOf` keeps its newer close and extremes |
| Missing intervals, up to 120 slots | Kept to scale as a red "no data" band. The chart never joins candles across a hole |
| Missing intervals, longer | Collapsed into a dashed seam labelled with the skipped duration |
| Feed silent for 5 s while "live" | Badge turns STALE with a seconds counter; the price tag greys out |

A view that is following live keeps following. A view that has been panned away stays on the same bars when data is appended, inserted before it, or backfilled; a randomised test checks that incremental re-aggregation always equals a full rebuild.

## What I built, and why

I looked at where people get stuck with existing tools before choosing features. Sources are linked; where I could not confirm something, it says so.

**Table stakes, done properly.** Candles, line, area, volume, EMA, a compare series (a second instrument drawn as relative performance, rebased at the left edge of whatever you are looking at), linear/log/percent scales, crosshair, last-price tag with bar-close countdown, visible high/low labels, pan, wheel and pinch zoom, axis drags, kinetic scroll on touch, keyboard, light and dark.

**1. Elastic timeframe.** Zoom out and the chart steps 1m, 5m, 15m, 1h and onward instead of squashing candles into a smear; zoom in and it steps back, with the moment under the cursor held in place. In Lightweight Charts I found no aggregation API: the app refetches or aggregates and calls `setData` ([discussion](https://github.com/tradingview/lightweight-charts/discussions/1256)). I found no evidence TradingView changes interval on zoom (unverified, absence of evidence). Highcharts Stock does have `dataGrouping`, but it groups by pixel width into arbitrary units and regroups only the visible range, so values shift as you pan ([docs](https://www.highcharts.com/docs/stock/data-grouping)). Kairos steps through the timeframes a trader would pick by hand, aggregates all the data, and uses hysteresis so the threshold never flaps. Picking a timeframe manually turns it off: the user made a choice.

**2. Range lens.** Shift-drag (or the lens tool on touch) across any stretch and get, in place: change, duration, high, low, volume, VWAP, maximum drawdown, and a volume profile with its point of control. TradingView's measure tool reports price change, percent, bars and time ([TradingView post](https://www.tradingview.com/chart/CL1!/p9BePUhq-Quickly-Measure-Time-Change-Hold-Shift-Click-the-Chart/)); volume profiles are a separate indicator family that is not on the free plan ([pricing](https://www.tradingview.com/pricing/)). The lens is stored as a time range and computed from base-resolution bars, so its numbers are identical at every timeframe. End it on the newest bar and it stays live: "what happened since that candle" keeps updating.

**3. Integrity layer.** A 3px ribbon under the candles shows the provenance of every slot (no data, backfilled, corrected late), hovering a bar says why, and the header badge says LIVE, STALE, RECONNECTING or OFFLINE. Lightweight Charts throws `Cannot update oldest data` on a late update ([#592](https://github.com/tradingview/lightweight-charts/issues/592)), asserts on duplicate timestamps ([#1700](https://github.com/tradingview/lightweight-charts/issues/1700)), and shows a gap only if the app inserts whitespace items itself ([docs](https://tradingview.github.io/lightweight-charts/docs/api/interfaces/WhitespaceData)). I found no gap or late-correction indicator in TradingView (unverified). A chart that silently repaints history is a chart you cannot trust, so Kairos absorbs the bad input and tells the user it did.

**Motion that lives in the engine.** With `motion` on (default, off under reduced-motion): the old timeframe's candles cross-fade into the new ones when a zoom steps the timeframe, the price scale eases to its new fit, each tick pulses at the price, and "Live" glides back to the edge. All of it is advanced by `model.step(dt)` in the core and emitted as display-list commands, so it is deterministic (tested) and ports with everything else.

**Demo shell.** I studied finance apps' chart screens on Mobbin (Trust Wallet, Rainbow, TradingView, Wealthsimple, Gemini and others). Three things came from that: the timeframe row sits directly under the chart, the scrub readout goes into the header price and not into a tooltip covering candles, and the visible high and low are labelled where they happened.

## Decisions, including the ones that did not survive

- **Index-based time axis with explicit gaps.** A linear time axis wastes space on closures and makes candles overlap on irregular data ([ECharts #18675](https://github.com/apache/echarts/issues/18675)); a pure index axis hides outages. Kairos uses an index axis and materialises short gaps as empty slots, so the math stays linear and the hole stays visible.
- **Display list between model and canvas.** Costs a few arrays per frame. Buys a core that runs in Node and a port that only rewrites the painter. At one event per second the allocation is irrelevant; if it ever mattered, the batches would be pooled.
- **Two canvases.** Crosshair, legend and countdown repaint without touching candles.
- **Render on demand.** No permanent animation loop. One frame per change, plus a single 1 Hz timer for the countdown and staleness.
- **Autoscale: exact on user input, hysteresis on live ticks.** The same view always produces the same scale (tested), and the axis does not twitch every second. The axis width only grows, so a new digit never shoves the plot sideways (tested).
- **Monospaced labels.** Stable widths mean no jitter, and text measurement is one cached number.
- **Rejected: kinetic scrolling for the mouse.** First version flung the view on any fast mouse release and threw it to the start of history. It is a touch idiom, so it is touch-only now.
- **Rejected: letting the view scroll until two bars remain.** It produced an almost empty plot. Bars now always cover at least 30% of the width.
- **Rejected: storing the lens as row times.** Switching timeframe silently widened the range and changed the numbers; a test caught it. It is a half-open time range now.
- **Rejected: the full OHLC legend on phones.** It wrapped to three lines over the candles. Narrow screens show close and change until a bar is inspected.
- **Left out on purpose:** drawing tools, multi-pane indicators, compare overlays, month and year timeframes, exchange session calendars, bar replay. Each is real work to do well, and none helps the judged core. A half-built drawing toolbar would cost more trust than it earns.

## Data sources in the demo

| Source | What it is | When to use it |
|---|---|---|
| **Twelve Data** (default with a key) | Real crypto prices (Binance-sourced): 3 days of 1-minute bars from `time_series`, live ticks from their WebSocket price stream | The real demo |
| Simulated | Deterministic generated prices (`demo/sim.mjs`), served over a real WebSocket + REST | Offline, or to show that history and live ticks agree to the trade |
| Binance | Public Binance klines and trade stream, straight from the browser | A second real feed with volume |

The Twelve Data key never reaches the browser. History is cached server-side (a closed 1-minute bar never changes, so each is fetched once; the newest minute is reused for 15 s), each client is limited to 120 history calls a minute, and provider errors reach the browser only as a generic message. On Netlify, which has no WebSocket hosting, live prices are polled from `/api/quote` every 2 s (cached 2 s per function instance) instead of streamed.

The Twelve Data key never reaches the browser. `demo/twelve.mjs` runs inside the demo server, which proxies `/api/history?source=twelve` and `/feed?source=twelve`, holds one upstream socket for every viewer (opened with the first, closed with the last), sends the heartbeat, reconnects with backoff, and passes the transport state through so the chart's badge reflects the real upstream.

Two things about Twelve Data's feed that the chart had to handle:
- Price events carry coarse timestamps (in testing, the start of the current minute) and no trade id, and many share one stamp. The server stamps each with its own sequence id, so de-duplication stays exact without merging two real trades at the same price.
- Their 1-minute crypto bars have no volume. The volume pane hides itself, and the range lens builds its profile from time-at-price and says so.

Scale proof, `examples/vanilla.html` and the Feed lab's "late revisions" button use generated or deliberately altered data in every mode; that is their job.

## Themes and modes

One engine, three presentations. Every theme is built only from public options (`colors`, `font`, `type`, `volume`, `legend`), which is the point: an integrator can restyle the chart completely without touching internals. Modes toggle independently. The setup lives in the URL (`?skin=calm&motion=1&cine=1&scale=0`), so a link reproduces it.

| Theme | What it is |
|---|---|
| Pro terminal | Dense, monospaced, dark first. Candles, volume, full legend. |
| Calm fintech | Light first, sans numerals, one ink-coloured area line, large price, controls demoted below the chart. |
| Instrument panel | Feed health is the hero: a rail with state, events per second, tick latency, arrival-gap strip and correction counters. |

| Mode | What it is |
|---|---|
| Living chart | The engine motion described above. |
| Cinematic | Demo page only: a watchlist tile's sparkline grows into the main chart (View Transitions), header digits roll, and "Break-it tour" runs five feed failures with captions. |
| Scale proof | A second chart loads 1,000,000 bars (218 ms to ingest on the dev laptop, frames under 1 ms), takes a 500 ticks/s burst, sweeps zoom through the real wheel handler, and a wall of 12 live charts mounts beside it. |

## Limits I know about

- Without `asOf`, ticks landing in the snapshot's forming bar can double-count volume in that one bar. Pass `asOf`, or send bar events.
- No-id de-duplication treats two genuinely identical trades in the same millisecond as one. Only volume is affected. Send ids to make it exact.
- Timeframe buckets are epoch-aligned in UTC (weeks start Monday). Exchange-local sessions are not modelled.
- The volume profile spreads each base bar's volume evenly across its range. It is an approximation, and falls back to time-at-price when the feed has no volume.
- Bars stay in memory (about 80 bytes each) unless `maxBars` is set, which evicts the oldest; evicted history comes back through `needHistory`.
- Touch was verified with synthetic pointer events in a 390px frame and with unit tests, not on a physical phone. Open the demo from a phone on the same network to check it for real.
- The compare series is one overlay, drawn as relative performance on the main price axis. It is not a general multi-series, multi-axis system.
- The tile-to-chart morph needs the View Transitions API; browsers without it get an instant swap.
- Every Feed lab button ran in Chrome on the dev machine against both the simulator and the live Twelve Data feed; the Binance source was also exercised. The Flutter port is a design claim: nothing has been ported.

## Data hygiene

Raw series live in typed arrays inside the chart's closure. Nothing is attached to `window`, nothing is written into DOM attributes, the returned handle is a frozen object of methods, and the demo page keeps no copy of the bars. Each frame touches only the visible rows; at full zoom-out 200,000 bars collapse to one column per device pixel (tested). The one real secret, the Twelve Data API key, lives only in the server process; nothing the page loads contains it. None of the rest is secrecy: whatever the browser can draw, its user can read in the network tab or by wrapping `WebSocket`. Entitlements, delayed-data rules and rate limits have to be enforced by the server.
