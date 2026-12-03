import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import type { FastifyRequest } from 'fastify';
import { readJson, writeJsonAtomic } from './config.ts';

/** Cookie holding a browser's own client token (never the library secret). */
export const COOKIE = 'shelf_token';
/** Header with a client token: the Android app, scripts, tests. */
export const TOKEN_HEADER = 'x-shelf-token';
/** Query parameter with a client token, for <img>/<iframe> URLs that can't carry headers (Android app only). */
export const TOKEN_QUERY = 'k';

// Signed node-to-node requests: the library secret itself never goes over the network.
export const SIG_HEADERS = { node: 'x-shelf-node', ts: 'x-shelf-ts', nonce: 'x-shelf-nonce', body: 'x-shelf-body', sig: 'x-shelf-sig', proof: 'x-shelf-proof' } as const;
/** Devices' clocks may disagree; signed requests older or newer than this are refused. */
export const SIG_WINDOW_MS = 24 * 3600_000;

export function cleanIp(ip: string): string {
  return ip.replace(/^::ffff:/, '');
}

export function isLoopback(ip: string): boolean {
  const a = cleanIp(ip);
  return a === '::1' || a.startsWith('127.');
}

const ipv4ToInt = (a: string) => a.split('.').reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;

/** True if `ip` is on the same subnet as one of this device's interfaces. */
export function onLocalSubnet(ip: string): boolean {
  const a = cleanIp(ip);
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(a)) return false;
  const target = ipv4ToInt(a);
  for (const i of Object.values(networkInterfaces()).flat()) {
    if (!i || i.family !== 'IPv4' || i.internal) continue;
    const mask = ipv4ToInt(i.netmask);
    if ((ipv4ToInt(i.address) & mask) === (target & mask)) return true;
  }
  return false;
}

/**
 * Only answer devices on the local network, never the internet: private
 * ranges, plus anything on this device's own subnet (some home and office
 * networks use non-standard ranges). The carrier-grade NAT range (100.64/10,
 * also used by Tailscale) is opt-in: on mobile data it can contain strangers.
 */
export function isPrivate(ip: string, allowCgnat = false): boolean {
  const a = cleanIp(ip);
  if (isLoopback(a)) return true;
  const m = a.match(/^(\d+)\.(\d+)\./);
  if (m) {
    const [x, y] = [Number(m[1]), Number(m[2])];
    if (x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254)) return true;
    if (allowCgnat && x === 100 && y >= 64 && y <= 127) return true;
    return onLocalSubnet(a);
  }
  return /^(fc|fd|fe80)/i.test(a);
}

/** IPv4 and IPv6 addresses of this device (for the Host allow-list). */
export function ownAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((i): i is NonNullable<typeof i> => !!i)
    .map((i) => i.address.replace(/%.*$/, ''));
}

/**
 * DNS-rebinding guard: a request must name this device by IP, localhost or one of the
 * configured names. A web page that rebinds evil.example to 127.0.0.1 still sends
 * "Host: evil.example", so it is refused.
 */
export function hostAllowed(host: string | undefined, extra: string[] = []): boolean {
  if (!host) return false;
  const name = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.replace(/:\d+$/, '');
  const n = name.toLowerCase();
  if (n === 'localhost' || n === '127.0.0.1' || n === '::1') return true;
  if (extra.map((e) => e.toLowerCase()).includes(n)) return true;
  return ownAddresses().includes(n);
}

