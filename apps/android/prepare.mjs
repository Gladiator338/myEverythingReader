// Builds the web assets for the Android shell:
//   www/      the UI, with shell.js loaded before it
//   www/nodejs/  the bundled node (+ UI copy so other devices' browsers can use this phone)
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';

const root = new URL('../../', import.meta.url).pathname;
execSync('npm run build -w @shelfsync/ui && npm run build -w @shelfsync/server', { cwd: root, stdio: 'inherit' });

rmSync('www', { recursive: true, force: true });
cpSync(`${root}packages/ui/dist`, 'www', { recursive: true });
cpSync('shell/shell.js', 'www/shell.js');
const html = readFileSync('www/index.html', 'utf8').replace('<head>', '<head>\n    <script src="/shell.js"></script>');
writeFileSync('www/index.html', html);

mkdirSync('www/nodejs', { recursive: true });
cpSync(`${root}packages/server/dist`, 'www/nodejs', { recursive: true, filter: (p) => !p.endsWith('.map') && !p.endsWith('node.mjs') });
cpSync('shell/main.js', 'www/nodejs/main.js');
writeFileSync('www/nodejs/package.json', JSON.stringify({ name: 'shelfsync-node', main: 'main.js' }, null, 2));
if (!existsSync('www/nodejs/server.mjs')) throw new Error('server bundle missing');
console.log('www/ ready');
