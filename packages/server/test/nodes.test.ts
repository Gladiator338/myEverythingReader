import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os, { tmpdir } from 'node:os';
import { strToU8, zipSync } from 'fflate';
import { WebSocket } from 'ws';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LibraryResponse, Progress } from '@shelfsync/core';
import { createNode, type ShelfNode } from '../src/app.ts';
import { isPrivate, signRequest } from '../src/auth.ts';
import { BlobStore } from '../src/blobs.ts';

const root = mkdtempSync(join(tmpdir(), 'shelfsync-test-'));
const nodes: ShelfNode[] = [];
/** each node's app token (what its Electron/Android shell would hold) */
const tokens = new Map<ShelfNode, string>();

async function makeNode(name: string, files: Record<string, string | Buffer>) {
  const folder = join(root, name, 'books');
  mkdirSync(folder, { recursive: true });
  for (const [f, c] of Object.entries(files)) writeFileSync(join(folder, f), c);
  const localToken = randomBytes(32).toString('hex');
  const n = await createNode({
    dataDir: join(root, name, 'data'),
    port: 0,
    host: '127.0.0.1',
    name,
    folders: [folder],
    mdns: false,
    syncIntervalMs: 60_000, // tests drive sync explicitly
    localToken,
  });
  await n.start();
  nodes.push(n);
  tokens.set(n, localToken);
  return n;
}

const url = (n: ShelfNode, p: string) => `http://127.0.0.1:${n.port}${p}`;
/** Calls a node as its own app window. */
const call = (n: ShelfNode, p: string, init: RequestInit = {}) =>
  fetch(url(n, p), { ...init, headers: { ...(init.headers as object), 'x-shelf-token': tokens.get(n)! } });
