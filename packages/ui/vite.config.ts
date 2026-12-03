import { cpSync, createReadStream, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, normalize } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const node = process.env.SHELF_NODE ?? 'http://127.0.0.1:7878';

/**
 * pdfjs needs data files at runtime: wasm decoders (JPEG 2000, JBIG2, colour management),
 * ICC profiles for CMYK, CMaps for CJK text and the 14 standard fonts. Served at /pdfjs/.
 */
function pdfjsAssets(): Plugin {
  const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  const dirs = ['wasm', 'iccs', 'cmaps', 'standard_fonts'];
  let outDir = 'dist';
  return {
    name: 'pdfjs-assets',
    configResolved(c) {
      outDir = c.build.outDir;
    },
    configureServer(server) {
      server.middlewares.use('/pdfjs', (req, res, next) => {
        const file = normalize(join(root, decodeURIComponent((req.url ?? '').split('?')[0])));
        if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) return next();
        if (file.endsWith('.wasm')) res.setHeader('content-type', 'application/wasm');
        createReadStream(file).pipe(res);
      });
    },
    writeBundle() {
      for (const d of dirs) cpSync(join(root, d), join(outDir, 'pdfjs', d), { recursive: true });
    },
  };
}

/**
 * epubjs 0.3.93 (the current release) still asks for @xmldom/xmldom ^0.7, which has XML
 * injection and DoS advisories. Bundle the patched 0.8 line instead; the API epubjs uses
 * (DOMParser.parseFromString, XMLSerializer) is unchanged. npm `overrides` didn't take
 * effect in this workspace, hence the alias.
 */
const xmldom = dirname(createRequire(import.meta.url).resolve('@xmldom/xmldom/package.json'));

export default defineConfig({
  plugins: [react(), pdfjsAssets()],
  resolve: { alias: [{ find: /^@xmldom\/xmldom$/, replacement: xmldom }] },
  server: {
    host: true,
    proxy: { '/api': { target: node, ws: true, changeOrigin: false } },
  },
  build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
});
