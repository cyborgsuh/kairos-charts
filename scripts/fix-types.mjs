// tsc emits declarations with the source's ".ts" import specifiers. Rewrite them to ".js" so a
// consumer's compiler resolves the sibling .d.ts files without allowImportingTsExtensions.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const walk = (dir) =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.d.ts') ? [p] : [];
  });
for (const file of walk('dist/types')) writeFileSync(file, readFileSync(file, 'utf8').replace(/(from\s+['"]\.[^'"]*)\.ts(['"])/g, '$1.js$2'));
writeFileSync('dist/kairos.d.ts', "export * from './types/index.js';\n");
