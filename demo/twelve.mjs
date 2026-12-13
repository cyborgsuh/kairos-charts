// Twelve Data adapter, server side only (local demo server and Netlify functions). The API key
// stays in this process; the browser only ever talks to our own /api/* and /feed endpoints.
//   REST  GET https://api.twelvedata.com/time_series   (1min bars, UTC)
//   REST  GET https://api.twelvedata.com/price         (latest price, polling fallback)
//   WS    wss://ws.twelvedata.com/v1/quotes/price      (price events, 1 s timestamps)
import { readFileSync } from 'node:fs';

const MIN = 60_000;

const fromEnvFile = (path) => {
  try {
    return /^\s*TWEL(?:E)?VE_DATA_API_KEY\s*=\s*(\S+)/m.exec(readFileSync(path, 'utf8'))?.[1];
  } catch {
    return undefined;
  }
};

/** Errors safe to show a browser. The provider's own message is logged server-side only. */
export class PublicError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

/** Fixed-window limiter: at most `perMinute` calls per key per minute. */
export function limiter(perMinute) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    const h = hits.get(key);
    if (!h || now - h.start >= MIN) {
      if (hits.size > 10_000) hits.clear();
      hits.set(key, { start: now, n: 1 });
      return true;
    }
    return ++h.n <= perMinute;
  };
}

