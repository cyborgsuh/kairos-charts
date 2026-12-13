// Deterministic market simulator: price is a pure function of time (fractal value noise),
// so history fetched over REST always agrees with ticks seen over the socket. That is what
// makes the reconnect / backfill / duplicate demos verifiable. Runs in Node and in the browser.
export const SYMBOLS = {
  'BTC-USD': { base: 64000, dec: 2, seed: 11 },
  'ETH-USD': { base: 3400, dec: 2, seed: 23 },
  'SOL-USD': { base: 152, dec: 2, seed: 37 },
  'DOGE-USD': { base: 0.1234, dec: 5, seed: 53 },
};

const h = (i, seed) => {
  let x = Math.imul(i ^ (seed * 0x9e3779b1), 0x85ebca6b);
  x ^= x >>> 15;
  x = Math.imul(x, 0xc2b2ae35);
  x ^= x >>> 13;
  x = Math.imul(x, 0x27d4eb2f);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
};

function logPrice(sec, seed) {
  let v = 0;
  for (let o = 0; o < 18; o++) {
    const period = 4 << o;
    const k = Math.floor(sec / period);
    const f = sec / period - k;
    const s = f * f * (3 - 2 * f);
    const a = h(k, seed + o * 101);
    const b = h(k + 1, seed + o * 101);
    v += (a + (b - a) * s - 0.5) * Math.sqrt(period) * 9e-5;
  }
  return v + (h(sec, seed + 7) - 0.5) * 2e-4;
}

/** The one trade that happens in second `sec`. */
export function tickAt(symbol, sec) {
  const c = SYMBOLS[symbol];
  const p = c.base * Math.exp(logPrice(sec, c.seed));
  const u = h(sec, c.seed + 999);
  const burst = 0.25 + 3 * h(Math.floor(sec / 60), c.seed + 4242) ** 3 + 2 * h(Math.floor(sec / 900), c.seed + 77) ** 2; // quiet and busy minutes
  return {
    time: sec * 1000 + Math.floor(h(sec, c.seed + 5) * 900),
    price: Number(p.toFixed(c.dec)),
    size: Number(((0.02 + u * u * 3) * burst * (64000 / c.base) * 0.05).toFixed(4)),
    id: symbol + ':' + sec,
  };
}

const cache = new Map();
function minuteBar(symbol, min, lastSec) {
  const key = symbol + min;
  const full = min * 60 + 59 <= lastSec;
  if (full && cache.has(key)) return cache.get(key);
  let o = 0, hi = -Infinity, lo = Infinity, c = 0, v = 0, n = 0;
  for (let s = min * 60; s < min * 60 + 60 && s <= lastSec; s++) {
    const t = tickAt(symbol, s);
    if (!n++) o = t.price;
    if (t.price > hi) hi = t.price;
    if (t.price < lo) lo = t.price;
    c = t.price;
    v += t.size;
  }
  if (!n) return null;
  const bar = { time: min * 60000, open: o, high: hi, low: lo, close: c, volume: Number(v.toFixed(4)) };
  if (full) {
    if (cache.size > 200000) cache.clear();
    cache.set(key, bar);
  }
  return bar;
}

/** 1-minute bars covering [from, to], plus asOf = time before which every trade is included. */
export function history(symbol, from, to, now = Date.now()) {
  const lastSec = Math.floor(now / 1000) - 1;
  const bars = [];
  for (let m = Math.floor(from / 60000); m <= Math.floor(Math.min(to, now) / 60000); m++) {
    const b = minuteBar(symbol, m, lastSec);
    if (b) bars.push(b);
  }
  return { bars, asOf: (lastSec + 1) * 1000 - 1 };
}

/** Emits each symbol's trade once its timestamp has passed. Returns a stop function. */
export function stream(onTick, symbols = Object.keys(SYMBOLS)) {
  let sent = Math.floor(Date.now() / 1000) - 1;
  const pending = [];
  const timer = setInterval(() => {
    const now = Date.now();
    for (let s = sent + 1; s <= Math.floor(now / 1000); s++) {
      for (const sym of symbols) pending.push([sym, tickAt(sym, s)]);
      sent = s;
    }
    for (let i = pending.length - 1; i >= 0; i--)
      if (pending[i][1].time <= now) {
        onTick(pending[i][0], pending[i][1]);
        pending.splice(i, 1);
      }
  }, 100);
  return () => clearInterval(timer);
}
