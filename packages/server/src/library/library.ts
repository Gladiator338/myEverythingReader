import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';
import { watch, type FSWatcher } from 'chokidar';
import { FORMAT_BY_EXT, type BookFormat, type CatalogBook } from '@shelfsync/core';
import { readJson, writeJsonAtomic } from '../config.ts';
import { extractMeta } from './meta.ts';

const EDGE = 64 * 1024;
/** Bump when metadata extraction learns something new, so cached entries are re-read once. */
const META_VERSION = 2;

/**
 * Content id that is the same for the same file on any device: SHA-256 of the
 * size plus the first and last 64 KB. Cheap even for very large PDFs.
 */
export async function partialHash(path: string, size: number): Promise<string> {
  const fh = await open(path, 'r');
  try {
    const h = createHash('sha256');
    h.update(String(size));
    const head = Buffer.alloc(Math.min(EDGE, size));
    await fh.read(head, 0, head.length, 0);
    h.update(head);
    if (size > EDGE) {
      const tailLen = Math.min(EDGE, size - EDGE);
      const tail = Buffer.alloc(tailLen);
      await fh.read(tail, 0, tailLen, size - tailLen);
      h.update(tail);
    }
    return h.digest('hex').slice(0, 32);
  } finally {
    await fh.close();
  }
}

export interface LocalBook extends CatalogBook {
  path: string;
  mtimeMs: number;
  coverType?: string;
  metaVersion?: number;
  /** a copy downloaded from another device for offline reading */
  offline?: boolean;
}

/** Indexes the folders chosen on this device. Emits 'changed' when the catalog changes. */
export class Library extends EventEmitter {
  private books = new Map<string, LocalBook>();
  private byPath = new Map<string, LocalBook>();
  private watcher?: FSWatcher;
  private rescanTimer?: NodeJS.Timeout;
  private scanning?: Promise<void>;
  private rescanQueued = false;
  private readonly indexFile: string;
  private readonly coverDir: string;
  /** downloaded copies of books held by other devices; always indexed */
  readonly offlineDir: string;
  /** bumps whenever the catalog changes; peers refetch the catalog when it differs */
  rev = 0;

  constructor(
    private readonly dataDir: string,
    private folders: string[],
  ) {
    super();
    this.indexFile = join(dataDir, 'library.json');
    this.coverDir = join(dataDir, 'covers');
    mkdirSync(this.coverDir, { recursive: true });
    this.offlineDir = join(dataDir, 'offline');
    mkdirSync(this.offlineDir, { recursive: true });
    for (const b of readJson<LocalBook[]>(this.indexFile, [])) this.add(b);
    this.rev = this.books.size ? 1 : 0;
  }

  private add(b: LocalBook) {
    this.byPath.set(b.path, b);
    if (!this.books.has(b.id)) this.books.set(b.id, b);
  }

  catalog(): CatalogBook[] {
    return [...this.books.values()].map(({ path: _p, mtimeMs: _m, coverType: _c, metaVersion: _v, offline: _o, ...pub }) => pub);
  }

  get(id: string): LocalBook | undefined {
    return this.books.get(id);
  }

  coverPath(id: string): string {
    return join(this.coverDir, id);
  }

  async setFolders(folders: string[]): Promise<void> {
    this.folders = folders;
    await this.watchFolders();
    await this.scan();
  }

  async start(): Promise<void> {
    await this.watchFolders();
    await this.scan();
  }

  async stop(): Promise<void> {
    clearTimeout(this.rescanTimer);
    await this.watcher?.close();
  }

  private async watchFolders() {
    await this.watcher?.close();
    this.watcher = undefined;
    if (!this.folders.length) return;
    this.watcher = watch(this.folders, {
      ignoreInitial: true,
      ignored: (p) => /(^|[/\\])\./.test(p),
      awaitWriteFinish: { stabilityThreshold: 1500 },
    });
    const later = () => {
      clearTimeout(this.rescanTimer);
      this.rescanTimer = setTimeout(() => this.scan().catch(logScanError), 1000);
    };
    this.watcher.on('add', later).on('unlink', later).on('change', later).on('unlinkDir', later);
    this.watcher.on('error', () => {});
  }

  /** Full rescan; unchanged files (same path, size, mtime) are not re-hashed. */
  scan(): Promise<void> {
    if (this.scanning) {
      this.rescanQueued = true;
      return this.scanning;
    }
    this.scanning = this.doScan().finally(() => {
      this.scanning = undefined;
      if (this.rescanQueued) {
        this.rescanQueued = false;
        this.scan().catch(logScanError);
      }
    });
    return this.scanning;
  }

  private async doScan(): Promise<void> {
    const found: LocalBook[] = [];
    // the user's folders first: a book that is also there is not "offline"
    for (const folder of [...this.folders, this.offlineDir]) {
      for await (const file of walk(folder)) {
        const format = FORMAT_BY_EXT[extname(file).toLowerCase()];
        if (!format) continue;
        try {
          found.push(await this.index(file, format));
        } catch {
          // unreadable file: skip it
        }
      }
    }
    const before = [...this.books.keys()].sort().join();
    this.books = new Map();
    this.byPath = new Map();
    for (const b of found) this.add(b);
    writeJsonAtomic(this.indexFile, found);
    if ([...this.books.keys()].sort().join() !== before) {
      this.rev++;
      this.emit('changed');
    }
  }

  private async index(path: string, format: BookFormat): Promise<LocalBook> {
    const st = await stat(path);
    const cached = this.byPath.get(path);
    if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs && cached.metaVersion === META_VERSION) return { ...cached, offline: path.startsWith(this.offlineDir + sep) || undefined };
    const id = cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs ? cached.id : await partialHash(path, st.size);
    const meta = await extractMeta(path, format);
    if (meta.cover) writeFileSync(this.coverPath(id), meta.cover.data);
    return {
      id,
      path,
      format,
      size: st.size,
      mtimeMs: st.mtimeMs,
      title: meta.title,
      author: meta.author,
      series: meta.series,
      seriesIndex: meta.seriesIndex,
      hasCover: !!meta.cover,
      coverType: meta.cover?.type,
      addedAt: cached?.addedAt ?? Date.now(),
      metaVersion: META_VERSION,
      offline: path.startsWith(this.offlineDir + sep) || undefined,
    };
  }
}

/** A scan that fails (disk full, a folder gone) is retried on the next change; it must not stop the node. */
const logScanError = (e: unknown) => console.error('ShelfSync: library scan failed:', e instanceof Error ? e.message : e);

async function* walk(dir: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}
