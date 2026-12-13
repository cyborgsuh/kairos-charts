// Demo controller, plain JS on purpose: it only touches the public API of dist/kairos.js.
import { createChart } from '../dist/kairos.js';
import { SYMBOLS, history as simHistory, stream as simStream } from './sim.mjs';

// ---- instrumentation for the lifecycle test (demo-only; installed before any chart exists) ----
const live = { listeners: 0, intervals: new Set(), observers: 0, frames: new Set() };
{
  const add = EventTarget.prototype.addEventListener;
  const rem = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.addEventListener = function (t, fn, o) {
    live.listeners++;
    if (o && typeof o === 'object' && o.signal) add.call(o.signal, 'abort', () => live.listeners--, { once: true });
    return add.call(this, t, fn, o);
  };
  EventTarget.prototype.removeEventListener = function (t, fn, o) {
    live.listeners--;
    return rem.call(this, t, fn, o);
  };
  const si = window.setInterval, ci = window.clearInterval, raf = window.requestAnimationFrame, caf = window.cancelAnimationFrame;
  window.setInterval = (...a) => { const id = si(...a); live.intervals.add(id); return id; };
  window.clearInterval = (id) => { live.intervals.delete(id); ci(id); };
  window.requestAnimationFrame = (fn) => { const id = raf((ts) => { live.frames.delete(id); fn(ts); }); live.frames.add(id); return id; };
  window.cancelAnimationFrame = (id) => { live.frames.delete(id); caf(id); };
  const RO = window.ResizeObserver;
  window.ResizeObserver = class extends RO {
    constructor(cb) { super(cb); live.observers++; }
    disconnect() { live.observers--; super.disconnect(); }
  };
}

const $ = (s) => document.querySelector(s);
const MIN = 60_000, DAY = 864e5;
const syms = Object.keys(SYMBOLS);
const TFS = ['1m', '5m', '15m', '1h', '4h', '1D'];
const fmt = (p, sym) => p.toLocaleString('en-US', { minimumFractionDigits: SYMBOLS[sym].dec, maximumFractionDigits: SYMBOLS[sym].dec });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

// ---- themes x modes: one engine, three presentations, three toggles; kept in the URL so a setup is shareable ----
const q = new URLSearchParams(location.search);
const skin = ['terminal', 'calm', 'instrument'].includes(q.get('skin')) ? q.get('skin') : 'terminal';
const od = { motion: q.get('motion') !== '0', cine: q.get('cine') !== '0', scale: q.get('scale') !== '0' };
const SANS = '-apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif';
const SKINS = {
  terminal: { theme: 'dark', type: 'candles', volume: true, colors: { dark: {}, light: {} } },
  calm: {
    theme: 'light', type: 'area', volume: false, font: SANS, legend: false,
    colors: {
      light: { bg: '#ffffff', line: '#16181d', area: ['rgba(22,24,29,0.10)', 'rgba(22,24,29,0)'], grid: 'rgba(0,0,0,0.035)', border: 'rgba(0,0,0,0)', dim: '#5f6570' },
      dark: { bg: '#151719', line: '#f2f3f5', area: ['rgba(242,243,245,0.12)', 'rgba(242,243,245,0)'], grid: 'rgba(255,255,255,0.035)', border: 'rgba(0,0,0,0)' },
    },
  },
  instrument: {
    theme: 'dark', type: 'candles', volume: true,
    colors: {
      dark: { bg: '#0e0f11', text: '#e9e7df', dim: '#96958c', up: '#a8e07a', down: '#ff6b5e', volUp: 'rgba(168,224,122,0.24)', volDown: 'rgba(255,107,94,0.24)', line: '#ffab3d', area: ['rgba(255,171,61,0.26)', 'rgba(255,171,61,0)'], warn: '#ffab3d', lens: 'rgba(255,171,61,0.08)', lensEdge: 'rgba(255,171,61,0.75)', profile: 'rgba(255,171,61,0.28)', poc: '#e9e7df', onColor: '#0a0b0c', card: 'rgba(20,21,23,0.95)' },
      light: { bg: '#f7f6f2', up: '#2f7a12', down: '#c2321f', volUp: 'rgba(47,122,18,0.22)', volDown: 'rgba(194,50,31,0.22)', line: '#a85a00', warn: '#a85a00', lens: 'rgba(168,90,0,0.07)', lensEdge: 'rgba(168,90,0,0.7)', profile: 'rgba(168,90,0,0.25)', card: 'rgba(247,246,242,0.96)' },
    },
  },
};
const S = SKINS[skin];
document.documentElement.dataset.skin = skin;
let theme = S.theme;
const look = () => ({ theme, colors: S.colors[theme], font: S.font, legend: S.legend });
const applyOd = () => {
  const root = document.documentElement.dataset;
  root.theme = theme;
  root.scale = od.scale ? '1' : '0';
  root.cine = od.cine ? '1' : '0';
  for (const b of document.querySelectorAll('#pick [data-od]')) {
    b.classList.toggle('on', od[b.dataset.od]);
    b.setAttribute('aria-pressed', String(od[b.dataset.od]));
  }
  for (const b of document.querySelectorAll('#pick [data-skin]')) b.classList.toggle('on', b.dataset.skin === skin);
};
const url = (over = {}) => {
  const p = new URLSearchParams({ skin, motion: +od.motion, cine: +od.cine, scale: +od.scale, ...over });
  return location.pathname + '?' + p;
};

