import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { Bonjour, type Browser, type Service } from 'bonjour-service';
import type { CatalogBook, Op, PeerStatus, VersionVector } from '@shelfsync/core';
import { readJson, writeJsonAtomic } from './config.ts';
import type { PersistentReplica } from './oplog.ts';
import { SIG_HEADERS, responseProof, safeEqual, signRequest } from './auth.ts';

export const MDNS_TYPE = 'shelfsync';

/** The peer answered, but couldn't prove it knows the library secret. */
export class ImpostorError extends Error {}

/** What /api/info returns. */
export interface PublicInfo {
  nodeId: string;
  name: string;
  port: number;
  version: string;
  platform: string;
  catalogRev: number;
}

interface PeerRecord {
  nodeId: string;
  name: string;
  platform?: string;
  address: string;
  lastSeen?: number;
  paired: boolean;
  online: boolean;
  catalog: CatalogBook[];
  catalogRev: number;
}

interface PeerDeps {
  dataDir: string;
  replica: PersistentReplica;
  self: () => PublicInfo;
  secret: () => string;
  mdns: boolean;
  intervalMs?: number;
}

/**
 * Finds other nodes (mDNS, remembered addresses, manual adds, inbound syncs),
 * keeps their catalogs, and runs anti-entropy with every paired one.
 * Events: 'ops' (new ops learned from peers), 'changed' (peers or catalogs changed).
 */
export class PeerManager extends EventEmitter {
  private peers = new Map<string, PeerRecord>();
  private candidates = new Set<string>();
  private inFlight = new Map<string, Promise<void>>();
  private timer?: NodeJS.Timeout;
  private bonjour?: Bonjour;
  private browser?: Browser;
  private readonly file: string;

  constructor(private readonly deps: PeerDeps) {
    super();
    this.file = join(deps.dataDir, 'peers.json');
    for (const p of readJson<PeerRecord[]>(this.file, [])) {
      this.peers.set(p.nodeId, { ...p, online: false });
      this.candidates.add(p.address);
    }
  }

  start(): void {
    const self = this.deps.self();
    if (this.deps.mdns) {
      try {
        this.bonjour = new Bonjour({}, () => {});
        this.bonjour.publish({
          name: `ShelfSync ${self.name} ${self.nodeId.slice(0, 6)}`,
          type: MDNS_TYPE,
          port: self.port,
          txt: { id: self.nodeId },
        });
        this.browser = this.bonjour.find({ type: MDNS_TYPE }, (s: Service) => this.onService(s));
      } catch {
        // multicast unavailable (some networks/emulators): remembered + manual peers still work
      }
    }
    // a failed round (e.g. the disk is full when saving peers.json) must not stop the loop or the process
    const tick = () => void this.tick().catch(() => {}).finally(() => (this.timer = setTimeout(tick, this.deps.intervalMs ?? 10_000)));
    tick();
  }

  async stop(): Promise<void> {
    clearTimeout(this.timer);
    this.browser?.stop();
    await new Promise<void>((res) => (this.bonjour ? this.bonjour.unpublishAll(() => res()) : res()));
    this.bonjour?.destroy();
  }

  private onService(s: Service) {
    if (s.txt?.id === this.deps.self().nodeId) return;
    const ipv4 = (s.addresses ?? []).filter((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a));
    for (const ip of ipv4) this.addCandidate(`${ip}:${s.port}`);
  }

  addCandidate(address: string, probeNow = true): void {
    const isNew = !this.candidates.has(address);
    this.candidates.add(address);
    if (isNew || probeNow) this.probe(address).catch(() => {});
  }

  /**
   * A node just synced with us. If we don't yet know it as an online paired
   * peer (it may have just joined), check it now instead of at the next tick.
   * Known peers are skipped, so two nodes don't keep triggering each other.
   */
  noteInbound(address: string, catalogRev?: number): void {
    const known = [...this.peers.values()].find((p) => p.address === address);
    if (known?.online && known.paired && (catalogRev === undefined || catalogRev === known.catalogRev)) return;
    this.addCandidate(address, true);
  }

  list(): PeerStatus[] {
    return [...this.peers.values()].map((p) => ({
      nodeId: p.nodeId,
      name: p.name,
      address: p.address,
      online: p.online,
      paired: p.paired,
      lastSeen: p.lastSeen,
      platform: p.platform,
    }));
  }

  /** Paired peers (online or not) with their last known catalogs. */
  catalogs(): { peer: PeerStatus; catalog: CatalogBook[] }[] {
    return [...this.peers.values()]
      .filter((p) => p.paired)
      .map((p) => ({ peer: this.list().find((x) => x.nodeId === p.nodeId)!, catalog: p.catalog }));
  }

  /** An online paired peer that holds the book. */
  holderOf(bookId: string): PeerRecord | undefined {
    return [...this.peers.values()].find((p) => p.online && p.paired && p.catalog.some((b) => b.id === bookId));
  }

