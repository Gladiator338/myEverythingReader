import { strToU8, zipSync } from 'fflate';
import type { Anchor, Annotation, BookState, LibraryEntry, Locator } from '@shelfsync/core';
import type { AnnotationEntry } from './readers/types.ts';

export function annotationsOf(state: BookState): AnnotationEntry[] {
  return Object.entries(state)
    .filter(([k, r]) => k.startsWith('annotation:') && r?.value)
    .map(([k, r]) => [k.slice('annotation:'.length), r!.value as Annotation] as AnnotationEntry)
    .sort((a, b) => (a[1].percent ?? 0) - (b[1].percent ?? 0) || a[1].createdAt - b[1].createdAt);
}

export const newId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 20);

// ---- deep links -------------------------------------------------------------

const b64url = (s: string) => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s: string) => decodeURIComponent(escape(atob(s.replace(/-/g, '+').replace(/_/g, '/'))));

/** A reading position carried in a URL (?loc=), used to hand a book between the mini and full reader. */
export const locatorParam = (loc: Locator) => b64url(JSON.stringify(loc));
export function parseLocatorParam(hash: string): Locator | undefined {
  const v = hash.match(/[?&]loc=([\w-]+)/)?.[1];
  if (!v) return undefined;
  try {
    const l = JSON.parse(unb64url(v)) as Locator;
    if (l?.kind === 'epub' && typeof l.cfi === 'string') return l;
    if (l?.kind === 'page' && Number.isFinite(l.page)) return l;
    if (l?.kind === 'scroll' && Number.isFinite(l.fraction)) return l;
  } catch {
    /* not ours */
  }
  return undefined;
}

export const deepLinkHash = (bookId: string, anchor: Anchor) => `#/read/${bookId}?at=${b64url(JSON.stringify(anchor))}`;
export function parseDeepLink(hash: string): Anchor | undefined {
  const at = hash.match(/[?&]at=([\w-]+)/)?.[1];
  if (!at) return undefined;
  try {
    return JSON.parse(unb64url(at)) as Anchor;
  } catch {
    return undefined;
  }
}

// ---- export -----------------------------------------------------------------

export interface BookAnnotations {
  book: Pick<LibraryEntry, 'id' | 'title' | 'author' | 'format'>;
  items: AnnotationEntry[];
}

const where = (a: Annotation) => [a.label, a.percent != null ? `${Math.round(a.percent * 100)}%` : ''].filter(Boolean).join(' · ');

function markdownFor({ book, items }: BookAnnotations, origin: string, frontmatter: boolean): string {
  const lines: string[] = [];
  if (frontmatter) {
    lines.push('---', `title: ${JSON.stringify(book.title)}`, ...(book.author ? [`author: ${JSON.stringify(book.author)}`] : []), `format: ${book.format}`, 'tags: [book, highlights]', `exported: ${new Date().toISOString()}`, '---', '');
  }
  lines.push(`# ${book.title}`, ...(book.author ? [`*${book.author}*`] : []), '');
  for (const [, a] of items) {
    const link = `${origin}/${deepLinkHash(book.id, a.anchor)}`;
    if (a.kind === 'bookmark') lines.push(`- 🔖 Bookmark — ${where(a) || 'position'} ([open](${link}))${a.text ? `: ${a.text}` : ''}`);
    else {
      lines.push(`> ${(a.text ?? '').replace(/\n+/g, '\n> ')}`);
      if (a.note) lines.push('', `**Note:** ${a.note}`);
      lines.push('', `— ${where(a)} · ${a.color ?? ''} · [open](${link})`, '');
    }
  }
  return lines.join('\n') + '\n';
}

const csvCell = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;

export function exportFiles(books: BookAnnotations[], format: 'md' | 'csv' | 'json' | 'obsidian', origin: string): { name: string; data: Blob } {
  const stamp = new Date().toISOString().slice(0, 10);
  const safe = (s: string) => s.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120);
  if (format === 'json') {
    const data = books.map(({ book, items }) => ({ book, annotations: items.map(([id, a]) => ({ id, ...a, link: `${origin}/${deepLinkHash(book.id, a.anchor)}` })) }));
    return { name: `annotations-${stamp}.json`, data: new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }) };
  }
  if (format === 'csv') {
    const rows = [['book', 'author', 'kind', 'color', 'text', 'note', 'location', 'created', 'link']];
    for (const { book, items } of books) {
      for (const [, a] of items) rows.push([book.title, book.author ?? '', a.kind, a.color ?? '', a.text ?? '', a.note ?? '', where(a), new Date(a.createdAt).toISOString(), `${origin}/${deepLinkHash(book.id, a.anchor)}`]);
    }
    return { name: `annotations-${stamp}.csv`, data: new Blob([rows.map((r) => r.map(csvCell).join(',')).join('\n')], { type: 'text/csv' }) };
  }
  if (format === 'md') {
    const text = books.map((b) => markdownFor(b, origin, false)).join('\n---\n\n');
    return { name: books.length === 1 ? `${safe(books[0].book.title)}.md` : `annotations-${stamp}.md`, data: new Blob([text], { type: 'text/markdown' }) };
  }
  // Obsidian: one note per book, with frontmatter, zipped
  const files: Record<string, Uint8Array> = {};
  for (const b of books) files[`ShelfSync/${safe(b.book.title)}.md`] = strToU8(markdownFor(b, origin, true));
  return { name: `obsidian-highlights-${stamp}.zip`, data: new Blob([zipSync(files) as BlobPart], { type: 'application/zip' }) };
}

export function download({ name, data }: { name: string; data: Blob }) {
  const url = URL.createObjectURL(data);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
