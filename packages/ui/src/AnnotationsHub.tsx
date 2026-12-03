import { useMemo, useState } from 'react';
import type { HighlightColor, LibraryResponse } from '@shelfsync/core';
import { annotationsOf, deepLinkHash, download, exportFiles, type BookAnnotations } from './annotations.ts';
import { nodeOrigin } from './api.ts';
import { HIGHLIGHT_COLORS } from './readers/types.ts';

/** Every highlight, note and bookmark across the library. */
export default function AnnotationsHub({ data }: { data: LibraryResponse }) {
  const [q, setQ] = useState('');
  const [color, setColor] = useState<'all' | HighlightColor>('all');
  const [kind, setKind] = useState<'all' | 'highlight' | 'note' | 'bookmark'>('all');
  const [book, setBook] = useState('all');

  const all: BookAnnotations[] = useMemo(
    () =>
      data.books
        .map((b) => ({ book: { id: b.id, title: b.title, author: b.author, format: b.format }, items: annotationsOf(b.state) }))
        .filter((b) => b.items.length)
        .sort((a, b) => a.book.title.localeCompare(b.book.title)),
    [data.books],
  );
  const needle = q.trim().toLowerCase();
  const shown = all
    .filter((b) => book === 'all' || b.book.id === book)
    .map((b) => ({
      ...b,
      items: b.items.filter(
        ([, a]) =>
          (kind === 'all' || a.kind === kind) &&
          (color === 'all' || (a.kind !== 'bookmark' && (a.color ?? 'yellow') === color)) &&
          (!needle || `${a.text ?? ''} ${a.note ?? ''} ${b.book.title}`.toLowerCase().includes(needle)),
      ),
    }))
    .filter((b) => b.items.length);
  const total = shown.reduce((n, b) => n + b.items.length, 0);

  if (all.length === 0) {
    return (
      <div className="empty">
        <h2>No highlights yet</h2>
        <p>Select text while reading to highlight it or add a note. Everything you mark shows up here, on all your devices.</p>
      </div>
    );
  }
  return (
    <section>
      <div className="filters">
        <input className="grow" placeholder="Search highlights and notes" value={q} onChange={(e) => setQ(e.target.value)} />
        <select value={book} onChange={(e) => setBook(e.target.value)} aria-label="Book">
          <option value="all">All books</option>
          {all.map((b) => (
            <option key={b.book.id} value={b.book.id}>
              {b.book.title}
            </option>
          ))}
        </select>
        <select value={kind} onChange={(e) => setKind(e.target.value as never)} aria-label="Kind">
          <option value="all">Everything</option>
          <option value="highlight">Highlights</option>
          <option value="note">Notes</option>
          <option value="bookmark">Bookmarks</option>
        </select>
        <div className="seg">
          <button className={color === 'all' ? 'on' : ''} onClick={() => setColor('all')}>
            Any
          </button>
          {(Object.keys(HIGHLIGHT_COLORS) as HighlightColor[]).map((c) => (
            <button key={c} className={`swatch-btn ${color === c ? 'on' : ''}`} onClick={() => setColor(c)} aria-label={c}>
              <span className="swatch small" style={{ background: HIGHLIGHT_COLORS[c] }} />
            </button>
          ))}
        </div>
        <select value="" onChange={(e) => e.target.value && download(exportFiles(shown, e.target.value as never, nodeOrigin()))} disabled={!total}>
          <option value="">Export {total}…</option>
          <option value="md">Markdown</option>
          <option value="csv">CSV</option>
          <option value="json">JSON</option>
          <option value="obsidian">Obsidian (zip)</option>
        </select>
      </div>
      {shown.map(({ book: b, items }) => (
        <div key={b.id} className="hub-book">
          <h3>
            <a href={`#/read/${b.id}`}>{b.title}</a> {b.author && <small className="muted">{b.author}</small>}
          </h3>
          {items.map(([id, a]) => (
            <a key={id} className="note-item hub" href={deepLinkHash(b.id, a.anchor)} style={{ borderColor: a.kind === 'bookmark' ? 'var(--line)' : HIGHLIGHT_COLORS[a.color ?? 'yellow'] }}>
              <small className="muted">
                {a.kind === 'bookmark' ? '🔖 Bookmark · ' : ''}
                {[a.label, a.percent != null ? `${Math.round(a.percent * 100)}%` : '', a.deviceName, new Date(a.createdAt).toLocaleDateString()].filter(Boolean).join(' · ')}
              </small>
              {a.text && <span className="note-text">{a.text}</span>}
              {a.note && <span className="note-note">{a.note}</span>}
            </a>
          ))}
        </div>
      ))}
      {total === 0 && <p className="muted">Nothing matches.</p>}
    </section>
  );
}
