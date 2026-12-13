// Netlify function serving the same /api/* as the local demo server (demo/api.mjs).
// Set TWELVE_DATA_API_KEY in Netlify's environment variables to enable real data; without it the
// demo runs on the built-in simulator. Netlify has no WebSocket hosting, so live Twelve Data ticks
// fall back to polling /api/quote (cached for 2 s per function instance).
import { handle } from '../../demo/api.mjs';
import { twelveData } from '../../demo/twelve.mjs';

const twelve = twelveData();

export default async (req, context) => {
  const url = new URL(req.url);
  const [status, body] = await handle(url.pathname, url.searchParams, context.ip ?? 'unknown', twelve);
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
};

export const config = { path: '/api/*' };
