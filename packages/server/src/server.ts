import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { DEFAULT_PORT, createNode, lanAddresses } from './app.ts';

/**
 * Standalone node:  SHELF_DATA=~/.shelfsync SHELF_PORT=7878 SHELF_FOLDERS=~/Books node dist/server.mjs
 * Other env: SHELF_NAME, SHELF_MDNS=0, SHELF_LOG=1, SHELF_PLATFORM, SHELF_CORS (comma-separated origins), SHELF_UI,
 *   SHELF_LOCAL_TOKEN (the app shell's own token; set by the Android launcher),
 *   SHELF_HOSTS (extra host names this node may be reached by, e.g. mypc.local),
 *   SHELF_ALLOW_CGNAT=1 (treat 100.64.0.0/10, e.g. Tailscale, as local network)
 */
const here = dirname(fileURLToPath(import.meta.url));
const uiCandidates = [process.env.SHELF_UI, join(here, 'ui'), join(here, '../../ui/dist')].filter(Boolean) as string[];
const expand = (p: string) => p.replace(/^~(?=$|\/)/, homedir());

// Last line of defence: log a stray background failure instead of taking the whole node down.
process.on('unhandledRejection', (e) => console.error('ShelfSync: unhandled background error:', e));

const node = await createNode({
  dataDir: resolve(expand(process.env.SHELF_DATA ?? '~/.shelfsync')),
  port: Number(process.env.SHELF_PORT ?? DEFAULT_PORT),
  name: process.env.SHELF_NAME,
  folders: process.env.SHELF_FOLDERS?.split(',').map((f) => resolve(expand(f.trim()))),
  uiDir: uiCandidates.find((d) => existsSync(join(d, 'index.html'))),
  mdns: process.env.SHELF_MDNS !== '0',
  logger: process.env.SHELF_LOG === '1',
  platform: process.env.SHELF_PLATFORM,
  corsOrigins: process.env.SHELF_CORS?.split(','),
  localToken: process.env.SHELF_LOCAL_TOKEN || undefined,
  allowedHosts: process.env.SHELF_HOSTS?.split(',').map((h) => h.trim()).filter(Boolean),
  allowCgnat: process.env.SHELF_ALLOW_CGNAT === '1',
});
delete process.env.SHELF_LOCAL_TOKEN; // nothing else in this process needs it
const port = await node.start();
const lan = lanAddresses().map((ip) => `http://${ip}:${port}`);
console.log(`ShelfSync node "${node.store.config.name}" on http://localhost:${port}  ${lan.join('  ')}`);
if (!process.env.SHELF_PLATFORM || process.env.SHELF_PLATFORM !== 'android') {
  // Nothing on this machine is trusted automatically; this link signs the first browser in.
  console.log(`To manage this node, open (valid 10 minutes, once): ${node.loginLink()}`);
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => void node.stop().finally(() => process.exit(0)));
}