// ---- feeds: same shape for the local simulator and a real exchange ----
function simFeed(onTick, onStatus) {
  let ws = null, stop = null, wanted = false, retry = 0, timer = 0, everOpen = false;
  let local = location.protocol === 'file:';
  const open = () => {
    if (!wanted) return;
    if (local) { stop = simStream(onTick); return onStatus('live', true); }
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/feed`);
    ws.onopen = () => { everOpen = true; retry = 0; onStatus('live', true); };
    ws.onmessage = (e) => { const { s, ...tick } = JSON.parse(e.data); onTick(s, tick); };
    ws.onclose = () => {
      ws = null;
      if (!wanted) return;
      if (!everOpen) { local = true; return open(); } // static hosting: run the simulator in-page
      onStatus('reconnecting');
      timer = setTimeout(open, Math.min(8000, 500 * 2 ** retry++));
    };
  };
  return {
    span: 4 * DAY,
    connect() { wanted = true; open(); },
    disconnect() { wanted = false; clearTimeout(timer); if (ws) { ws.onclose = null; ws.close(); ws = null; } stop?.(); stop = null; },
    async history(sym, from, to) {
      if (local) return simHistory(sym, from, to);
      try {
        const r = await fetch(`/api/history?symbol=${sym}&from=${Math.floor(from)}&to=${Math.floor(to)}`);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return await r.json();
      } catch {
        local = true; // pure static host: generate the same deterministic history in the page
        return simHistory(sym, from, to);
      }
    },
  };
}

// Real market data through our own server, which holds the Twelve Data key. Streams over our
// WebSocket when the host has one (local demo server); on static hosts with serverless functions
// only (Netlify) it polls /api/quote every 2 s instead, and says so in the log.
function twelveFeed(onTick, onStatus) {
  let ws = null, wanted = false, retry = 0, timer = 0, everOpen = false, poll = 0, polling = false, failures = 0;
  const startPolling = () => {
    polling = true;
    log('this host has no WebSocket server: polling Twelve Data prices every 2 s');
    const once = async () => {
      try {
        const r = await fetch('/api/quote');
        const j = await r.json();
        if (!r.ok) throw new Error(j.error);
        if (failures) onStatus('live', false);
        failures = 0;
        onStatus('live');
        for (const [s, price] of Object.entries(j.prices)) onTick(s, { time: j.t, price, id: 'q' + j.t + s });
      } catch {
        if (++failures === 2) onStatus('reconnecting');
      }
    };
    once();
    poll = setInterval(once, 2000);
  };
  const open = () => {
    if (!wanted) return;
    if (polling) return startPolling();
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/feed?source=twelve`);
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.status) onStatus(m.status, m.status === 'live');
      else { const { s, ...tick } = m; onTick(s, tick); }
    };
    ws.onopen = () => { everOpen = true; retry = 0; };
    ws.onclose = () => {
      ws = null;
      if (!wanted) return;
      if (!everOpen) return startPolling();
      onStatus(retry > 3 ? 'offline' : 'reconnecting');
      timer = setTimeout(open, Math.min(8000, 500 * 2 ** retry++));
    };
  };
  return {
    span: 3 * DAY, // 4,320 one-minute bars: one upstream call (the API caps a call at 5,000)
    minuteStamps: true,
    connect() { wanted = true; open(); },
    disconnect() { wanted = false; clearTimeout(timer); clearInterval(poll); if (ws) { ws.onclose = null; ws.close(); ws = null; } },
    async history(sym, from, to) {
      const r = await fetch(`/api/history?source=twelve&symbol=${sym}&from=${Math.floor(from)}&to=${Math.floor(to)}`);
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
      return j;
    },
  };
}

