// Bundles the node into one ESM file so it can be embedded in Electron and nodejs-mobile.
import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const common = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node18',
  sourcemap: true,
  banner: {
    js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
  },
};
// standalone node (CLI / Android) and an importable library (Electron)
await build({ ...common, entryPoints: ['src/server.ts'], outfile: 'dist/server.mjs' });
await build({ ...common, entryPoints: ['src/index.ts'], outfile: 'dist/node.mjs' });
// node-unrar-js loads its wasm from next to the bundle.
const require = createRequire(import.meta.url);
const unrarDir = dirname(require.resolve('node-unrar-js/package.json'));
mkdirSync('dist', { recursive: true });
cpSync(join(unrarDir, 'esm/js/unrar.wasm'), 'dist/unrar.wasm');
// Ship the built UI next to the server so one folder is a complete node.
if (existsSync('../ui/dist/index.html')) cpSync('../ui/dist', 'dist/ui', { recursive: true });
console.log('built dist/server.mjs, dist/node.mjs');