export function safeEqual(a: string | undefined, b: string): boolean {
  if (typeof a !== 'string' || !a) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
export const bodyHash = (body: string | Buffer | undefined) => sha256(body ?? '');

// ---- node-to-node signatures ------------------------------------------------------

function signature(secret: string, parts: string[]): string {
  return createHmac('sha256', secret).update(parts.join('\n')).digest('hex');
}

/** Headers proving a request comes from a node that knows the library secret. */
export function signRequest(secret: string, nodeId: string, method: string, path: string, body?: string): Record<string, string> {
  const ts = String(Date.now());
  const nonce = randomBytes(16).toString('hex');
  const bh = bodyHash(body);
  return {
    [SIG_HEADERS.node]: nodeId,
    [SIG_HEADERS.ts]: ts,
    [SIG_HEADERS.nonce]: nonce,
    [SIG_HEADERS.body]: bh,
    [SIG_HEADERS.sig]: signature(secret, ['req', method.toUpperCase(), path, ts, nonce, bh, nodeId]),
  };
}

/** The answering node's proof that it knows the secret too (bound to the request's nonce). */
export const responseProof = (secret: string, nonce: string) => signature(secret, ['res', nonce]);

/** Remembers recent nonces so a captured signed request can't be replayed. */
export class NonceCache {
  private seen = new Map<string, number>();
  use(nonce: string, now = Date.now()): boolean {
    if (this.seen.size > 200_000 || this.seen.size % 1000 === 0) {
      for (const [n, exp] of this.seen) if (exp < now) this.seen.delete(n);
    }
    if (this.seen.has(nonce)) return false;
    this.seen.set(nonce, now + 2 * SIG_WINDOW_MS);
    return true;
  }
}

const header = (req: FastifyRequest, name: string) => {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
};

/** The node id behind a validly signed request, or undefined. */
export function verifySignedRequest(req: FastifyRequest, secret: string, nonces: NonceCache, rawBody: string | Buffer | undefined): string | undefined {
  const node = header(req, SIG_HEADERS.node);
  const ts = header(req, SIG_HEADERS.ts);
  const nonce = header(req, SIG_HEADERS.nonce);
  const bh = header(req, SIG_HEADERS.body);
  const sig = header(req, SIG_HEADERS.sig);
  if (!node || !ts || !nonce || !bh || !sig || !/^[0-9a-f]{32}$/.test(nonce)) return undefined;
  if (!/^\d{1,16}$/.test(ts) || Math.abs(Date.now() - Number(ts)) > SIG_WINDOW_MS) return undefined;
  if (bh !== bodyHash(rawBody)) return undefined;
  if (!safeEqual(sig, signature(secret, ['req', req.method.toUpperCase(), req.url, ts, nonce, bh, node]))) return undefined;
  if (!nonces.use(nonce)) return undefined;
  return node;
}

// ---- clients (app windows and paired browsers) -------------------------------------

export type ClientKind = 'app' | 'browser';
export interface ClientRecord {
  id: string;
  kind: ClientKind;
  name: string;
  createdAt: number;
  lastSeen?: number;
}
export type Principal = { kind: 'node'; id: string } | { kind: ClientKind; id: string };

/**
 * Every browser or app window gets its own random token at pairing. Only a hash is
 * stored, so the file can't be used to log in; each one can be revoked on its own.
 */
export class Clients {
  private readonly file: string;
  private records: Record<string, ClientRecord>; // by sha256(token)
  private dirty = false;

  constructor(
    dataDir: string,
    /** Token of this device's own app window (Electron/Android), from its launcher. Not stored. */
    private readonly localToken?: string,
  ) {
    this.file = join(dataDir, 'clients.json');
    this.records = readJson<Record<string, ClientRecord>>(this.file, {});
    setInterval(() => this.flush(), 60_000).unref();
  }

  issue(kind: ClientKind, name: string): string {
    const token = randomBytes(32).toString('hex');
    this.records[sha256(token)] = { id: randomUUID(), kind, name: name.slice(0, 80) || 'Browser', createdAt: Date.now() };
    this.save();
    return token;
  }

  check(token: string | undefined): Principal | undefined {
    if (!token || token.length > 128) return undefined;
    if (this.localToken && safeEqual(token, this.localToken)) return { kind: 'app', id: 'local-app' };
    const r = this.records[sha256(token)];
    if (!r) return undefined;
    const now = Date.now();
    if (!r.lastSeen || now - r.lastSeen > 3600_000) {
      r.lastSeen = now;
      this.dirty = true;
    }
    return { kind: r.kind, id: r.id };
  }

  list(): ClientRecord[] {
    return Object.values(this.records).sort((a, b) => a.createdAt - b.createdAt);
  }

  revoke(id: string): boolean {
    const key = Object.keys(this.records).find((k) => this.records[k].id === id);
    if (!key) return false;
    delete this.records[key];
    this.save();
    return true;
  }

  revokeAll(): void {
    this.records = {};
    this.save();
  }

  private save() {
    writeJsonAtomic(this.file, this.records, 0o600);
    this.dirty = false;
  }

  flush() {
    if (this.dirty) this.save();
  }
}

/** Short-lived 6-digit code shown on a paired device; entered on a new one. */
export class PairingCodes {
  private current?: { code: string; expiresAt: number; failures: number };

  issue(): { code: string; expiresAt: number } {
    if (!this.current || this.current.expiresAt < Date.now()) {
      this.current = { code: String(randomInt(0, 1_000_000)).padStart(6, '0'), expiresAt: Date.now() + 5 * 60_000, failures: 0 };
    }
    return { code: this.current.code, expiresAt: this.current.expiresAt };
  }

  /** Single use; 5 wrong guesses burn the code. */
  redeem(code: string): boolean {
    const c = this.current;
    if (!c || c.expiresAt < Date.now()) return false;
    if (safeEqual(code, c.code)) {
      this.current = undefined;
      return true;
    }
    if (++c.failures >= 5) this.current = undefined;
    return false;
  }
}

/**
 * One-time login links for this device's own user (the tray's "Open in browser",
 * the standalone server's start-up message). Long random codes, 10 minutes, single use.
 */
export class LoginLinks {
  private codes = new Map<string, number>();
  issue(): string {
    const code = randomBytes(24).toString('hex');
    this.codes.set(code, Date.now() + 10 * 60_000);
    return code;
  }
  redeem(code: string): boolean {
    const exp = this.codes.get(code);
    this.codes.delete(code);
    return !!exp && exp > Date.now();
  }
}