function binanceFeed(onTick, onStatus) {
  const pair = (s) => s.replace('-USD', 'USDT');
  const back = Object.fromEntries(syms.map((s) => [pair(s), s]));
  let ws = null, wanted = false, retry = 0, timer = 0;
  const open = () => {
    if (!wanted) return;
    ws = new WebSocket('wss://stream.binance.com:9443/stream?streams=' + syms.map((s) => pair(s).toLowerCase() + '@trade').join('/'));
    ws.onopen = () => { retry = 0; onStatus('live', true); };
    ws.onmessage = (e) => { const d = JSON.parse(e.data).data; onTick(back[d.s], { time: d.T, price: +d.p, size: +d.q, id: d.s + d.t }); };
    ws.onclose = () => { ws = null; if (!wanted) return; onStatus(retry > 3 ? 'offline' : 'reconnecting'); timer = setTimeout(open, Math.min(8000, 500 * 2 ** retry++)); };
  };
  return {
    span: 2 * DAY,
    connect() { wanted = true; open(); },
    disconnect() { wanted = false; clearTimeout(timer); if (ws) { ws.onclose = null; ws.close(); ws = null; } },
    async history(sym, from, to) {
      const chunks = [];
      for (let t = Math.floor(from / MIN) * MIN; t <= to; t += 1000 * MIN) chunks.push(t);
      const parts = await Promise.all(chunks.map(async (t) => {
        const r = await fetch(`https://api.binance.com/api/v3/klines?symbol=${pair(sym)}&interval=1m&limit=1000&startTime=${t}&endTime=${Math.min(to, t + 1000 * MIN - 1)}`);
        if (!r.ok) throw new Error('Binance HTTP ' + r.status);
        return (await r.json()).map((k) => ({ time: k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] }));
      }));
      return { bars: parts.flat() }; // no asOf from this API: the forming bar may double-count a few trades
    },
  };
}

// ---- state (view state only: the bars themselves stay inside the charts) ----
let scrub = null;
let current = syms[0], feed = null, main = null, token = 0, paging = false, hole = null, oldest = Infinity, cmpSym = null;
const sparks = {}, lastTick = {}, ref = {};
const chaos = { shuffleUntil: 0, stallUntil: 0, recent: [] };
const arrivals = []; // instrument rail: [arrivedAt, latencyMs] for the current symbol
let wall = [], stress = null;
const everyChart = () => [main, ...syms.map((s) => sparks[s].chart), ...wall.map((w) => w.chart), ...(stress ? [stress] : [])];

function log(msg, el = $('#log')) {
  const d = document.createElement('div');
  d.textContent = new Date().toLocaleTimeString() + '  ' + msg;
  el.prepend(d);
  while (el.children.length > 5) el.lastChild.remove();
  if (el.id === 'log') $('#r-log').replaceChildren(...[...el.children].map((n) => n.cloneNode(true)));
}

// Header price: each digit that changes rolls in from the direction the price moved (cinematic mode only).
function roll(el, text, up) {
  if (el._t === text) return;
  const old = el._t || '';
  el._t = text;
  if (el.children.length !== text.length) el.replaceChildren(...[...text].map((c) => Object.assign(document.createElement('span'), { textContent: c })));
  [...text].forEach((c, i) => {
    const sp = el.children[i];
    if (sp.textContent === c && old[i] === c) return;
    sp.textContent = c;
    if (od.cine && !reduced && old.length === text.length)
      sp.animate([{ transform: `translateY(${up ? 45 : -45}%)`, opacity: 0.15 }, { transform: 'none', opacity: 1 }], { duration: 280, easing: 'cubic-bezier(.16,1,.3,1)' });
  });
}

// ---- header + watchlist, repainted at most once per frame ----
let paintQueued = false, shownPx = NaN;
function paintQuotes() {
  paintQueued = false;
  for (const s of syms) {
    const t = lastTick[s];
    if (!t) continue;
    const pct = ref[s] ? (t.price / ref[s] - 1) * 100 : 0;
    const cls = pct >= 0 ? 'up' : 'down';
    const txt = (pct >= 0 ? '+' : '') + pct.toFixed(2) + '%';
    const tile = sparks[s].tile;
    tile.querySelector('.p').textContent = fmt(t.price, s);
    const c = tile.querySelector('.c');
    c.textContent = txt;
    c.className = 'c ' + cls;
    if (s === current && !scrub) {
      $('#sym').textContent = s;
      roll($('#px'), fmt(t.price, s), t.price >= shownPx);
      shownPx = t.price;
      $('#chg').textContent = skin === 'calm' ? `${pct >= 0 ? '↑' : '↓'} ${Math.abs(pct).toFixed(2)}% past 24 hours` : txt + ' 24h';
      $('#chg').className = 'pill ' + cls;
    }
  }
}