export function twelveData(envPath) {
  const key = process.env.TWELVE_DATA_API_KEY || (envPath && fromEnvFile(envPath));
  if (!key) return null;
  const pair = (s) => s.replace('-', '/'); // BTC-USD -> BTC/USD
  const iso = (ms) => new Date(ms).toISOString().slice(0, 19);

  async function call(path, params) {
    let j;
    try {
      const r = await fetch(`https://api.twelvedata.com/${path}?` + new URLSearchParams({ ...params, apikey: key }));
      j = await r.json();
    } catch (e) {
      console.error('twelve data: network error', e.message);
      throw new PublicError('Market data provider unreachable');
    }
    if (j.status === 'error') {
      if (j.code === 400 && /no data/i.test(j.message ?? '')) return null; // empty range, not a failure
      console.error('twelve data:', j.code, j.message);
      throw new PublicError(j.code === 429 ? 'Market data rate limit reached, try again in a minute' : 'Market data provider error');
    }
    return j;
  }

  // ---- history with a closed-bar cache ----
  // A closed 1-minute bar never changes, so each one is fetched once per process. Per symbol we keep
  // the bars plus one contiguous covered range [lo, hi] of bar-open times; a request only goes
  // upstream for the parts outside it. The still-forming bar is reused for 15 s.
  const cache = new Map();
  const inflight = new Map();
  const state = (s) => {
    let c = cache.get(s);
    if (!c) cache.set(s, (c = { bars: new Map(), lo: NaN, hi: NaN, tail: null, tailAt: 0 }));
    return c;
  };

  async function fetchRange(symbol, from, to) {
    const out = [];
    for (let a = from; a <= to; a += 5000 * MIN) {
      const b = Math.min(to, a + 4999 * MIN);
      const j = await call('time_series', { symbol: pair(symbol), interval: '1min', start_date: iso(a), end_date: iso(b + MIN - 1000), outputsize: '5000', order: 'asc', timezone: 'UTC' });
      for (const v of j?.values ?? [])
        out.push({ time: Date.parse(v.datetime.replace(' ', 'T') + 'Z'), open: +v.open, high: +v.high, low: +v.low, close: +v.close, ...(v.volume !== undefined ? { volume: +v.volume } : {}) });
    }
    return out;
  }

  async function fill(symbol, from, to) {
    const c = state(symbol);
    const now = Date.now();
    const lastClosed = Math.floor(now / MIN) * MIN - MIN;
    const segs = [];
    if (c.lo !== c.lo) segs.push([from, to]);
    else {
      if (from < c.lo) segs.push([from, c.lo - MIN]);
      // The recent end was fetched in the last 15 s: serve it as is rather than asking again.
      const tailFresh = now - c.tailAt < 15_000 && c.hi >= lastClosed - 2 * MIN;
      if (to > c.hi && !tailFresh) segs.push([c.hi + MIN, to]);
    }
    for (const [a, b] of segs) {
      const bars = await fetchRange(symbol, a, b);
      if (b >= lastClosed) {
        c.tail = null;
        c.tailAt = now;
      }
      for (const bar of bars) {
        if (bar.time <= lastClosed) c.bars.set(bar.time, bar);
        else c.tail = bar;
      }
      const closedEnd = Math.min(b, lastClosed);
      if (closedEnd >= a) {
        c.lo = c.lo === c.lo ? Math.min(c.lo, a) : a;
        c.hi = c.hi === c.hi ? Math.max(c.hi, closedEnd) : closedEnd;
      }
    }
  }

  /** 1-minute bars in [from, to], oldest first. */
  async function history(symbol, from, to) {
    const a = Math.floor(from / MIN) * MIN;
    const b = Math.floor(to / MIN) * MIN;
    const k = `${symbol}|${a}|${b}`;
    if (!inflight.has(k)) inflight.set(k, fill(symbol, a, b).finally(() => inflight.delete(k)));
    await inflight.get(k);
    const c = state(symbol);
    const bars = [];
    for (let t = a; t <= Math.min(b, c.hi); t += MIN) {
      const bar = c.bars.get(t);
      if (bar) bars.push(bar);
    }
    if (c.tail && c.tail.time >= a && c.tail.time <= b) bars.push(c.tail);
    // No asOf: the newest bar is still forming, and live ticks must be allowed into it.
    return { bars };
  }

  // ---- latest prices (polling fallback for hosts without WebSockets) ----
  let quote = null;
  let quoteAt = 0;
  let quoteP = null;
  async function prices(symbols) {
    if (quote && Date.now() - quoteAt < 2000) return quote;
    if (!quoteP)
      quoteP = call('price', { symbol: symbols.map(pair).join(',') })
        .then((j) => {
          const t = Date.now();
          const out = {};
          for (const s of symbols) {
            const p = +(symbols.length > 1 ? j?.[pair(s)]?.price : j?.price);
            if (p > 0) out[s] = p;
          }
          quote = { t, prices: out };
          quoteAt = t;
          return quote;
        })
        .finally(() => (quoteP = null));
    return quoteP;
  }

  /** One upstream socket shared by every browser. Calls onTick(symbol, tick) and onStatus(status). */
  function stream(symbols, onTick, onStatus) {
    let ws = null, beat = 0, retry = 0, timer = 0, stopped = false, seq = 0;
    const back = Object.fromEntries(symbols.map((s) => [pair(s), s]));
    const open = () => {
      if (stopped) return;
      ws = new WebSocket('wss://ws.twelvedata.com/v1/quotes/price?apikey=' + key);
      ws.onopen = () => {
        ws.send(JSON.stringify({ action: 'subscribe', params: { symbols: symbols.map(pair).join(',') } }));
        beat = setInterval(() => ws?.readyState === 1 && ws.send(JSON.stringify({ action: 'heartbeat' })), 10_000);
      };
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data);
        if (m.event === 'subscribe-status') {
          retry = 0;
          onStatus(m.status === 'ok' ? 'live' : 'offline');
        } else if (m.event === 'price' && back[m.symbol]) {
          // Timestamps are whole seconds and several trades can share one, so ids are ours:
          // a per-process sequence makes de-duplication exact without merging real repeat prices.
          onTick(back[m.symbol], { time: m.timestamp * 1000, price: m.price, id: 'td' + seq++ });
        }
      };
      ws.onclose = () => {
        clearInterval(beat);
        ws = null;
        if (stopped) return;
        onStatus('reconnecting');
        timer = setTimeout(open, Math.min(15_000, 1000 * 2 ** retry++));
      };
      ws.onerror = () => {}; // onclose follows and handles it
    };
    open();
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearInterval(beat);
      ws?.close();
    };
  }

  return { history, prices, stream };
}
