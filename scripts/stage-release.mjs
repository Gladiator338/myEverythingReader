#!/usr/bin/env node
// Puts the tester download folder together: release/site/ holds the download page, its fonts
// and every installer under a short, predictable name. Upload or share that whole folder.
//   node scripts/stage-release.mjs
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const version = JSON.parse(readFileSync(join(root, 'apps/desktop/package.json'), 'utf8')).version;
const desk = join(root, 'apps/desktop/release');
const apk = join(root, 'apps/android/android/app/build/outputs/apk/release');
const out = join(root, 'release/site');

/** key on the page → [built file, name it's published under] */
const builds = {
  'mac-arm64': [join(desk, `ShelfSync-${version}-arm64.dmg`), `ShelfSync-${version}-mac-apple-silicon.dmg`],
  'mac-x64': [join(desk, `ShelfSync-${version}.dmg`), `ShelfSync-${version}-mac-intel.dmg`],
  win: [join(desk, `ShelfSync Setup ${version}.exe`), `ShelfSync-${version}-windows-setup.exe`],
  'linux-x64': [join(desk, `ShelfSync-${version}.AppImage`), `ShelfSync-${version}-linux-x86_64.AppImage`],
  'linux-arm64': [join(desk, `ShelfSync-${version}-arm64.AppImage`), `ShelfSync-${version}-linux-arm64.AppImage`],
  'android-arm64': [join(apk, 'app-arm64-v8a-release.apk'), `ShelfSync-${version}-android.apk`],
  'android-armv7': [join(apk, 'app-armeabi-v7a-release.apk'), `ShelfSync-${version}-android-32bit.apk`],
  'android-x86_64': [join(apk, 'app-x86_64-release.apk'), `ShelfSync-${version}-android-x86_64.apk`],
};
const fonts = [
  'node_modules/@fontsource-variable/literata/files/literata-latin-opsz-normal.woff2',
  'node_modules/@fontsource-variable/literata/files/literata-latin-opsz-italic.woff2',
  'node_modules/@fontsource/atkinson-hyperlegible-next/files/atkinson-hyperlegible-next-latin-400-normal.woff2',
  'node_modules/@fontsource/atkinson-hyperlegible-next/files/atkinson-hyperlegible-next-latin-700-normal.woff2',
];

const missing = Object.values(builds).filter(([src]) => !existsSync(src)).map(([src]) => src);
if (missing.length) {
  console.error(`Build these first (npm run dist in apps/desktop, the release APKs in apps/android):\n  ${missing.join('\n  ')}`);
  process.exit(1);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'fonts'), { recursive: true });
const mb = (n) => `${Math.round(n / 1e6)} MB`;
let page = readFileSync(join(root, 'site/index.html'), 'utf8').replaceAll('{{VERSION}}', version);
for (const [key, [src, name]] of Object.entries(builds)) {
  copyFileSync(src, join(out, name));
  page = page.replaceAll(`{{FILE ${key}}}`, encodeURI(name)).replaceAll(`{{SIZE ${key}}}`, mb(statSync(src).size));
}
const left = page.match(/\{\{[^}]+\}\}/g);
if (left) throw new Error(`Unfilled placeholders in site/index.html: ${left.join(', ')}`);
writeFileSync(join(out, 'index.html'), page);
for (const f of fonts) copyFileSync(join(root, f), join(out, 'fonts', f.split('/').pop()));
copyFileSync(join(root, 'packages/ui/public/icon-512.png'), join(out, 'icon.png'));
console.log(`release/site is ready: ShelfSync ${version}, ${Object.keys(builds).length} builds.`);