function route(sym, tick) {
  if (!lastTick[sym] || tick.time >= lastTick[sym].time) lastTick[sym] = tick;
  sparks[sym].chart.update(tick);
  for (const w of wall) if (w.sym === sym) w.chart.update(tick);
  if (sym === cmpSym) main.updateCompare(tick);
  if (sym === current) {
    main.update(tick);
    arrivals.push([Date.now(), Date.now() - tick.time]);
    if (arrivals.length > 200) arrivals.shift();
  }
  if (!paintQueued) { paintQueued = true; requestAnimationFrame(paintQuotes); }
}

function deliver(sym, tick) {
  const now = Date.now();
  chaos.recent.push([sym, tick]);
  if (chaos.recent.length > 60) chaos.recent.shift();
  if (now < chaos.stallUntil) return;
  if (now < chaos.shuffleUntil) return void setTimeout(route, Math.random() * 5000, sym, tick);
  route(sym, tick);
}

async function backfill() {
  const now = Date.now();
  for (const s of syms) {
    const since = (lastTick[s]?.time || now) - 3 * MIN; // time 0 = price seeded from history, no tick seen yet
    const { bars, asOf } = await feed.history(s, since, now);
    sparks[s].chart.mergeHistory(bars, { asOf });
    for (const w of wall) if (w.sym === s) w.chart.mergeHistory(bars, { asOf });
    if (s === current) {
      const before = main.stats().backfilled;
      main.mergeHistory(bars, { asOf });
      log(`reconnected: merged ${bars.length} snapshot bars, ${main.stats().backfilled - before} changed`);
    }
  }
}

function onStatus(status, connected) {
  for (const c of everyChart()) if (c !== stress) c.setFeedStatus(status);
  if (connected && lastTick[current]) backfill().catch((e) => log('backfill failed: ' + e.message));
}

async function loadSymbol(sym, animate = false) {
  const my = ++token;
  const now = Date.now();
  const { bars, asOf } = await feed.history(sym, now - feed.span, now);
  if (my !== token) return;
  const apply = () => {
    current = sym;
    hole = null;
    cmpSym = null;
    arrivals.length = 0;
    shownPx = NaN;
    $('#cmp').classList.remove('on');
    for (const s of syms) sparks[s].tile.classList.toggle('on', s === sym);
    oldest = bars.length ? bars[0].time : now;
    main.clearCompare();
    main.setOptions({ symbol: sym });
    main.setHistory(bars, { asOf });
    paintQuotes();
  };
  // Cinematic: the tile's sparkline grows into the main chart (shared-element view transition).
  if (animate && od.cine && !reduced && document.startViewTransition) {
    const from = sparks[sym].tile.querySelector('.spark');
    from.style.viewTransitionName = 'hero';
    const vt = document.startViewTransition(() => {
      from.style.viewTransitionName = '';
      $('#chart').style.viewTransitionName = 'hero';
      apply();
      main.flush(); // frames are paused while the transition captures, so paint the new symbol synchronously
    });
    vt.finished.finally(() => ($('#chart').style.viewTransitionName = ''));
  } else apply();
}

async function loadSparks() {
  const now = Date.now();
  await Promise.all(syms.map(async (s) => {
    const { bars, asOf } = await feed.history(s, now - DAY, now);
    if (!bars.length) return;
    ref[s] = bars[0].open;
    if (!lastTick[s]) lastTick[s] = { time: 0, price: bars[bars.length - 1].close };
    sparks[s].chart.setHistory(bars, { asOf });
    sparks[s].chart.fit();
  }));
  paintQuotes();
}

async function start(kind) {
  feed?.disconnect();
  for (const s of syms) delete lastTick[s];
  feed = (kind === 'binance' ? binanceFeed : kind === 'twelve' ? twelveFeed : simFeed)(deliver, onStatus);
  try {
    await Promise.all([loadSparks(), loadSymbol(current)]);
    feed.connect();
  } catch (e) {
    log(`${kind} unavailable (${e.message}); staying on the simulator`);
    if (kind !== 'sim') { pick('#source', 'sim'); start('sim'); }
  }
}

// ---- UI wiring ----
function pick(sel, value) {
  for (const b of $(sel).children) b.classList.toggle('on', b.dataset.v === value);
}
function seg(sel, fn) {
  $(sel).addEventListener('click', (e) => {
    const v = e.target.dataset?.v;
    if (!v) return;
    pick(sel, v);
    fn(v);
  });
}

