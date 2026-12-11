import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const resolve = (value) => path.join(root, value);

await fs.mkdir(resolve('dist'), { recursive: true });
await build({
  entryPoints: [resolve('apps/cli/src/cli.ts')],
  outfile: resolve('dist/cli.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  sourcemap: true,
  alias: {
    '@standalone-1688/adapters-1688': resolve('packages/adapters-1688/src/index.ts'),
    '@standalone-1688/contracts': resolve('packages/contracts/src/index.ts'),
  },
  external: [
    'commander',
    'iconv-lite',
    'playwright',
    'playwright-extra',
    'proper-lockfile',
    'puppeteer-extra-plugin-stealth',
    'qrcode',
  ],
});

await fs.chmod(resolve('dist/cli.js'), 0o755).catch(() => undefined);