const json = async <T>(n: ShelfNode, p: string, init?: RequestInit): Promise<T> => {
  const r = await call(n, p, init);
  if (!r.ok) throw new Error(`${p} -> ${r.status} ${await r.text()}`);
  return r.json() as Promise<T>;
};
const post = <T = unknown>(n: ShelfNode, p: string, body: unknown) =>
  json<T>(n, p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function pair(joiner: ShelfNode, host: ShelfNode) {
  const { code } = await json<{ code: string }>(host, '/api/pair/code');
  await post(joiner, '/api/join', { address: `127.0.0.1:${host.port}`, code });
}
const link = (a: ShelfNode, b: ShelfNode) => a.peers.addCandidate(`127.0.0.1:${b.port}`);
const progress = (n: ShelfNode, bookId: string, page: number) =>
  post(n, `/api/state/${bookId}`, { field: 'progress', value: { locator: { kind: 'page', page }, percent: page / 100 } });
const pageOf = (n: ShelfNode, bookId: string) =>
  (n.replica.replica.getBook(bookId).progress?.value as Progress | undefined)?.locator;

let A: ShelfNode, B: ShelfNode, C: ShelfNode;
const big = Buffer.alloc(300_000, 7);
big.write('PDF-ish header', 0);

beforeAll(async () => {
  A = await makeNode('A', { 'shared.txt': 'the same book on two devices\n'.repeat(100), 'a-only.pdf': big });
  B = await makeNode('B', { 'notes.md': '# My Notes\n\nhello' });
  C = await makeNode('C', { 'shared.txt': 'the same book on two devices\n'.repeat(100) });
  // B and C join A's library
  await pair(B, A);
  await pair(C, A);
});
afterAll(async () => {
  await Promise.all(nodes.map((n) => n.stop()));
});

describe('multi-node library', () => {
  it('gives the same id to the same book on different devices', () => {
    const a = A.library.catalog().find((b) => b.title === 'shared')!;
    const c = C.library.catalog().find((b) => b.title === 'shared')!;
    expect(a.id).toBe(c.id);
    expect(B.library.catalog()[0].title).toBe('My Notes');
  });

  it('merges catalogs from paired peers', async () => {
    link(B, A);
    link(B, C);
    await B.peers.tick();
    const lib = await json<LibraryResponse>(B, '/api/library');
    const shared = lib.books.find((b) => b.title === 'shared')!;
    expect(shared.holders.sort()).toEqual([A.store.config.nodeId, C.store.config.nodeId].sort());
    expect(lib.books.map((b) => b.title).sort()).toEqual(['My Notes', 'a-only', 'shared']);
  });

  it('streams a remote book with Range support through the local node', async () => {
    const id = A.library.catalog().find((b) => b.title === 'a-only')!.id;
    const full = await call(B, `/api/open/${id}/file`);
    expect(Buffer.from(await full.arrayBuffer()).equals(big)).toBe(true);
    const part = await call(B, `/api/open/${id}/file`, { headers: { range: 'bytes=0-13' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes 0-13/${big.length}`);
    expect(await part.text()).toBe('PDF-ish header');
  });

  it('converges after a partition, relaying through a node in the middle', async () => {
    const id = A.library.catalog().find((b) => b.title === 'shared')!.id;
    // A and C are "offline" from each other and from B: each reads on its own.
    await progress(A, id, 10);
    await new Promise((r) => setTimeout(r, 5));
    await progress(C, id, 25); // the most recent reading
    expect(pageOf(A, id)).toEqual({ kind: 'page', page: 10 });

    // C comes back and only reaches B; later A reaches B.
    link(C, B);
    await C.peers.tick();
    link(A, B);
    await A.peers.tick();

    for (const n of [A, B, C]) expect(pageOf(n, id)).toEqual({ kind: 'page', page: 25 });
    expect(A.replica.replica.getState()).toEqual(C.replica.replica.getState());
  });

  it('pushes new progress live to online peers', async () => {
    const id = A.library.catalog().find((b) => b.title === 'shared')!.id;
    await progress(B, id, 33);
    await new Promise((r) => setTimeout(r, 200));
    expect(pageOf(A, id)).toEqual({ kind: 'page', page: 33 });
    expect(pageOf(C, id)).toEqual({ kind: 'page', page: 33 });
  });

  it('keeps state across restarts (op log on disk)', async () => {
    const id = A.library.catalog().find((b) => b.title === 'shared')!.id;
    const before = A.replica.replica.getState();
    const again = await createNode({ dataDir: join(root, 'A', 'data'), port: 0, host: '127.0.0.1', mdns: false });
    expect(again.replica.replica.getState()).toEqual(before);
    expect(pageOf(again, id)).toEqual({ kind: 'page', page: 33 });
  });

  it('rejects unpaired devices and bad pairing codes', async () => {
    const D = await makeNode('D', {});
    // D is not in A's library: its signed requests are refused
    const r = await D.peers.peerFetch(`127.0.0.1:${A.port}`, '/api/catalog');
    expect(r.status).toBe(401);
    expect((await fetch(url(A, '/api/catalog'))).status).toBe(401);
    const bad = await call(D, '/api/join', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: `127.0.0.1:${A.port}`, code: '000000' }),
    });
    expect(bad.status).toBe(403);
  });
});

describe('collections, metadata and blobs', () => {
  it('merges metadata edits over extracted values on every device', async () => {
    const id = A.library.catalog().find((b) => b.title === 'shared')!.id;
    await post(B, `/api/state/${id}`, { field: 'meta', value: { title: 'The Shared Book', author: 'Someone' } });
    await new Promise((r) => setTimeout(r, 200));
    const lib = await json<LibraryResponse>(C, '/api/library');
    const e = lib.books.find((b) => b.id === id)!;
    expect(e.title).toBe('The Shared Book');
    expect(e.original.title).toBe('shared');
  });

  it('keeps shelf additions made on two devices at the same time', async () => {
    const [a, c] = A.library.catalog().map((b) => b.id);
    await post(A, '/api/state/@shelves', { field: 'shelf:fav', value: { name: 'Favourites', createdAt: 1 } });
    await Promise.all([
      post(A, '/api/state/@shelves', { field: `member:fav:${a}`, value: true }),
      post(C, '/api/state/@shelves', { field: `member:fav:${c}`, value: true }),
    ]);
    await new Promise((r) => setTimeout(r, 200));
    await Promise.all([A, B, C].map((n) => n.peers.tick()));
    for (const n of [A, B, C]) {
      const { shelves } = await json<LibraryResponse>(n, '/api/library');
      expect(Object.keys(shelves).filter((k) => k.startsWith('member:fav:') && shelves[k as `member:${string}`].value).sort()).toEqual(
        [`member:fav:${a}`, `member:fav:${c}`].sort(),
      );
    }
  });

  it('rejects fields that do not belong to an entity', async () => {
    const r = await call(A, '/api/state/@themes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ field: 'progress', value: 1 }) });
    expect(r.status).toBe(400);
  });

  it('fetches a blob (custom font/cover) from the device that has it', async () => {
    const font = Buffer.from('pretend this is a woff2 font file');
    const put = await call(A, '/api/blobs', { method: 'PUT', headers: { 'content-type': 'font/woff2' }, body: font });
    const { ref } = (await put.json()) as { ref: string };
    expect(ref).toMatch(/^sha256:[0-9a-f]{64}$/);
    // referencing it in synced state makes the other devices download it
    await post(A, '/api/state/@fonts', { field: 'font:demo', value: { family: 'Demo', blob: ref, format: 'woff2', addedAt: 1 } });
    await new Promise((r) => setTimeout(r, 500));
    expect(C.blobs.has(ref)).toBe(true);
    const got = await call(C, `/api/blobs/${ref}`);
    expect(got.headers.get('content-type')).toBe('font/woff2');
    expect(Buffer.from(await got.arrayBuffer()).equals(font)).toBe(true);
    // a peer that lies about content is ignored
    expect(C.blobs.putVerified(ref as never, Buffer.from('tampered'), 'font/woff2')).toBe(false);
  });
});

describe('backup import and offline copies', () => {
  it('imports a backup without overwriting what is already there', async () => {
    const id = A.library.catalog().find((b) => b.title === 'shared')!.id;
    await post(A, `/api/state/${id}`, { field: 'status', value: 'reading' });
    const r = await post<{ written: number }>(A, '/api/import', {
      state: { [id]: { status: 'finished', 'annotation:abc123': { kind: 'bookmark', anchor: { kind: 'text', start: 5, end: 5 }, createdAt: 1, updatedAt: 1 } }, bogus: { x: 1 } },
    });
    expect(r.written).toBe(1);
    const st = A.replica.replica.getEntity(id);
    expect(st.status?.value).toBe('reading');
    expect(st['annotation:abc123']?.value).toMatchObject({ kind: 'bookmark' });
  });

  it('downloads a copy from another device and serves it after that device goes away', async () => {
    link(B, A);
    await B.peers.tick();
    const id = A.library.catalog().find((b) => b.format === 'pdf')!.id;
    await post(B, `/api/offline/${id}?wait=1`, {});
    const lib = await json<LibraryResponse>(B, '/api/library');
    const e = lib.books.find((b) => b.id === id)!;
    expect(e.local).toBe(true);
    expect(e.offline).toBe(true);
    expect(B.library.get(id)?.offline).toBe(true);
    const file = await call(B, `/api/open/${id}/file`);
    expect(Buffer.from(await file.arrayBuffer()).equals(big)).toBe(true);

    const del = await call(B, `/api/offline/${id}`, { method: 'DELETE' });
    expect(del.ok).toBe(true);
    expect(B.library.get(id)).toBeUndefined();
    // a book that's really in a folder can't be "removed" this way
    const own = B.library.catalog()[0].id;
    expect((await call(B, `/api/offline/${own}`, { method: 'DELETE' })).status).toBe(400);
  });

  it('downloads in the background and reports progress until the copy is in the library', async () => {
    const id = A.library.catalog().find((b) => b.format === 'pdf')!.id;
    const r = await post<{ started?: boolean }>(B, `/api/offline/${id}`, {});
    expect(r.started).toBe(true);
    let seen: { id: string; received: number; total: number; error?: string }[] = [];
    for (let i = 0; i < 100 && !B.library.get(id); i++) {
      seen = await json(B, '/api/offline');
      expect(seen.every((j) => !j.error)).toBe(true);
      await new Promise((ok) => setTimeout(ok, 50));
    }
    expect(B.library.get(id)?.offline).toBe(true);
    expect(await json(B, '/api/offline')).toEqual([]); // finished jobs are dropped
    expect(seen.every((j) => j.id === id && j.total === big.length)).toBe(true);
    await call(B, `/api/offline/${id}`, { method: 'DELETE' });
  });

  it('says so when no online device has the book', async () => {
    const res = await call(B, '/api/offline/0123456789abcdef0123456789abcdef', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(404);
  });
});

describe('Android shell origin', () => {
  it('allows CORS only for configured origins', async () => {
    const n = await createNode({ dataDir: join(root, 'cors', 'data'), port: 0, host: '127.0.0.1', mdns: false, corsOrigins: ['http://localhost'] });
    await n.start();
    nodes.push(n);
    const pre = await fetch(url(n, '/api/library'), { method: 'OPTIONS', headers: { origin: 'http://localhost', 'access-control-request-method': 'GET' } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe('http://localhost');
    const other = await fetch(url(n, '/api/info'), { headers: { origin: 'http://evil.example' } });
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
  });
});

// ---- security regressions (see the security review) ---------------------------------

/** Plain HTTP request with full control of headers (fetch won't let tests set Host). */
function raw(n: ShelfNode, path: string, headers: Record<string, string>, method = 'GET', body?: string) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((res, rej) => {
    const r = http.request({ host: '127.0.0.1', port: n.port, path, method, headers }, (m) => {
      let data = '';
      m.on('data', (c) => (data += c));
      m.on('end', () => res({ status: m.statusCode!, headers: m.headers, body: data }));
    });
    r.on('error', rej);
    r.end(body);
  });
}

describe('security', () => {
  it('[1] never sends the library secret to a device that merely claims to be in the library', async () => {
    const seen: http.IncomingHttpHeaders[] = [];
    const fakeOps = [{ origin: 'evil', seq: 1, ts: '000000000000001-000000-evil', entity: '0000abcd', field: 'status', value: 'finished' }];
    const fake = http.createServer((req, res) => {
      seen.push(req.headers);
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/info') {
        // copies everything A says about itself, as an attacker on the Wi-Fi could
        void fetch(url(A, '/api/info'))
          .then((r) => r.json())
          .then((info) => res.end(JSON.stringify({ ...info, nodeId: 'evil', name: 'Evil' })));
      } else res.end(JSON.stringify({ ops: fakeOps, vv: { evil: 1 } }));
    });
    await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
    const addr = `127.0.0.1:${(fake.address() as { port: number }).port}`;
    try {
      const info = await (await fetch(url(A, '/api/info'))).json();
      expect(info).not.toHaveProperty('libraryId');
      A.peers.addCandidate(addr);
      await A.peers.tick();
      const secret = A.store.config.librarySecret;
      for (const h of seen) expect(JSON.stringify(h)).not.toContain(secret);
      expect(seen.some((h) => h['x-shelf-sig'])).toBe(true); // it was asked to prove itself...
      expect(A.peers.list().find((p) => p.nodeId === 'evil')?.paired).toBe(false); // ...and couldn't
      expect(A.replica.replica.getEntity('0000abcd').status).toBeUndefined(); // its ops were ignored
    } finally {
      A.peers.forget('evil');
      fake.close();
    }
  });

  it('[1] refuses a replayed signed request', async () => {
    const path = '/api/catalog';
    const headers = signRequest(B.store.config.librarySecret, B.store.config.nodeId, 'GET', path);
    expect((await fetch(url(A, path), { headers })).status).toBe(200);
    expect((await fetch(url(A, path), { headers })).status).toBe(401);
  });

  it('[2] does not trust requests just because they come from this machine', async () => {
    expect((await fetch(url(A, '/api/library'))).status).toBe(401);
    expect((await fetch(url(A, '/api/pair/code'))).status).toBe(401);
    // the library secret is a signing key, not a login token
    expect((await fetch(url(A, '/api/library'), { headers: { 'x-shelf-token': A.store.config.librarySecret } })).status).toBe(401);
    const me = (await (await fetch(url(A, '/api/me'))).json()) as { authorized: boolean };
    expect(me.authorized).toBe(false);
  });

  it('[2] refuses DNS-rebound host names and cross-site requests', async () => {
    const t = tokens.get(A)!;
    expect((await raw(A, '/api/library', { host: 'evil.example:80', 'x-shelf-token': t })).status).toBe(421);
    expect((await raw(A, '/', { host: 'evil.example' })).status).toBe(421);
    expect((await raw(A, '/api/library', { host: `127.0.0.1:${A.port}`, 'x-shelf-token': t })).status).toBe(200);
    const body = JSON.stringify({ field: 'status', value: 'want' });
    const id = A.library.catalog()[0].id;
    const cross = await raw(A, `/api/state/${id}`, { host: `127.0.0.1:${A.port}`, origin: 'http://evil.example', 'content-type': 'application/json', 'x-shelf-token': t }, 'POST', body);
    expect(cross.status).toBe(403);
    const same = await raw(A, `/api/state/${id}`, { host: `127.0.0.1:${A.port}`, origin: `http://127.0.0.1:${A.port}`, 'content-type': 'application/json', 'x-shelf-token': t }, 'POST', body);
    expect(same.status).toBe(200);
    // no text/plain or form parser: what cross-site forms send is refused
    const form = await raw(A, '/api/rescan', { host: `127.0.0.1:${A.port}`, 'content-type': 'text/plain', 'x-shelf-token': t }, 'POST', 'x');
    expect(form.status).toBe(415);
  });

  it('[2] refuses live-update sockets from other sites or without a token', async () => {
    const open = (headers: Record<string, string>) =>
      new Promise<string>((res) => {
        const ws = new WebSocket(`ws://127.0.0.1:${A.port}/api/live`, { headers });
        ws.on('open', () => (ws.close(), res('open')));
        ws.on('unexpected-response', (_q, r) => res(String(r.statusCode)));
        ws.on('error', () => res('error'));
      });
    expect(await open({ origin: 'http://evil.example', 'x-shelf-token': tokens.get(A)! })).toBe('403');
    expect(await open({})).toBe('401');
    expect(await open({ 'x-shelf-token': tokens.get(A)! })).toBe('open');
  });

  it('[3] never serves uploaded or book-supplied files as something a browser would run', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    expect((await call(A, '/api/blobs', { method: 'PUT', headers: { 'content-type': 'image/svg+xml' }, body: svg })).status).toBe(415);
    expect((await call(A, '/api/blobs', { method: 'PUT', headers: { 'content-type': 'text/html' }, body: svg })).status).toBe(415);

    // an EPUB whose "cover" is declared as text/html
    const epub = zipSync({
      mimetype: strToU8('application/epub+zip'),
      'META-INF/container.xml': strToU8('<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>'),
      'OEBPS/content.opf': strToU8(
        '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Trap</dc:title></metadata><manifest><item id="c" href="cover.html" media-type="text/html" properties="cover-image"/></manifest><spine/></package>',
      ),
      'OEBPS/cover.html': strToU8('<script>fetch("/api/pair/code")</script>'),
    });
    const E = await makeNode('E', { 'trap.epub': Buffer.from(epub) });
    const book = E.library.catalog().find((b) => b.title === 'Trap')!;
    const cover = await call(E, `/api/open/${book.id}/cover`);
    expect(cover.headers.get('content-type')).toBe('application/octet-stream');
    expect(cover.headers.get('x-content-type-options')).toBe('nosniff');
    expect(cover.headers.get('content-security-policy')).toContain('sandbox');
  });

  it('[3] sends a strict content security policy with the app page', async () => {
    const n = await createNode({ dataDir: join(root, 'ui', 'data'), port: 0, host: '127.0.0.1', mdns: false, uiDir: uiFixture() });
    await n.start();
    nodes.push(n);
    const r = await fetch(url(n, '/'));
    const csp = r.headers.get('content-security-policy')!;
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toMatch(/(^|\s)'unsafe-eval'/);
  });

  it('[4] ignores ops that try to pollute prototypes or use unknown fields', async () => {
    const body = JSON.stringify({
      ops: [
        { origin: 'm4', seq: 1, ts: '000000000000001-000000-m4', entity: '__proto__', field: 'polluted', value: 1 },
        { origin: 'm4', seq: 2, ts: '000000000000002-000000-m4', entity: '0000abcd', field: 'isAdmin', value: true },
      ],
      __proto__: { pollutedViaJson: 1 },
    });
    const headers = { 'content-type': 'application/json', ...signRequest(B.store.config.librarySecret, 'm4', 'POST', '/api/sync/push', body) };
    expect((await fetch(url(A, '/api/sync/push'), { method: 'POST', headers, body })).status).toBe(200);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).pollutedViaJson).toBeUndefined();
    expect(A.replica.replica.getEntity('0000abcd').isAdmin).toBeUndefined();
    // a browser or app can't push raw ops at all
    expect((await call(A, '/api/sync/push', { method: 'POST', headers: { 'content-type': 'application/json' }, body })).status).toBe(403);
  });

  it('[6] only lets the app on this device choose book folders, and never the whole disk or home', async () => {
    const put = (n: ShelfNode, folders: string[], token = tokens.get(n)!) =>
      fetch(url(n, '/api/settings'), { method: 'PUT', headers: { 'content-type': 'application/json', 'x-shelf-token': token }, body: JSON.stringify({ folders }) });
    expect((await put(A, ['/'])).status).toBe(400);
    expect((await put(A, [os.homedir()])).status).toBe(400);
    expect((await put(A, [A.store.dataDir])).status).toBe(400);
    const browser = A.clients.issue('browser', 'test browser');
    expect((await put(A, [join(root, 'A', 'books')], browser)).status).toBe(403);
  });

  it('[8] gives each browser its own revocable token, never the library secret', async () => {
    const { code } = await json<{ code: string }>(A, '/api/pair/code');
    const r = await fetch(url(A, '/api/pair'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'Test Chrome' }) });
    const cookie = r.headers.get('set-cookie')!;
    const token = cookie.match(/shelf_token=([^;]+)/)![1];
    expect(token).not.toBe(A.store.config.librarySecret);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect((await fetch(url(A, '/api/library'), { headers: { cookie: `shelf_token=${token}` } })).status).toBe(200);
    const list = await json<{ id: string; name: string }[]>(A, '/api/clients');
    const mine = list.find((c) => c.name === 'Test Chrome')!;
    expect((await call(A, `/api/clients/${mine.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await fetch(url(A, '/api/library'), { headers: { cookie: `shelf_token=${token}` } })).status).toBe(401);
    // browsers can't manage access
    const other = A.clients.issue('browser', 'x');
    expect((await fetch(url(A, '/api/clients'), { headers: { 'x-shelf-token': other } })).status).toBe(403);
  });

  it('[8] one-time login links work once', async () => {
    const link = new URL(A.loginLink());
    const first = await fetch(url(A, link.pathname + link.search), { redirect: 'manual' });
    expect(first.status).toBe(302);
    expect(first.headers.get('set-cookie')).toMatch(/shelf_token=/);
    expect((await fetch(url(A, link.pathname + link.search), { redirect: 'manual' })).status).toBe(403);
  });

  it('[8] rotating the library key cuts off every other device and browser', async () => {
    const F = await makeNode('F', {});
    const G = await makeNode('G', {});
    await pair(G, F);
    link(F, G);
    await F.peers.tick();
    expect(F.peers.list().find((p) => p.nodeId === G.store.config.nodeId)?.paired).toBe(true);
    const browser = F.clients.issue('browser', 'old browser');
    await post(F, '/api/library-key/rotate', {});
    expect((await fetch(url(F, '/api/library'), { headers: { 'x-shelf-token': browser } })).status).toBe(401);
    link(G, F);
    await G.peers.tick();
    expect(G.peers.list().find((p) => p.nodeId === F.store.config.nodeId)?.paired).toBe(false);
    // the app itself keeps working
    expect((await call(F, '/api/library')).status).toBe(200);
  });

  it('[12] does not store blobs from a peer that fail the hash check', () => {
    const ref = `sha256:${'0'.repeat(64)}` as never;
    expect(A.blobs.putVerified(ref, Buffer.from('junk'), 'font/woff2')).toBe(false);
    expect(A.blobs.has(BlobStore.refOf(Buffer.from('junk')))).toBe(false);
  });

  it('[13] validates addresses, blob references and resource paths', async () => {
    for (const address of ['user@evil.example', 'a b', 'host:99999', 42]) {
      expect((await call(A, '/api/peers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address }) })).status).toBe(400);
    }
    expect((await call(A, '/api/blobs/..%2F..%2Fapi%2Fpair%2Fcode')).status).toBe(400);
    const id = A.library.catalog()[0].id;
    expect((await call(A, `/api/open/${id}/..%2F..%2Fpair%2Fcode`)).status).toBe(404);
  });

  it('[14] keeps the data folder and secrets readable by this user only', () => {
    expect(statSync(A.store.dataDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(A.store.dataDir, 'config.json')).mode & 0o777).toBe(0o600);
    expect(statSync(join(A.store.dataDir, 'clients.json')).mode & 0o777).toBe(0o600);
  });

  it('[17] treats carrier-grade NAT addresses as outside unless allowed', () => {
    expect(isPrivate('100.70.1.2')).toBe(false);
    expect(isPrivate('100.70.1.2', true)).toBe(true);
    expect(isPrivate('192.168.1.5')).toBe(true);
    expect(isPrivate('8.8.8.8')).toBe(false);
  });
});

function uiFixture(): string {
  const dir = join(root, 'ui-fixture');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>t</title>');
  return dir;
}

describe('performance regressions (see the 1,000-user review)', () => {
  it('saves are not slowed by reopening the op log (1,000 saves well under 10 s)', async () => {
    const id = A.library.catalog()[0].id;
    const start = performance.now();
    await Promise.all(
      Array.from({ length: 1000 }, (_, i) =>
        call(A, `/api/state/${id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ field: 'progress', value: { locator: { kind: 'page', page: i }, percent: 0.5 } }) }).then((r) => r.arrayBuffer()),
      ),
    );
    // was ~10 s on macOS when every save opened and closed ops.jsonl
    expect(performance.now() - start).toBeLessThan(5000);
  }, 30_000);

  it('batches live updates: a burst of saves to one book reaches a client as a few messages with the final state', async () => {
    const id = A.library.catalog()[0].id;
    const ws = new WebSocket(`ws://127.0.0.1:${A.port}/api/live`, { headers: { 'x-shelf-token': tokens.get(A)! } });
    const got: { entity: string; state: { progress?: { value: { locator: { page: number } } } } }[] = [];
    ws.on('message', (d) => {
      const m = JSON.parse(String(d));
      if (m.type === 'state' && m.entity === id) got.push(m);
    });
    await new Promise((r) => ws.on('open', r));
    // in order, so the last save is the one that wins (concurrent requests may arrive in any order)
    for (let i = 1; i <= 100; i++) await post(A, `/api/state/${id}`, { field: 'progress', value: { locator: { kind: 'page', page: i }, percent: 0.5 } });
    await new Promise((r) => setTimeout(r, 600));
    ws.close();
    expect(got.length).toBeGreaterThan(0);
    expect(got.length).toBeLessThan(20); // was 100: one per save
    expect(got.at(-1)!.state.progress!.value.locator.page).toBe(100);
  });
});
