// Copies the built browser SDK into the CLI's public folder so `traceforge serve` can serve /sdk.js.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '../../sdk/dist/traceforge.js');
const dest = path.resolve(here, '../public/sdk.js');
if (!fs.existsSync(src)) {
  console.error('SDK not built yet: run "npm run build -w @traceforge/sdk" first.');
  process.exit(1);
}
fs.copyFileSync(src, dest);
fs.chmodSync(path.resolve(here, '../dist/cli.js'), 0o755);
console.log(`copied SDK (${fs.statSync(dest).size} bytes) to public/sdk.js`);