function build() {
  applyOd();
  for (const s of syms) {
    const tile = document.createElement('button');
    tile.className = 'tile';
    tile.innerHTML = `<div class="s"><span>${s}</span><span class="c"></span></div><div class="p">-</div><div class="spark"></div>`;
    tile.addEventListener('click', () => s !== current && loadSymbol(s, true));
    $('#watch').append(tile);
    sparks[s] = { tile, chart: createChart(tile.querySelector('.spark'), { compact: true, type: 'area', timeframes: ['5m'], timeframe: '5m', elastic: false, ...look() }) };
  }
  $('#tf').innerHTML = `<button data-v="auto" class="on">Auto</button>` + TFS.map((t) => `<button data-v="${t}">${t}</button>`).join('');
  pick('#type', S.type);
  $('#r-strip').innerHTML = '<i></i>'.repeat(40);

  main = createChart($('#chart'), { symbol: current, timeframes: TFS, timeframe: '1m', elastic: true, type: S.type, volume: S.volume, motion: od.motion && !reduced, ...look() });
  const syncTf = ({ timeframe, elastic }) => {
    for (const b of $('#tf').children) b.classList.toggle('on', b.dataset.v === timeframe || (b.dataset.v === 'auto' && elastic));
  };
  main.on('timeframe', syncTf);
  syncTf(main.state());
  main.on('needHistory', async ({ before }) => {
    if (paging || before < Date.now() - 30 * DAY) return;
    paging = true;
    const my = token;
    try {
      const { bars } = await feed.history(current, before - 2 * DAY, before - 1);
      if (my === token && bars.length) { main.mergeHistory(bars); oldest = bars[0].time; }
    } finally { paging = false; }
  });
  // Scrub readout lives in the header (the pattern every finance app in the Mobbin sweep uses), not in a tooltip over the candles.
  main.on('crosshair', (bar) => {
    scrub = bar && bar.close === bar.close ? bar : null;
    if (scrub) {
      $('#sym').textContent = current + ' · ' + new Date(scrub.time).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      roll($('#px'), fmt(scrub.close, current), true);
      const pct = (scrub.close / scrub.open - 1) * 100;
      $('#chg').textContent = (pct >= 0 ? '+' : '') + pct.toFixed(2) + '% bar';
      $('#chg').className = 'pill ' + (pct >= 0 ? 'up' : 'down');
    } else paintQuotes();
  });
  main.on('lens', () => { main.setTool('pan'); $('#lens').classList.remove('on'); });

  $('#tf').addEventListener('click', (e) => {
    const v = e.target.dataset?.v;
    if (v === 'auto') main.setElastic(!main.state().elastic);
    else if (v) main.setTimeframe(v);
  });
  seg('#type', (v) => main.setOptions({ type: v }));
  seg('#scale', (v) => main.setOptions({ scale: v }));
  seg('#source', (v) => start(v));
  $('#lens').addEventListener('click', (e) => main.setTool(e.target.classList.toggle('on') ? 'lens' : 'pan'));
  $('#ema').addEventListener('click', (e) => main.setOptions({ ema: e.target.classList.toggle('on') ? [20, 50] : [] }));
  $('#fit').addEventListener('click', () => main.fit());
  $('#cmp').addEventListener('click', async (e) => {
    if (cmpSym) { cmpSym = null; main.clearCompare(); return void e.target.classList.remove('on'); }
    const other = current === 'BTC-USD' ? 'ETH-USD' : 'BTC-USD';
    const now = Date.now();
    const { bars, asOf } = await feed.history(other, Math.min(oldest, now - feed.span), now);
    main.setCompare(other, bars, { asOf });
    cmpSym = other;
    e.target.classList.add('on');
  });
  $('#theme').addEventListener('click', () => {
    theme = theme === 'dark' ? 'light' : 'dark';
    applyOd();
    for (const c of everyChart()) c.setOptions({ theme, colors: S.colors[theme] });
  });
  $('#pick').addEventListener('click', (e) => {
    const { skin: sk, od: key } = e.target.dataset ?? {};
    if (sk && sk !== skin) location.href = url({ skin: sk }); // fonts are fixed at chart creation, so a theme change reloads
    if (!key) return;
    od[key] = !od[key];
    history.replaceState(null, '', url());
    applyOd();
    if (key === 'motion') main.setOptions({ motion: od.motion && !reduced });
  });

  document.querySelectorAll('[data-chaos]').forEach((b) => b.addEventListener('click', () => chaosAct(b.dataset.chaos).catch((e) => log('failed: ' + e.message))));
  $('#leak').addEventListener('click', leakTest);
  $('#tourbtn').addEventListener('click', tour);
  $('#tour-x').addEventListener('click', () => { tourRun++; $('#tour').classList.remove('on'); });
  $('#s-load').addEventListener('click', loadStress);
  $('#s-burst').addEventListener('click', toggleBurst);
  $('#s-sweep').addEventListener('click', sweep);
  $('#s-wall').addEventListener('click', toggleWall);
  setInterval(paintStats, 500);
}

