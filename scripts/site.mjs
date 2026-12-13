// Assemble the static site for hosting: the built library, the demo page and the examples.
// Server-only files (server.mjs, twelve.mjs, api.mjs) and .env are never copied.
import { cpSync, mkdirSync, rmSync } from 'node:fs';

rmSync('site', { recursive: true, force: true });
mkdirSync('site/demo', { recursive: true });
cpSync('dist', 'site/dist', { recursive: true });
cpSync('examples', 'site/examples', { recursive: true });
for (const f of ['index.html', 'demo.js', 'sim.mjs']) cpSync(`demo/${f}`, `site/demo/${f}`);
console.log('site/ ready');
