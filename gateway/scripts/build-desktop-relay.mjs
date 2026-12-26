import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';

const banner = { js: `/*\n${await readFile('node_modules/capnweb/LICENSE.txt', 'utf8')}\n*/` };

await Promise.all([
  build({
    entryPoints: ['src/desktop-relay/automations.ts'],
    outfile: 'dist/desktop-relay/automations.js',
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    legalComments: 'inline',
    banner,
    minify: true
  }),
  build({
    entryPoints: ['src/desktop-relay/app-server.ts'],
    outfile: 'dist/desktop-relay/app-server.js',
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    legalComments: 'inline',
    banner,
    minify: true
  })
]);
