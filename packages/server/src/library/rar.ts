import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createExtractorFromData } from 'node-unrar-js';

let wasm: ArrayBuffer | undefined;
function wasmBinary(): ArrayBuffer {
  if (wasm) return wasm;
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, 'unrar.wasm')];
  try {
    const req = createRequire(import.meta.url);
    candidates.push(join(dirname(req.resolve('node-unrar-js/package.json')), 'esm/js/unrar.wasm'));
  } catch {
    /* bundled: wasm sits next to the bundle */
  }
  const file = candidates.find((c) => existsSync(c));
  if (!file) throw new Error('unrar.wasm not found');
  const buf = readFileSync(file);
  wasm = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  return wasm;
}

async function extractor(path: string) {
  const buf = readFileSync(path);
  return createExtractorFromData({
    wasmBinary: wasmBinary(),
    data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer,
  });
}

const MAX_ENTRIES = 20_000;
const MAX_ENTRY_BYTES = 100 * 1024 * 1024;

export async function rarNames(path: string): Promise<string[]> {
  const ex = await extractor(path);
  const { fileHeaders } = ex.getFileList();
  const names: string[] = [];
  for (const h of fileHeaders) {
    if (h.flags.directory) continue;
    names.push(h.name);
    if (names.length > MAX_ENTRIES) throw new Error('archive has too many entries');
  }
  return names;
}

export async function rarRead(path: string, name: string): Promise<Buffer | undefined> {
  const ex = await extractor(path);
  const header = [...ex.getFileList().fileHeaders].find((h) => h.name === name);
  if (!header) return undefined;
  if (header.unpSize > MAX_ENTRY_BYTES) throw new Error(`${name} is too large`); // RAR bomb guard
  const { files } = ex.extract({ files: [name] });
  for (const f of files) if (f.extraction) return Buffer.from(f.extraction);
  return undefined;
}