async function chaosAct(kind) {
  const now = Date.now();
  const before = main.stats();
  const delta = (k) => main.stats()[k] - before[k];
  if (kind === 'dup') {
    const mine = chaos.recent.filter(([s]) => s === current);
    for (let i = 0; i < 3; i++) for (const [s, t] of mine) route(s, t);
    log(`replayed ${mine.length * 3} events: ${delta('duplicates')} dropped as duplicates, ${delta('applied')} applied`);
  } else if (kind === 'shuffle') {
    chaos.shuffleUntil = now + 10_000;
    log('next 10 s of events arrive 0-5 s late, in random order');
  } else if (kind === 'late') {
    const { bars } = await feed.history(current, now - 14 * MIN, now - 4 * MIN);
    const picks = bars.filter((_, i) => i % 3 === 1);
    main.update(picks.map((b) => ({ ...b, high: b.high * 1.0012, ...(b.volume ? { volume: b.volume * 1.6 } : {}) })));
    const p = lastTick[current].price;
    main.update(Array.from({ length: 6 }, (_, i) => ({ time: now - 20_000 - i * 25_000, price: p * (1 + (i % 2 ? 0.0009 : -0.0009)), size: 0.01, id: 'late' + now + i })));
    log(`${picks.length} revised bars + 6 old ticks: ${delta('corrected')} corrections, ${delta('outOfOrder')} out of order, ${delta('stale')} already in snapshot`);
  } else if (kind === 'stall') {
    chaos.stallUntil = now + 9000;
    log('socket stays open but goes silent for 9 s (watch the badge turn STALE)');
  } else if (kind === 'drop') {
    feed.disconnect();
    onStatus('reconnecting');
    log('socket dropped; reconnecting in 8 s, then backfilling from the snapshot API');
    setTimeout(() => feed.connect(), 8000);
  } else if (kind === 'hole15' || kind === 'hole360') {
    const mins = kind === 'hole15' ? 15 : 360;
    const to = Math.floor((now - 25 * MIN) / MIN) * MIN;
    hole = { from: to - mins * MIN, to };
    const { bars, asOf } = await feed.history(current, Math.min(oldest, now - feed.span), now);
    main.setHistory(bars.filter((b) => b.time < hole.from || b.time >= hole.to), { asOf });
    log(mins === 15 ? '15 missing minutes: kept to scale as a red no-data band' : '6 missing hours: collapsed into a labelled seam at 1m, drawn to scale from 5m up');
  } else if (kind === 'repair') {
    if (!hole) return log('nothing to repair: punch a hole first');
    const { bars } = await feed.history(current, hole.from, hole.to - 1);
    main.mergeHistory(bars);
    hole = null;
    log(`backfilled ${delta('backfilled')} bars; the view did not move`);
  }
}

function paintStats() {
  const s = main.stats();
  const st = main.state();
  const cells = [['applied', s.applied], ['duplicates', s.duplicates], ['out of order', s.outOfOrder], ['corrected', s.corrected], ['in snapshot', s.stale], ['backfilled', s.backfilled], ['base bars', s.bars], ['feed', st.health]];
  $('#stats').innerHTML = cells.map(([k, v]) => `<div class="stat"><span>${k}</span><b>${typeof v === 'number' ? v.toLocaleString() : v}</b></div>`).join('');
  $('#meta').textContent = `${st.timeframe}${st.elastic ? ' · auto' : ''} · ${s.rows.toLocaleString()} rows · ${st.following ? 'following live' : 'history'}`;
  if (skin === 'instrument') paintRail(s, st);
  if (stress) paintHud();
}

