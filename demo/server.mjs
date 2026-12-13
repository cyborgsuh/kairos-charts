// Zero-dependency demo server: static files + REST history + a real WebSocket feed.
// usage: node demo/server.mjs   (PORT=5173 by default)
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handle } from './api.mjs';
import { SYMBOLS, stream } from './sim.mjs';
import { twelveData } from './twelve.mjs';

const root = join(fileURLToPath(import.meta.url), '..', '..');
const port = Number(process.env.PORT) || 5173;
const twelve = twelveData(join(root, '.env'));
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };

const json = (res, code, body) => res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/')) {
    const [code, body] = await handle(url.pathname, url.searchParams, req.socket.remoteAddress, twelve);
    return json(res, code, body);
  }
  if (url.pathname === '/') return res.writeHead(302, { location: '/demo/index.html' }).end();
  const path = normalize(join(root, decodeURIComponent(url.pathname)));
  if (!path.startsWith(root) || !existsSync(path) || !statSync(path).isFile()) return res.writeHead(404).end('not found');
  res.writeHead(200, { 'content-type': MIME[extname(path)] || 'application/octet-stream', 'cache-control': 'no-store' });
  createReadStream(path).pipe(res);
});

// --- minimal RFC 6455 server side: handshake + unmasked text frames out ---
const clients = new Set();
const twelveClients = new Set();
let twelveStop = null;
let twelveStatus = 'reconnecting';
server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || !req.url.startsWith('/feed')) return socket.destroy();
  const isTwelve = new URL(req.url, 'http://x').searchParams.get('source') === 'twelve';
  if (isTwelve && !twelve) return socket.destroy();
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const set = isTwelve ? twelveClients : clients;
  set.add(socket);
  if (isTwelve) {
    // The upstream socket opens with the first viewer and closes with the last, to spare the quota.
    if (!twelveStop)
      twelveStop = twelve.stream(Object.keys(SYMBOLS), (s, tick) => broadcast(twelveClients, { s, ...tick }), (status) => {
        twelveStatus = status;
        broadcast(twelveClients, { status });
      });
    else socket.write(frame(JSON.stringify({ status: twelveStatus })));
  }
  const drop = () => {
    set.delete(socket);
    if (isTwelve && !twelveClients.size && twelveStop) {
      twelveStop();
      twelveStop = null;
      twelveStatus = 'reconnecting';
    }
  };
  socket.on('data', (buf) => (buf[0] & 0x0f) === 8 && socket.end()); // close frame
  socket.on('close', drop);
  socket.on('error', drop);
});

function frame(text) {
  const body = Buffer.from(text);
  const head = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 255]);
  return Buffer.concat([head, body]);
}

function broadcast(set, msg) {
  if (!set.size) return;
  const f = frame(JSON.stringify(msg));
  for (const c of set) c.write(f);
}

stream((symbol, tick) => broadcast(clients, { s: symbol, ...tick }));

server.listen(port, () => console.log(`Kairos demo  http://localhost:${port}  (Twelve Data: ${twelve ? 'on' : 'off, no TWELVE_DATA_API_KEY'})`));
