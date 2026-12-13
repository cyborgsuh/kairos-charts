// The HTTP API shared by the local demo server and the Netlify functions, so both behave the same.
import { SYMBOLS, history as simHistory } from './sim.mjs';
import { PublicError, limiter } from './twelve.mjs';

// Per client per minute. A page load is 5 history calls and the closed-bar cache makes repeats free
// upstream, so this only has to stop a runaway client, not ordinary reloads.
const allow = limiter(120);
const allowQuote = limiter(90); // a polling client asks every 2 s

/** Returns [status, body]. `twelve` may be null (no key configured). */
export async function handle(path, params, ip, twelve) {
  if (path === '/api/sources') return [200, { sim: true, twelve: !!twelve }];
  if (path === '/api/quote') {
    if (!twelve) return [503, { error: 'Real-time data is not configured on this server' }];
    if (!allowQuote(ip)) return [429, { error: 'Too many requests, slow down' }];
    return run(() => twelve.prices(Object.keys(SYMBOLS)));
  }
  if (path === '/api/history') {
    const symbol = params.get('symbol');
    const to = Math.min(Number(params.get('to')) || Date.now(), Date.now());
    const from = Number(params.get('from')) || to - 864e5;
    const source = params.get('source') || 'sim';
    if (!SYMBOLS[symbol] || !(to > from) || to - from > 40 * 864e5) return [400, { error: 'Bad request' }];
    if (source !== 'twelve') return [200, simHistory(symbol, from, to)];
    if (!twelve) return [503, { error: 'Real-time data is not configured on this server' }];
    if (!allow(ip)) return [429, { error: 'Too many requests, slow down' }];
    return run(() => twelve.history(symbol, from, to));
  }
  return [404, { error: 'Not found' }];
}

async function run(fn) {
  try {
    return [200, await fn()];
  } catch (e) {
    if (e instanceof PublicError) return [e.status, { error: e.message }];
    console.error('api error', e);
    return [500, { error: 'Internal error' }];
  }
}