// ---- instrument panel: feed health as first-class readouts ----
function paintRail(s, st) {
  const now = Date.now();
  const recent = arrivals.filter(([at]) => now - at < 5000);
  const rate = recent.length / 5;
  // Twelve Data's stream stamps prices to the minute, so arrival minus stamp is not latency there.
  const minuteStamps = feed?.minuteStamps;
  const lat = arrivals.length && !minuteStamps ? arrivals[arrivals.length - 1][1] : NaN;
  const el = $('#r-state');
  el.textContent = st.health.toUpperCase();
  el.dataset.s = st.health;
  $('#r-rate').textContent = rate.toFixed(1);
  $('#r-rate-m').style.width = Math.min(100, rate * 50) + '%';
  $('#r-lat').textContent = minuteStamps ? 'n/a' : lat === lat ? Math.round(lat).toLocaleString() + ' ms' : '- ms';
  $('#r-lat').title = minuteStamps ? 'Provider timestamps are per minute, so latency cannot be measured from them' : '';
  $('#r-lat-m').style.width = Math.min(100, (lat || 0) / 30) + '%';
  const gaps = arrivals.slice(-41).map(([at], i, a) => (i ? at - a[i - 1][0] : 0)).slice(1);
  const bars = $('#r-strip').children;
  for (let i = 0; i < 40; i++) {
    const g = gaps[gaps.length - 40 + i] ?? 0;
    bars[i].style.height = Math.max(2, Math.min(46, g / 65)) + 'px';
    bars[i].className = g > 2200 ? 'late' : '';
  }
  $('#r-gap').textContent = gaps.length ? Math.round(gaps[gaps.length - 1]) + ' ms' : '- ms';
  $('#r-counts').innerHTML = [['duplicates dropped', s.duplicates], ['out of order', s.outOfOrder], ['bars corrected', s.corrected], ['bars backfilled', s.backfilled]]
    .map(([k, v]) => `<div><span>${k}</span><b>${v.toLocaleString()}</b></div>`).join('');
}

// ---- cinematic: a guided run through the failure cases, captioned ----
let tourRun = 0;
async function tour() {
  const my = ++tourRun;
  const steps = [
    ['Duplicates', 'The last minute of events is replayed three times. Nothing on the chart moves; only the duplicates counter does.', () => chaosAct('dup'), 4200],
    ['Late data', 'Four closed bars get revised after the fact. They are amended in place and the ribbon marks them amber.', () => chaosAct('late'), 4800],
    ['Missing data', 'Fifteen minutes vanish from history. The hole stays to scale as a red band; candles are never joined across it.', () => chaosAct('hole15'), 5200],
    ['Backfill', 'The missing bars arrive. They slot in, flagged blue, and the view does not jump.', () => chaosAct('repair'), 4800],
    ['Disconnect', 'The socket drops for eight seconds. The badge says so, then the chart reconnects and repairs itself from a snapshot.', () => chaosAct('drop'), 11500],
    ['Done', 'Five failure modes, all absorbed, all visible. The counters below kept score.', null, 4500],
  ];
  main.setTimeframe('1m');
  main.goLive();
  $('#tour').classList.add('on');
  for (let i = 0; i < steps.length && my === tourRun; i++) {
    const [name, text, run, ms] = steps[i];
    $('#tour-n').textContent = `${i + 1}/${steps.length}  ${name}`;
    $('#tour-t').textContent = text;
    await run?.().catch((e) => log('tour step failed: ' + e.message));
    await sleep(ms);
  }
  if (my === tourRun) $('#tour').classList.remove('on');
}

// ---- scale proof ----
let burstTimer = 0, fps = 0, frames = 0, fpsAt = 0, ingestMs = 0, burstCount = 0, stressT = 0, stressP = 100;
function countFrames(ts) {
  frames++;
  if (ts - fpsAt >= 500) { fps = (frames * 1000) / (ts - fpsAt); frames = 0; fpsAt = ts; }
  if (stress) requestAnimationFrame(countFrames);
}

function loadStress() {
  const n = innerWidth < 760 ? 250_000 : 1_000_000;
  const el = $('#s-chart');
  const end = Math.floor(Date.now() / MIN) * MIN;
  let seed = 7, p = 100;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  const bars = new Array(n);
  for (let i = 0; i < n; i++) {
    const open = p;
    p *= 1 + (rnd() - 0.5) * 0.003;
    bars[i] = { time: end - (n - i) * MIN, open, high: Math.max(open, p) * (1 + rnd() * 0.0008), low: Math.min(open, p) * (1 - rnd() * 0.0008), close: p, volume: 1 + rnd() * rnd() * 40 };
  }
  stress?.destroy();
  el.textContent = '';
  el.classList.add('live');
  stress = createChart(el, { symbol: `${(n / 1e6).toFixed(2)}M BARS`, timeframes: [...TFS, '1W'], elastic: true, motion: od.motion && !reduced, ...look() });
  const t0 = performance.now();
  stress.setHistory(bars);
  ingestMs = performance.now() - t0;
  stressT = end;
  stressP = p;
  $('#s-load').textContent = 'Reload';
  $('#s-burst').disabled = $('#s-sweep').disabled = false;
  requestAnimationFrame(countFrames);
  paintHud();
}