  forget(nodeId: string): void {
    const p = this.peers.get(nodeId);
    if (!p) return;
    this.peers.delete(nodeId);
    this.candidates.delete(p.address);
    this.save();
    this.emit('changed');
  }

  async tick(): Promise<void> {
    await Promise.all([...this.candidates].map((a) => this.probe(a)));
  }

  /**
   * Request to a peer, signed with the library secret (which itself is never sent).
   * The peer must prove it knows the secret too, or the response is refused: a device
   * can't pose as one of ours just by answering. 401 = not in our library.
   */
  async peerFetch(address: string, path: string, init: RequestInit & { body?: string } = {}, timeoutMs = 4000): Promise<Response> {
    const headers = new Headers(init.headers);
    const method = init.method ?? 'GET';
    const sig = signRequest(this.deps.secret(), this.deps.self().nodeId, method, path, init.body);
    for (const [k, v] of Object.entries(sig)) headers.set(k, v);
    const res = await fetch(`http://${address}${path}`, {
      ...init,
      method,
      headers,
      signal: init.signal ?? AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401) return res;
    if (!safeEqual(res.headers.get(SIG_HEADERS.proof) ?? undefined, responseProof(this.deps.secret(), sig[SIG_HEADERS.nonce]))) {
      void res.body?.cancel();
      throw new ImpostorError(`${address} is not a device of this library`);
    }
    return res;
  }

  /** Concurrent probes of one address share a single request. */
  private probe(address: string): Promise<void> {
    let p = this.inFlight.get(address);
    if (!p) {
      p = this.doProbe(address).finally(() => this.inFlight.delete(address));
      this.inFlight.set(address, p);
    }
    return p;
  }

  private async doProbe(address: string): Promise<void> {
    const self = this.deps.self();
    let changed = false;
    try {
      const res = await fetch(`http://${address}/api/info`, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) throw new Error(`info ${res.status}`);
      const info = (await res.json()) as PublicInfo;
      if (info.nodeId === self.nodeId) {
        this.candidates.delete(address);
        return;
      }
      let peer = this.peers.get(info.nodeId);
      if (!peer) {
        peer = { nodeId: info.nodeId, name: info.name, address, paired: false, online: false, catalog: [], catalogRev: -1 };
        this.peers.set(info.nodeId, peer);
        changed = true;
      }
      const wasPaired = peer.paired;
      changed ||= !peer.online || peer.name !== info.name || peer.address !== address;
      Object.assign(peer, { name: info.name, platform: info.platform, address, online: true, lastSeen: Date.now() });
      // Being in the same library is proven by the signed sync below, never by what /api/info says.
      await this.syncWith(peer);
      changed ||= peer.paired !== wasPaired;
      if (!peer.paired) return;
      if (info.catalogRev !== peer.catalogRev) {
        const cat = await this.peerFetch(address, '/api/catalog');
        if (cat.ok) {
          peer.catalog = (await cat.json()) as CatalogBook[];
          peer.catalogRev = info.catalogRev;
          changed = true;
        }
      }
    } catch {
      for (const p of this.peers.values()) {
        if (p.address === address && p.online) {
          p.online = false;
          changed = true;
        }
      }
    } finally {
      if (changed) {
        this.save();
        this.emit('changed');
      }
    }
  }

  /** Two-way anti-entropy: pull what we lack, then push what they lack. */
  private async syncWith(peer: PeerRecord): Promise<void> {
    const { replica } = this.deps;
    let res: Response;
    try {
      res = await this.peerFetch(peer.address, '/api/sync', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ vv: replica.replica.versionVector(), port: this.deps.self().port, catalogRev: this.deps.self().catalogRev }),
      });
    } catch (e) {
      if (!(e instanceof ImpostorError)) throw e;
      peer.paired = false;
      return;
    }
    if (res.status === 401) {
      peer.paired = false;
      return;
    }
    if (!res.ok) throw new Error(`sync ${res.status}`);
    peer.paired = true;
    const body = (await res.json()) as { ops: Op[]; vv: VersionVector };
    this.receive(body.ops);
    const missing = replica.replica.opsSince(body.vv);
    if (missing.length) await this.pushTo(peer, missing);
  }

  receive(ops: Op[]): Op[] {
    const fresh = this.deps.replica.apply(ops);
    if (fresh.length) this.emit('ops', fresh);
    return fresh;
  }

  private async pushTo(peer: PeerRecord, ops: Op[]): Promise<void> {
    await this.peerFetch(peer.address, '/api/sync/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ops }),
    });
  }

  /** Send fresh ops to every online paired peer right away (live sync). */
  broadcast(ops: Op[], except?: string): void {
    for (const p of this.peers.values()) {
      if (!p.online || !p.paired || p.nodeId === except) continue;
      this.pushTo(p, ops).catch(() => this.probe(p.address).catch(() => {}));
    }
  }

  private save(): void {
    writeJsonAtomic(
      this.file,
      [...this.peers.values()].map((p) => ({ ...p, online: false })),
    );
  }
}
