import { createReadStream, createWriteStream, existsSync, realpathSync } from 'node:fs';
import { rename, rm, stat } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { join, parse as parsePath, resolve as resolvePath } from 'node:path';
import { homedir, networkInterfaces, platform } from 'node:os';
import { Readable, Transform } from 'node:stream';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import type { WebSocket } from 'ws';
import {
  BLOB_RE,
  FONTS,
  SHELVES,
  THEMES,
  isValidField,
  type BlobRef,
  type BookMeta,
  type BookState,
  type BookFormat,
  type CatalogBook,
  type FontsState,
  type LibraryEntry,
  type ShelvesState,
  type ThemesState,
  type LibraryResponse,
  type LiveMessage,
  type NodeInfo,
  type Op,
  type VersionVector,
} from '@shelfsync/core';
import { BlobStore, blobRefs } from './blobs.ts';
import {
  COOKIE,
  Clients,
  LoginLinks,
  NonceCache,
  PairingCodes,
  SIG_HEADERS,
  TOKEN_HEADER,
  TOKEN_QUERY,
  cleanIp,
  hostAllowed,
  isPrivate,
  responseProof,
  verifySignedRequest,
  type Principal,
} from './auth.ts';
import { ConfigStore } from './config.ts';
import { Library, partialHash } from './library/library.ts';
import { IMAGE_TYPES, imageType, listComicPages, readComicPage } from './library/meta.ts';
import { PersistentReplica } from './oplog.ts';
import { PeerManager, type PublicInfo } from './peers.ts';

export const VERSION = '0.1.0';
export const DEFAULT_PORT = 7878;

export interface NodeOptions {
  dataDir: string;
  port?: number;
  host?: string;
  name?: string;
  folders?: string[];
  /** built UI to serve at / */
  uiDir?: string;
  mdns?: boolean;
  syncIntervalMs?: number;
  platform?: string;
  logger?: boolean;
  /**
   * Token of this device's own app window, handed over by its launcher (Electron main,
   * the Android shell). Requests carrying it act as the app. Requests from 127.0.0.1
   * are NOT trusted by themselves: other programs and web pages can make them too.
   */
  localToken?: string;
  /** Extra host names this node may be reached by (e.g. a .local name); IPs and localhost always work. */
  allowedHosts?: string[];
  /** Accept 100.64.0.0/10 (carrier-grade NAT, Tailscale) as local. Default false. */
  allowCgnat?: boolean;
  /** Origins allowed to call the API cross-origin, e.g. the Android WebView's http://localhost. */
  corsOrigins?: string[];
}

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
    principal?: Principal;
  }
}

/** JSON without __proto__ / constructor.prototype keys (prototype-pollution guard). */
function safeJsonParse(text: string): unknown {
  return JSON.parse(text, function (key, value) {
    if (key === '__proto__' || (key === 'prototype' && typeof this === 'object' && Object.hasOwn(this, 'constructor'))) return undefined;
    return value;
  });
}

const SUB_RESOURCE = /^(file|cover|pages|pages\/\d{1,6})$/;

const IMAGE_MIME = new Set(Object.values(IMAGE_TYPES));
const FONT_MIME: Record<string, string> = {
  'font/ttf': 'font/ttf',
  'font/otf': 'font/otf',
  'font/woff': 'font/woff',
  'font/woff2': 'font/woff2',
  'application/x-font-ttf': 'font/ttf',
  'application/x-font-otf': 'font/otf',
  'application/font-woff': 'font/woff',
  'application/font-woff2': 'font/woff2',
  'font/sfnt': 'font/ttf',
};
/**
 * The only types blobs are stored and served as. Anything a browser could run as a page
 * (text/html, image/svg+xml, ...) is refused, so an uploaded or synced file can never
 * execute script on this origin.
 */
function blobType(contentType: string | undefined): string | undefined {
  const t = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (IMAGE_MIME.has(t)) return t;
  if (FONT_MIME[t]) return FONT_MIME[t];
  if (t === 'application/octet-stream') return t;
  return undefined;
}

const MIME: Record<BookFormat, string> = {
  epub: 'application/epub+zip',
  pdf: 'application/pdf',
  cbz: 'application/vnd.comicbook+zip',
  cbr: 'application/vnd.comicbook-rar',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
};