function toggleBurst(e) {
  if (burstTimer) { clearInterval(burstTimer); burstTimer = 0; return void (e.target.textContent = 'Burst 500 ticks / s'); }
  e.target.textContent = 'Stop burst';
  burstTimer = setInterval(() => {
    const batch = [];
    for (let i = 0; i < 25; i++) {
      stressT += 2000;
      stressP *= 1 + (Math.random() - 0.5) * 0.0015;
      batch.push({ time: stressT, price: stressP, size: Math.random(), id: 'b' + burstCount++ });
    }
    stress.update(batch);
  }, 50);
}

// Drives the real wheel handler, so this is the same code path as a user's zoom.
function sweep() {
  const target = $('#s-chart').firstChild;
  const r = target.getBoundingClientRect();
  let i = 0;
  const frame = () => {
    target.dispatchEvent(new WheelEvent('wheel', { deltaY: i < 150 ? 70 : -70 * 0.72, clientX: r.left + r.width * 0.6, clientY: r.top + r.height / 2, bubbles: true, cancelable: true }));
    if (++i < 300 && stress) requestAnimationFrame(frame);
  };
  frame();
}

function paintHud() {
  const s = stress.stats();
  const st = stress.state();
  const cells = [['base bars in memory', s.bars.toLocaleString()], ['ingest', ingestMs.toFixed(0) + ' ms'], ['timeframe', st.timeframe + ' · ' + s.rows.toLocaleString() + ' rows'], ['last frame', s.frameMs.toFixed(2) + ' ms'], ['display', fps.toFixed(0) + ' fps' + (burstTimer ? ' · ' + burstCount.toLocaleString() + ' ticks' : '')]];
  $('#s-hud').innerHTML = cells.map(([k, v]) => `<div class="stat"><span>${k}</span><b>${v}</b></div>`).join('');
}

async function toggleWall(e) {
  const grid = $('#s-wall-grid');
  if (wall.length) {
    for (const w of wall) w.chart.destroy();
    wall = [];
    grid.replaceChildren();
    return void (e.target.textContent = 'Mount wall of 12');
  }
  e.target.textContent = 'Unmount wall';
  const now = Date.now();
  for (const tf of ['1m', '5m', '15m']) for (const sym of syms) {
    const cell = document.createElement('div');
    grid.append(cell);
    const chart = createChart(cell, { symbol: sym, timeframes: [tf], timeframe: tf, elastic: false, volume: false, legend: false, pageScroll: true, motion: od.motion && !reduced, ...look() });
    wall.push({ sym, chart });
    feed.history(sym, now - DAY, now).then(({ bars, asOf }) => chart.setHistory(bars, { asOf }));
  }
}

async function leakTest() {
  const out = $('#leaklog');
  const snap = () => ({ listeners: live.listeners, intervals: live.intervals.size, observers: live.observers, canvases: document.querySelectorAll('canvas').length });
  const frame = () => new Promise((r) => requestAnimationFrame(r));
  await frame();
  const a = snap();
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-9999px;width:480px;height:300px';
  document.body.append(host);
  const { bars, asOf } = await feed.history(current, Date.now() - 6 * 36e5, Date.now());
  const t0 = performance.now();
  for (let i = 0; i < 100; i++) {
    const c = createChart(host, { timeframes: TFS });
    c.on('crosshair', () => {});
    c.setHistory(bars, { asOf });
    c.update({ time: Date.now(), price: bars[bars.length - 1].close, size: 1 });
    c.setTimeframe('15m');
    host.firstChild.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, pointerType: 'touch', clientX: 100, clientY: 100, bubbles: true }));
    c.destroy();
    c.update({ time: Date.now(), price: 1 }); // calls after destroy are ignored, not errors
  }
  const ms = performance.now() - t0;
  host.remove();
  await frame();
  await frame();
  const b = snap();
  const d = Object.keys(a).map((k) => `${k} ${b[k] - a[k] >= 0 ? '+' : ''}${b[k] - a[k]}`).join(' · ');
  const clean = Object.keys(a).every((k) => a[k] === b[k]);
  log(`${clean ? 'clean' : 'LEAK'}: ${d}  (100 charts in ${ms.toFixed(0)} ms)`, out);
}

build();
// Real data by default when the server holds a Twelve Data key; the simulator otherwise (static hosting, no key).
fetch('/api/sources')
  .then((r) => r.json())
  .catch(() => ({}))
  .then(({ twelve }) => {
    const kind = q.get('source') || (twelve ? 'twelve' : 'sim');
    if (!twelve) $('#source [data-v=twelve]').remove();
    pick('#source', kind);
    start(kind);
  });
