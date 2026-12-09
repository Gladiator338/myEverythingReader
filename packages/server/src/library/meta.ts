import { readFile } from 'node:fs/promises';
import { basename, extname, posix } from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import type { BookFormat } from '@shelfsync/core';
import { rarNames, rarRead } from './rar.ts';
import { withZip } from './zip.ts';

export interface ExtractedMeta {
  title: string;
  author?: string;
  series?: string;
  seriesIndex?: number;
  cover?: { data: Buffer; type: string };
}

const IMAGE_RE = /\.(jpe?g|png|gif|webp|avif|bmp)$/i;
export const IMAGE_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
};
export const imageType = (name: string) => IMAGE_TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream';

export function titleFromFilename(path: string): string {
  return basename(path, extname(path))
    .replace(/ \[[0-9a-f]{8}\]$/, '') // the id a downloaded copy's file name carries
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * "page2" < "page10", case-insensitive. Hand-written because the Node build
 * embedded on Android (nodejs-mobile) has no Intl.
 */
export function naturalCompare(a: string, b: string): number {
  const re = /(\d+)|(\D+)/g;
  const x = a.toLowerCase().match(re) ?? [];
  const y = b.toLowerCase().match(re) ?? [];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const [p, q] = [x[i], y[i]];
    if (p === q) continue;
    const [np, nq] = [/^\d/.test(p), /^\d/.test(q)];
    if (np && nq) {
      const d = Number(p) - Number(q);
      if (d) return d;
      return p.length - q.length;
    }
    return p < q ? -1 : 1;
  }
  return x.length - y.length;
}

/** Image entries of a comic archive in reading order. */
export function comicPages(names: string[]): string[] {
  return names
    .filter((n) => IMAGE_RE.test(n) && !n.split('/').some((p) => p.startsWith('.') || p === '__MACOSX'))
    .sort(naturalCompare);
}

export async function listComicPages(path: string, format: BookFormat): Promise<string[]> {
  if (format === 'cbz') return withZip(path, async (z) => comicPages(z.names()));
  return comicPages(await rarNames(path));
}

export async function readComicPage(path: string, format: BookFormat, name: string): Promise<Buffer | undefined> {
  if (format === 'cbz') return withZip(path, (z) => z.read(name));
  return rarRead(path, name);
}

const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@', removeNSPrefix: true });
const text = (v: unknown): string | undefined => {
  if (v == null) return undefined;
  if (Array.isArray(v)) return text(v[0]);
  if (typeof v === 'object') return text((v as Record<string, unknown>)['#text']);
  return String(v).trim() || undefined;
};
const arr = <T>(v: T | T[] | undefined): T[] => (v == null ? [] : Array.isArray(v) ? v : [v]);

async function epubMeta(path: string): Promise<ExtractedMeta> {
  return withZip(path, async (z) => {
    const container = xml.parse((await z.read('META-INF/container.xml'))?.toString('utf8') ?? '');
    const opfPath: string | undefined = arr(container?.container?.rootfiles?.rootfile)[0]?.['@full-path'];
    if (!opfPath) return { title: titleFromFilename(path) };
    const opf = xml.parse((await z.read(opfPath))?.toString('utf8') ?? '')?.package;
    const md = opf?.metadata ?? {};
    const items = arr<Record<string, string>>(opf?.manifest?.item);
    const coverId = arr<Record<string, string>>(md.meta).find((m) => m['@name'] === 'cover')?.['@content'];
    const coverItem =
      items.find((i) => i['@properties']?.split(' ').includes('cover-image')) ??
      items.find((i) => coverId && i['@id'] === coverId) ??
      items.find((i) => /cover/i.test(i['@id'] ?? '') && i['@media-type']?.startsWith('image/'));
    let cover: ExtractedMeta['cover'];
    if (coverItem?.['@href']) {
      const href = posix.normalize(posix.join(posix.dirname(opfPath), decodeURIComponent(coverItem['@href'])));
      const data = await z.read(href);
      if (data) cover = { data, type: coverItem['@media-type'] ?? imageType(href) };
    }
    // Series: Calibre's <meta name="calibre:series"> or EPUB 3 belongs-to-collection.
    const metas = arr<Record<string, string>>(md.meta);
    const calibre = (n: string) => metas.find((m) => m['@name'] === n)?.['@content'];
    const collection = metas.find((m) => m['@property'] === 'belongs-to-collection');
    const series = calibre('calibre:series') ?? text(collection);
    const idxRaw =
      calibre('calibre:series_index') ??
      text(metas.find((m) => m['@property'] === 'group-position' && collection?.['@id'] && m['@refines'] === `#${collection['@id']}`));
    const seriesIndex = idxRaw != null && !Number.isNaN(Number(idxRaw)) ? Number(idxRaw) : undefined;
    return { title: text(md.title) ?? titleFromFilename(path), author: text(md.creator), cover, series, seriesIndex };
  });
}

async function comicMeta(path: string, format: BookFormat): Promise<ExtractedMeta> {
  const pages = await listComicPages(path, format);
  const first = pages[0] && (await readComicPage(path, format, pages[0]));
  return { title: titleFromFilename(path), cover: first ? { data: first, type: imageType(pages[0]) } : undefined };
}

async function markdownMeta(path: string): Promise<ExtractedMeta> {
  const head = (await readFile(path, 'utf8')).slice(0, 4000);
  const h1 = head.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return { title: h1 ?? titleFromFilename(path) };
}

export async function extractMeta(path: string, format: BookFormat): Promise<ExtractedMeta> {
  try {
    switch (format) {
      case 'epub':
        return await epubMeta(path);
      case 'cbz':
      case 'cbr':
        return await comicMeta(path, format);
      case 'md':
        return await markdownMeta(path);
      default:
        return { title: titleFromFilename(path) };
    }
  } catch {
    return { title: titleFromFilename(path) };
  }
}