export async function createNode(opts: NodeOptions) {
  const store = new ConfigStore(opts.dataDir, { name: opts.name, folders: opts.folders });
  const cfg = () => store.config;
  const replica = new PersistentReplica(opts.dataDir, cfg().nodeId);
  const library = new Library(opts.dataDir, cfg().folders);
  const pairing = new PairingCodes();
  const clients = new Clients(opts.dataDir, opts.localToken);
  const logins = new LoginLinks();
  const nonces = new NonceCache();
  const blobs = new BlobStore(join(opts.dataDir, 'blobs'));
  let port = opts.port ?? DEFAULT_PORT;

  const publicInfo = (): PublicInfo => ({
    nodeId: cfg().nodeId,
    name: cfg().name,
    port,
    version: VERSION,
    platform: opts.platform ?? platform(),
    catalogRev: library.rev,
  });
  const nodeInfo = (): NodeInfo => {
    const { nodeId, name, port: p, version, platform: pl } = publicInfo();
    return { nodeId, name, port: p, version, platform: pl };
  };

  const peers = new PeerManager({
    dataDir: opts.dataDir,
    replica,
    self: publicInfo,
    secret: () => cfg().librarySecret,
    mdns: opts.mdns ?? true,
    intervalMs: opts.syncIntervalMs,
  });

  // forceCloseConnections: open readers (keep-alive, live sockets) must not block shutdown
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 8 * 1024 * 1024, forceCloseConnections: true });
  await app.register(fastifyCookie);
  await app.register(fastifyWebsocket);

  // Only JSON (kept raw too, so node signatures can cover the body) and the blob types.
  // No text/plain or form parsers: those are what cross-site forms and no-cors fetches send.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    req.rawBody = body as string;
    try {
      done(null, body ? safeJsonParse(body as string) : {});
    } catch {
      done(Object.assign(new Error('invalid JSON'), { statusCode: 400 }), undefined);
    }
  });

  // ---- live updates to UIs -------------------------------------------------
  const sockets = new Set<WebSocket>();
  const alive = new WeakMap<WebSocket, boolean>();
  /** A client this far behind (a sleeping phone, a stalled tab) is dropped; it reloads when it reconnects. */
  const MAX_BUFFERED = 1024 * 1024;
  const send = (msg: LiveMessage) => {
    const data = JSON.stringify(msg);
    for (const s of sockets) {
      if (s.readyState !== 1) continue;
      if (s.bufferedAmount > MAX_BUFFERED) {
        sockets.delete(s);
        s.terminate();
        continue;
      }
      s.send(data);
    }
  };
  // Changes are gathered for a moment and sent once per entity: 1,000 saves to a few books
  // become a few messages per client, not 1,000.
  const LIVE_BATCH_MS = 50;
  const dirtyEntities = new Set<string>();
  let libraryDirty = false;
  let liveTimer: NodeJS.Timeout | undefined;
  const flushLive = () => {
    liveTimer = undefined;
    if (libraryDirty) {
      libraryDirty = false;
      send({ type: 'library-changed' });
    }
    for (const entity of dirtyEntities) send({ type: 'state', entity, state: replica.replica.getEntity(entity) });
    dirtyEntities.clear();
  };
  const scheduleLive = () => void (liveTimer ??= setTimeout(flushLive, LIVE_BATCH_MS));
  const announce = (ops: Op[]) => {
    for (const o of ops) dirtyEntities.add(o.entity);
    scheduleLive();
  };
  const libraryChanged = () => {
    libraryDirty = true;
    scheduleLive();
  };
  // Dead connections (Wi-Fi dropped, phone asleep) would otherwise stay open for hours.
  const heartbeat = setInterval(() => {
    for (const s of sockets) {
      if (alive.get(s) === false) {
        sockets.delete(s);
        s.terminate();
        continue;
      }
      alive.set(s, false);
      s.ping();
    }
  }, 30_000);
  heartbeat.unref();

  // Fonts and covers referenced by synced state are fetched now, so they work later even if their device is away.
  const fetching = new Map<BlobRef, Promise<boolean>>();
  const prefetchBlobs = (ops: Op[]) => {
    for (const op of ops) for (const ref of blobRefs(op.value)) if (!blobs.has(ref)) void fetchBlobFromPeers(ref);
  };
  /** Never rejects: it runs in the background, and an unhandled rejection would stop the whole node. */
  function fetchBlobFromPeers(ref: BlobRef): Promise<boolean> {
    if (!BLOB_RE.test(ref)) return Promise.resolve(false);
    let p = fetching.get(ref);
    if (!p) {
      p = fetchBlobOnce(ref)
        .catch(() => false)
        .finally(() => fetching.delete(ref));
      fetching.set(ref, p);
    }
    return p;
  }
  const MAX_BLOB_BYTES = 20 * 1024 * 1024;
  async function fetchBlobOnce(ref: BlobRef): Promise<boolean> {
    for (const peer of peers.list().filter((p) => p.online && p.paired && p.address)) {
      const res = await peers.peerFetch(peer.address!, `/api/blobs/${ref}?local=1`, {}, 15_000).catch(() => undefined);
      if (!res?.ok) continue;
      const type = blobType(res.headers.get('content-type') ?? undefined);
      if (!type || Number(res.headers.get('content-length') ?? 0) > MAX_BLOB_BYTES) {
        void res.body?.cancel().catch(() => {});
        continue;
      }
      const data = Buffer.from(await res.arrayBuffer().catch(() => new ArrayBuffer(0)));
      if (data.length && data.length <= MAX_BLOB_BYTES && blobs.putVerified(ref, data, type)) return true;
    }
    return false;
  }
  peers.on('ops', (ops: Op[]) => {
    announce(ops);
    prefetchBlobs(ops);
  });
  peers.on('changed', () => prefetchBlobs(replica.replica.allOps().filter((o) => blobRefs(o.value).size)));
  peers.on('changed', libraryChanged);
  library.on('changed', () => {
    libraryChanged();
    peers.tick().catch(() => {}); // let peers learn the new catalogRev quickly
  });

  // ---- network & auth guards ----------------------------------------------
  const cors = new Set(opts.corsOrigins ?? []);
  const originOk = (origin: string, host: string | undefined) => cors.has(origin) || origin === `http://${host}` || origin === `https://${host}`;

  app.addHook('onRequest', async (req, reply) => {
    if (!isPrivate(req.ip, opts.allowCgnat)) return reply.code(403).send({ error: 'local network only' });
    // DNS rebinding: the page must have asked for this device by its own name/IP.
    if (!hostAllowed(req.headers.host, opts.allowedHosts)) return reply.code(421).send({ error: 'unknown host name' });
    const origin = req.headers.origin;
    if (origin && cors.has(origin)) {
      reply.header('access-control-allow-origin', origin).header('vary', 'origin');
      reply.header('access-control-expose-headers', 'content-range,content-length,accept-ranges');
      if (req.method === 'OPTIONS') {
        return reply
          .header('access-control-allow-methods', 'GET,POST,PUT,DELETE')
          .header('access-control-allow-headers', `content-type,range,${TOKEN_HEADER}`)
          .code(204)
          .send();
      }
    }
    // Cross-site requests and WebSocket hijacking: anything that changes state, and live
    // updates, must come from this node's own pages (or the app shell's origin).
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.headers.upgrade?.toLowerCase() === 'websocket';
    if (mutating && origin && !originOk(origin, req.headers.host)) return reply.code(403).send({ error: 'cross-site request refused' });
  });

  const PUBLIC = new Set(['/api/info', '/api/me', '/api/pair', '/api/login']);
  /** Who is calling: another node of this library (signed), this device's app, or a paired browser. */
  function principalOf(req: FastifyRequest): Principal | undefined {
    if (req.headers[SIG_HEADERS.sig]) {
      const node = verifySignedRequest(req, cfg().librarySecret, nonces, req.rawBody);
      return node ? { kind: 'node', id: node } : undefined;
    }
    const h = req.headers[TOKEN_HEADER];
    const q = (req.query as Record<string, unknown> | undefined)?.[TOKEN_QUERY];
    const token = (Array.isArray(h) ? h[0] : h) ?? req.cookies?.[COOKIE] ?? (typeof q === 'string' ? q : undefined);
    return clients.check(token);
  }
  // After the body is parsed: node signatures cover it.
  app.addHook('preHandler', async (req, reply) => {
    const path = req.url.split('?')[0];
    if (!path.startsWith('/api/')) return;
    req.principal = principalOf(req);
    if (PUBLIC.has(path)) return;
    if (!req.principal) return reply.code(401).send({ error: 'not paired' });
  });

  /** Route guard: only these kinds of caller. */
  const only = (...kinds: Principal['kind'][]) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      if (!req.principal || !kinds.includes(req.principal.kind)) {
        return reply.code(403).send({ error: kinds.includes('app') && kinds.length === 1 ? 'only the app on this device can do that' : 'not allowed' });
      }
    };
  const appOnly = { preHandler: only('app') };
  const nodeOnly = { preHandler: only('node') };

  app.addHook('onSend', async (req, reply, payload) => {
    // A node answering a node proves it knows the secret too (see PeerManager.peerFetch).
    if (req.principal?.kind === 'node') {
      const nonce = req.headers[SIG_HEADERS.nonce];
      if (typeof nonce === 'string') reply.header(SIG_HEADERS.proof, responseProof(cfg().librarySecret, nonce));
    }
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    const type = String(reply.getHeader('content-type') ?? '');
    if (req.url.startsWith('/api/')) {
      // API answers (book files, covers, blobs) are data, never documents that may run script.
      reply.header('content-security-policy', "default-src 'none'; sandbox");
    } else if (type.startsWith('text/html')) {
      reply.header(
        'content-security-policy',
        [
          "default-src 'self'",
          "script-src 'self' 'wasm-unsafe-eval'",
          "style-src 'self' 'unsafe-inline'",
          "img-src 'self' data: blob:",
          "font-src 'self' data: blob:",
          "connect-src 'self'",
          "frame-src 'self' blob:",
          "worker-src 'self' blob:",
          "media-src 'self' blob:",
          "object-src 'none'",
          "base-uri 'self'",
          "form-action 'self'",
          "frame-ancestors 'none'",
        ].join('; '),
      );
    }
    return payload;
  });

  // ---- public ---------------------------------------------------------------
  app.get('/api/info', async () => publicInfo());
  app.get('/api/me', async (req) => ({
    authorized: !!req.principal && req.principal.kind !== 'node',
    role: req.principal?.kind,
    self: nodeInfo(),
  }));

  const clientName = (req: FastifyRequest, given?: unknown) => {
    if (typeof given === 'string' && given.trim()) return given.trim();
    const ua = req.headers['user-agent'] ?? '';
    const os = /iPad/.test(ua) ? 'iPad' : /iPhone/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'Linux';
    const br = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
    return `${br} on ${os} (${cleanIp(req.ip)})`;
  };
  const setClientCookie = (reply: FastifyReply, token: string) =>
    reply.setCookie(COOKIE, token, { path: '/', httpOnly: true, sameSite: 'strict', maxAge: 400 * 24 * 3600 });

  app.post<{ Body: { code?: string; node?: boolean; name?: string } }>('/api/pair', async (req, reply) => {
    if (!pairing.redeem(String(req.body?.code ?? ''))) return reply.code(403).send({ error: 'invalid or expired code' });
    // Another app joining the library needs the library secret to sign its requests.
    if (req.body.node) return { secret: cfg().librarySecret, libraryId: cfg().libraryId };
    // A browser gets a token of its own, which can be revoked without touching anything else.
    setClientCookie(reply, clients.issue('browser', clientName(req, req.body.name)));
    return { ok: true };
  });

  /** One-time link from this device's own app or console: logs that browser in as the app. */
  app.get<{ Querystring: { c?: string } }>('/api/login', async (req, reply) => {
    if (!req.query.c || !logins.redeem(req.query.c)) return reply.code(403).type('text/plain').send('This link has expired. Open a new one from the ShelfSync app.');
    setClientCookie(reply, clients.issue('app', clientName(req)));
    return reply.redirect('/');
  });

  // ---- pairing (authorized) -------------------------------------------------
  app.get('/api/pair/code', { preHandler: only('app', 'browser') }, async () => pairing.issue());

  /** Make this node join the library of the node at `address`. */
  app.post<{ Body: { address: string; code: string } }>('/api/join', appOnly, async (req, reply) => {
    const address = normalizeAddress(req.body?.address);
    if (!address) return reply.code(400).send({ error: 'enter an address like 192.168.1.20 or 192.168.1.20:7878' });
    const res = await fetch(`http://${address}/api/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: String(req.body.code ?? ''), node: true }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => undefined);
    if (!res) return reply.code(502).send({ error: `could not reach ${address}` });
    if (!res.ok) return reply.code(403).send({ error: 'invalid or expired code' });
    const { secret, libraryId } = (await res.json()) as { secret?: unknown; libraryId?: unknown };
    if (typeof secret !== 'string' || !/^[0-9a-f]{64}$/.test(secret) || typeof libraryId !== 'string') return reply.code(502).send({ error: 'unexpected answer' });
    store.update({ librarySecret: secret, libraryId });
    peers.addCandidate(address);
    return { ok: true };
  });

  // ---- access management (this device's app only) --------------------------------
  app.get('/api/clients', appOnly, async () => clients.list());
  app.delete<{ Params: { id: string } }>('/api/clients/:id', appOnly, async (req, reply) =>
    clients.revoke(req.params.id) ? { ok: true } : reply.code(404).send({ error: 'no such browser' }),
  );
  /**
   * New library secret: every other device and browser loses access and has to pair again.
   * For a lost phone or a device you no longer trust.
   */
  app.post('/api/library-key/rotate', appOnly, async () => {
    store.update({ librarySecret: randomBytes(32).toString('hex'), libraryId: randomUUID() });
    clients.revokeAll();
    for (const p of peers.list()) peers.forget(p.nodeId);
    libraryChanged();
    return { ok: true };
  });

  // ---- settings -------------------------------------------------------------
  app.get('/api/settings', async () => ({
    name: cfg().name,
    folders: cfg().folders,
    nodeId: cfg().nodeId,
    // where other devices can open this node in a browser
    urls: lanAddresses().map((ip) => `http://${ip}:${port}`),
  }));
  app.put<{ Body: { name?: string; folders?: string[] } }>('/api/settings', appOnly, async (req, reply) => {
    const { name, folders } = req.body ?? {};
    if (folders !== undefined) {
      if (!Array.isArray(folders) || folders.some((f) => typeof f !== 'string')) return reply.code(400).send({ error: 'folders must be a list of paths' });
      const checked: string[] = [];
      for (const f of folders) {
        const problem = folderProblem(f, opts.dataDir);
        if (problem) return reply.code(400).send({ error: problem });
        checked.push(realpathSync(resolvePath(f)));
      }
      store.update({ folders: [...new Set(checked)] });
      await library.setFolders(cfg().folders);
    }
    if (typeof name === 'string' && name.trim()) store.update({ name: name.trim().slice(0, 60) });
    libraryChanged();
    return { name: cfg().name, folders: cfg().folders };
  });
  app.post('/api/rescan', async () => {
    await library.scan();
    return { count: library.catalog().length };
  });

  // ---- peers ----------------------------------------------------------------
  app.get('/api/peers', async () => peers.list());
  app.post<{ Body: { address: string } }>('/api/peers', async (req, reply) => {
    const address = normalizeAddress(req.body?.address);
    if (!address) return reply.code(400).send({ error: 'enter an address like 192.168.1.20 or 192.168.1.20:7878' });
    peers.addCandidate(address);
    return { ok: true };
  });
  app.delete<{ Params: { nodeId: string } }>('/api/peers/:nodeId', async (req) => {
    peers.forget(req.params.nodeId);
    return { ok: true };
  });

  // ---- sync -----------------------------------------------------------------
  app.post<{ Body: { vv: VersionVector; port?: number; catalogRev?: number } }>('/api/sync', nodeOnly, async (req) => {
    // a node that syncs with us is a peer we can sync back with, even if mDNS missed it
    const p = Number(req.body?.port);
    if (Number.isInteger(p) && p > 0 && p < 65536) peers.noteInbound(`${cleanIp(req.ip)}:${p}`, req.body.catalogRev);
    return { ops: replica.replica.opsSince(req.body.vv ?? {}), vv: replica.replica.versionVector() };
  });
  app.post<{ Body: { ops: Op[] } }>('/api/sync/push', nodeOnly, async (req) => {
    const fresh = peers.receive(req.body.ops ?? []);
    return { accepted: fresh.length };
  });

  // ---- reading state (from UIs) --------------------------------------------
  app.get('/api/state', async () => replica.replica.getState());
  /** Write one field of a book (progress, annotation:<id>, meta, ...) or of a collection (@shelves, @themes, @fonts). */
  app.post<{ Params: { entity: string }; Body: { field: string; value: unknown } }>(
    '/api/state/:entity',
    async (req, reply) => {
      const { entity } = req.params;
      const { field, value } = req.body ?? {};
      if (typeof field !== 'string' || !isValidField(entity, field)) return reply.code(400).send({ error: `can't write ${field} on ${entity}` });
      let v = value ?? null;
      if (field === 'progress' && v) {
        v = { ...(v as object), device: cfg().nodeId, deviceName: (v as { deviceName?: string }).deviceName ?? cfg().name };
      }
      const op = replica.write(entity, field, v);
      announce([op]);
      peers.broadcast([op]);
      return replica.replica.getEntity(entity);
    },
  );

  /**
   * Restore from a backup file: fills in fields this library doesn't have yet.
   * Anything already present (possibly newer, from another device) is kept.
   */
  app.post<{ Body: { state: Record<string, Record<string, unknown>> } }>('/api/import', { bodyLimit: 64 * 1024 * 1024 }, async (req, reply) => {
    const state = req.body?.state;
    if (!state || typeof state !== 'object') return reply.code(400).send({ error: 'expected { state }' });
    const ops: Op[] = [];
    for (const [entity, fields] of Object.entries(state)) {
      if (!fields || typeof fields !== 'object') continue;
      const have = replica.replica.getEntity(entity);
      for (const [field, value] of Object.entries(fields)) {
        if (value == null || !isValidField(entity, field) || have[field]) continue;
        ops.push(replica.write(entity, field, value));
      }
    }
    if (ops.length) {
      announce(ops);
      peers.broadcast(ops);
    }
    return { written: ops.length };
  });

  // ---- offline copies (apps) -------------------------------------------------
  // A download runs in the background: a big book over Wi-Fi can take longer than any HTTP
  // request may stay open. GET /api/offline lists what's downloading, with progress.
  type Job = { received: number; total: number; error?: string; done: Promise<void> };
  const jobs = new Map<string, Job>();
  async function downloadCopy(id: string, job: Job) {
    const peer = peers.holderOf(id);
    const info = peers.catalogs().flatMap((c) => c.catalog).find((b) => b.id === id);
    if (!peer || !info) throw Object.assign(new Error('no online device has this book'), { statusCode: 404 });
    job.total = info.size;
    const res = await peers.peerFetch(peer.address, `/api/books/${encodeURIComponent(id)}/file`, {}, 60 * 60_000);
    if (!res.ok || !res.body) throw Object.assign(new Error(`${peer.name} could not send the book (${res.status})`), { statusCode: 502 });
    const safe = info.title.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').slice(0, 80).trim() || 'book';
    const dest = join(library.offlineDir, `${safe} [${id.slice(0, 8)}].${info.format}`);
    const tmp = `${dest}.part`;
    const count = new Transform({
      transform(chunk: Buffer, _enc, done) {
        job.received += chunk.length;
        done(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(res.body as never), count, createWriteStream(tmp));
      const st = await stat(tmp);
      if ((await partialHash(tmp, st.size)) !== id) throw Object.assign(new Error('the downloaded copy did not match; try again'), { statusCode: 502 });
      await rename(tmp, dest);
    } finally {
      await rm(tmp, { force: true });
    }
    await library.scan();
  }
  /** Start (or join) the download of a book from whichever device holds it. */
  function startDownload(id: string): Job {
    const running = jobs.get(id);
    if (running && !running.error) return running;
    const job = { received: 0, total: 0 } as Job;
    job.done = downloadCopy(id, job).then(
      () => void jobs.delete(id),
      (e: Error & { statusCode?: number }) => {
        job.error = e.message;
        setTimeout(() => jobs.get(id) === job && jobs.delete(id), 5 * 60_000); // let the UI show why, then forget
        throw e;
      },
    );
    job.done.catch(() => {}); // reported through GET /api/offline
    jobs.set(id, job);
    return job;
  }
  app.get('/api/offline', async () => [...jobs].map(([id, j]) => ({ id, received: j.received, total: j.total, error: j.error })));
  app.post<{ Params: { id: string }; Querystring: { wait?: string } }>('/api/offline/:id', async (req, reply) => {
    const { id } = req.params;
    if (library.get(id)) return { ok: true, already: true };
    if (!peers.holderOf(id)) return reply.code(404).send({ error: 'no online device has this book' });
    const job = startDownload(id);
    if (!req.query.wait) return { ok: true, started: true };
    try {
      await job.done;
      return { ok: true };
    } catch (e) {
      return reply.code((e as { statusCode?: number }).statusCode ?? 500).send({ error: (e as Error).message });
    }
  });
  app.delete<{ Params: { id: string } }>('/api/offline/:id', async (req, reply) => {
    const book = library.get(req.params.id);
    if (!book?.offline) return reply.code(400).send({ error: 'this book is not a downloaded copy' });
    await rm(book.path, { force: true });
    await library.scan();
    return { ok: true };
  });

  // ---- blobs (fonts, custom covers) ----------------------------------------
  app.addContentTypeParser(/^(image|font)\/|^application\/(octet-stream|font|x-font)/, { parseAs: 'buffer', bodyLimit: 20 * 1024 * 1024 }, (_req, body, done) =>
    done(null, body),
  );
  app.put('/api/blobs', async (req, reply) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) return reply.code(400).send({ error: 'send the file as the request body' });
    const type = blobType(req.headers['content-type']);
    if (!type) return reply.code(415).send({ error: 'only JPEG, PNG, GIF, WebP, AVIF images and TTF, OTF, WOFF fonts can be stored' });
    return { ref: blobs.put(req.body, type) };
  });
  app.get<{ Params: { ref: string }; Querystring: { local?: string } }>('/api/blobs/:ref', async (req, reply) => {
    const ref = req.params.ref as BlobRef;
    if (!BLOB_RE.test(ref)) return reply.code(400).send({ error: 'not a blob reference' });
    if (!blobs.has(ref) && !req.query.local) await fetchBlobFromPeers(ref);
    const b = blobs.get(ref);
    if (!b) return reply.code(404).send({ error: 'not found on any online device' });
    reply.header('cache-control', 'private, max-age=31536000, immutable');
    return sendFileWithRange(b.path, blobType(b.type) ?? 'application/octet-stream', req, reply);
  });

  app.get('/api/live', { websocket: true }, (socket) => {
    sockets.add(socket);
    alive.set(socket, true);
    socket.on('pong', () => alive.set(socket, true));
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
  });

  // ---- library --------------------------------------------------------------
  app.get('/api/catalog', nodeOnly, async () => library.catalog());

  app.get('/api/library', async (): Promise<LibraryResponse> => {
    const self = nodeInfo();
    const entries = new Map<string, LibraryEntry>();
    const add = (b: CatalogBook, holder: string, online: boolean, local: boolean) => {
      const e = entries.get(b.id);
      if (e) {
        e.holders.push(holder);
        e.available ||= online;
        e.local ||= local;
        e.hasCover ||= b.hasCover;
      } else {
        const state = replica.replica.getEntity<BookState>(b.id);
        const meta: BookMeta = state.meta?.value ?? {};
        entries.set(b.id, {
          ...b,
          original: { title: b.title, author: b.author, series: b.series, seriesIndex: b.seriesIndex },
          // the user's edits win over what was extracted from the file
          title: meta.title || b.title,
          author: meta.author ?? b.author,
          series: meta.series ?? b.series,
          seriesIndex: meta.seriesIndex ?? b.seriesIndex,
          holders: [holder],
          available: online,
          local,
          offline: local ? library.get(b.id)?.offline : undefined,
          state,
        });
      }
    };
    for (const b of library.catalog()) add(b, self.nodeId, true, true);
    for (const { peer, catalog } of peers.catalogs()) for (const b of catalog) add(b, peer.nodeId, peer.online, false);
    return {
      self,
      peers: peers.list(),
      books: [...entries.values()],
      shelves: replica.replica.getEntity<ShelvesState>(SHELVES),
      themes: replica.replica.getEntity<ThemesState>(THEMES),
      fonts: replica.replica.getEntity<FontsState>(FONTS),
    };
  });

  // Peer-facing: only books stored on this device.
  app.get<{ Params: { id: string; '*': string } }>('/api/books/:id/*', nodeOnly, async (req, reply) => {
    if (!SUB_RESOURCE.test(req.params['*'])) return reply.code(404).send({ error: 'unknown resource' });
    const book = library.get(req.params.id);
    if (!book) return reply.code(404).send({ error: 'not on this device' });
    return serveResource(book.id, req.params['*'], req, reply);
  });

  // UI-facing: from this device if possible, otherwise streamed through from a peer that has it.
  app.get<{ Params: { id: string; '*': string } }>('/api/open/:id/*', async (req, reply) => {
    const { id } = req.params;
    const sub = req.params['*'];
    if (!SUB_RESOURCE.test(sub)) return reply.code(404).send({ error: 'unknown resource' });
    if (library.get(id)) return serveResource(id, sub, req, reply);
    const peer = peers.holderOf(id);
    if (!peer) return reply.code(404).send({ error: 'no online device has this book' });
    const headers: Record<string, string> = {};
    if (req.headers.range) headers.range = req.headers.range;
    const res = await peers
      .peerFetch(peer.address, `/api/books/${encodeURIComponent(id)}/${sub}`, { headers }, 15_000)
      .catch(() => undefined);
    if (!res) return reply.code(502).send({ error: `${peer.name} did not answer` });
    reply.code(res.status);
    for (const h of ['content-length', 'content-range', 'accept-ranges', 'cache-control']) {
      const v = res.headers.get(h);
      if (v) reply.header(h, v);
    }
    // never pass on a type that a browser would run (the other device may not be ours to trust blindly)
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    const ok = new Set([...Object.values(MIME).map((m) => m.split(';')[0]), ...IMAGE_MIME, 'application/json']);
    reply.header('content-type', ok.has(type) ? res.headers.get('content-type')! : 'application/octet-stream');
    if (!res.body) return reply.send();
    return reply.send(Readable.fromWeb(res.body as never));
  });

  const pageCache = new Map<string, string[]>();
  async function comicPageList(id: string): Promise<string[]> {
    const book = library.get(id)!;
    let pages = pageCache.get(id);
    if (!pages) {
      pages = await listComicPages(book.path, book.format);
      if (pageCache.size > 20) pageCache.delete(pageCache.keys().next().value!);
      pageCache.set(id, pages);
    }
    return pages;
  }

  async function serveResource(id: string, sub: string, req: FastifyRequest, reply: FastifyReply) {
    const book = library.get(id)!;
    if (sub === 'file') return sendFileWithRange(book.path, MIME[book.format], req, reply);
    if (sub === 'cover') {
      const p = library.coverPath(id);
      if (!book.hasCover || !existsSync(p)) return reply.code(404).send({ error: 'no cover' });
      reply.header('cache-control', 'public, max-age=86400');
      // the type comes from the book file: only real image types are passed on
      return sendFileWithRange(p, IMAGE_MIME.has(book.coverType ?? '') ? book.coverType! : 'application/octet-stream', req, reply);
    }
    if (book.format === 'cbz' || book.format === 'cbr') {
      const pages = await comicPageList(id);
      if (sub === 'pages') return { count: pages.length };
      const m = sub.match(/^pages\/(\d+)$/);
      if (m) {
        const name = pages[Number(m[1])];
        const data = name && (await readComicPage(book.path, book.format, name));
        if (!data) return reply.code(404).send({ error: 'no such page' });
        return reply.header('content-type', imageType(name)).header('cache-control', 'private, max-age=3600').send(data);
      }
    }
    return reply.code(404).send({ error: 'unknown resource' });
  }

  // ---- UI -------------------------------------------------------------------
  if (opts.uiDir && existsSync(opts.uiDir)) {
    await app.register(fastifyStatic, { root: opts.uiDir });
    app.setNotFoundHandler((req, reply) =>
      req.url.startsWith('/api/') ? reply.code(404).send({ error: 'not found' }) : reply.sendFile('index.html'),
    );
  }

  return {
    app,
    blobs,
    library,
    peers,
    replica,
    store,
    get port() {
      return port;
    },
    /** A one-time link that logs a browser on this device in as the app (10 minutes). */
    loginLink(): string {
      return `http://127.0.0.1:${port}/api/login?c=${logins.issue()}`;
    },
    clients,
    async start() {
      await app.listen({ port, host: opts.host ?? '0.0.0.0' });
      const addr = app.server.address();
      if (addr && typeof addr === 'object') port = addr.port;
      await library.start();
      peers.start();
      return port;
    },
    async stop() {
      clients.flush();
      clearInterval(heartbeat);
      clearTimeout(liveTimer);
      for (const s of sockets) s.terminate();
      await peers.stop();
      await library.stop();
      await app.close();
      replica.close();
    },
  };
}

export type ShelfNode = Awaited<ReturnType<typeof createNode>>;

export function lanAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i!.address);
}

/** "192.168.1.20", "http://pc.local:7878/" -> "host:port"; undefined if it isn't a plain host. */
function normalizeAddress(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  const a = input.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const withPort = /:\d{1,5}$/.test(a) ? a : `${a}:${DEFAULT_PORT}`;
  const m = withPort.match(/^([A-Za-z0-9.-]{1,253}|\[[0-9a-fA-F:]+\]):(\d{1,5})$/);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 65535) return undefined;
  return withPort;
}

const SYSTEM_DIRS = ['/bin', '/boot', '/dev', '/etc', '/lib', '/proc', '/sbin', '/sys', '/usr', '/var', '/private', '/System', '/Library', '/Applications', '/system', '/data'];
/**
 * Book folders are served to every paired device, so they must be folders of books:
 * not the whole disk, a home folder, system folders or ShelfSync's own data.
 */
export function folderProblem(folder: string, dataDir: string): string | undefined {
  if (!folder.trim()) return 'empty folder path';
  if (!existsSync(folder)) return `folder not found: ${folder}`;
  let real: string;
  try {
    real = realpathSync(resolvePath(folder));
  } catch {
    return `can't open ${folder}`;
  }
  const home = (() => {
    try {
      return realpathSync(homedir());
    } catch {
      return homedir();
    }
  })();
  if (real === parsePath(real).root) return 'Choose a folder of books, not the whole disk.';
  if (real === home) return 'Choose a folder of books inside your home folder, not the home folder itself.';
  if (SYSTEM_DIRS.some((d) => real === d || real.startsWith(`${d}/`)) && !real.startsWith('/storage/') && !real.startsWith('/sdcard') && !real.startsWith(`${home}/`)) {
    return 'System folders can\'t be shared.';
  }
  const data = (() => {
    try {
      return realpathSync(dataDir);
    } catch {
      return resolvePath(dataDir);
    }
  })();
  if (real === data || real.startsWith(`${data}/`) || data.startsWith(`${real}/`)) return "That folder contains ShelfSync's own data.";
  return undefined;
}

async function sendFileWithRange(path: string, type: string, req: FastifyRequest, reply: FastifyReply) {
  const { size } = await stat(path);
  reply.header('accept-ranges', 'bytes').header('content-type', type);
  const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  if (range && (range[1] || range[2])) {
    let start: number;
    let end: number;
    if (range[1]) {
      start = Number(range[1]);
      end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    } else {
      start = Math.max(0, size - Number(range[2]));
      end = size - 1;
    }
    if (start > end || start >= size) {
      return reply.code(416).header('content-range', `bytes */${size}`).send();
    }
    reply.code(206).header('content-range', `bytes ${start}-${end}/${size}`).header('content-length', end - start + 1);
    return reply.send(createReadStream(path, { start, end }));
  }
  reply.header('content-length', size);
  return reply.send(createReadStream(path));
}
