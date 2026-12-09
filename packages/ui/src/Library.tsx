import type { CSSProperties } from 'react';
import { useMemo, useState } from 'react';
import type { BookFormat, LibraryEntry, LibraryResponse, ReadingStatus, Shelf } from '@shelfsync/core';
import { api, blobUrl, bookUrl, downloadText, startDownload, useDownloads, type DownloadJob } from './api.ts';
import { native } from './native.ts';
import { newId } from './annotations.ts';

export const FORMAT_LABEL: Record<BookFormat, string> = { epub: 'EPUB', pdf: 'PDF', cbz: 'Comic', cbr: 'Comic', txt: 'Text', md: 'Markdown' };
export const STATUS_LABEL: Record<ReadingStatus, string> = { want: 'Want to read', reading: 'Reading', finished: 'Finished' };

export function statusOf(b: LibraryEntry): ReadingStatus | undefined {
  const s = b.state.status?.value;
  if (s) return s;
  const p = b.state.progress?.value;
  return p?.finished ? 'finished' : p ? 'reading' : undefined;
}

export function coverUrl(b: LibraryEntry): string | undefined {
  const custom = b.state.meta?.value?.cover;
  if (custom) return blobUrl(custom);
  return b.hasCover && b.available ? bookUrl(b.id, 'cover') : undefined;
}

export function shelvesOf(data: LibraryResponse): [string, Shelf][] {
  return Object.entries(data.shelves)
    .filter(([k, r]) => k.startsWith('shelf:') && r.value)
    .map(([k, r]) => [k.slice('shelf:'.length), r.value as Shelf] as [string, Shelf])
    .sort((a, b) => a[1].name.localeCompare(b[1].name));
}

export function shelfMembers(data: LibraryResponse, shelfId: string): Set<string> {
  const prefix = `member:${shelfId}:`;
  return new Set(
    Object.entries(data.shelves)
      .filter(([k, r]) => k.startsWith(prefix) && r.value)
      .map(([k]) => k.slice(prefix.length)),
  );
}

/** Book cloths for books without cover art: the same book gets the same binding on every device. */
const CLOTH = ['#22344f', '#24483a', '#5e2129', '#7a5a22', '#3f4a55', '#43304a', '#1f4b52', '#6e3420'];
export function clothOf(s: string) {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return CLOTH[h % CLOTH.length];
}

type Sort = 'title' | 'author' | 'recent' | 'added' | 'progress';
type View = 'grid' | 'list' | 'series';
const VIEW_KEY = 'shelfsync.libraryView';

export default function Library({ data, onOpen, onDetails }: { data: LibraryResponse; onOpen(b: LibraryEntry): void; onDetails(b: LibraryEntry): void }) {
  const saved = (() => {
    try {
      return JSON.parse(localStorage.getItem(VIEW_KEY) ?? '{}');
    } catch {
      return {};
    }
  })();
  const [query, setQuery] = useState('');
  const [format, setFormat] = useState<'all' | BookFormat>('all');
  const [device, setDevice] = useState('all');
  const [status, setStatus] = useState<'all' | ReadingStatus | 'none' | 'offline'>('all');
  const [shelf, setShelf] = useState<string>('all');
  const [sort, setSortRaw] = useState<Sort>(saved.sort ?? 'title');
  const [view, setViewRaw] = useState<View>(saved.view ?? 'grid');
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const persist = (p: object) => localStorage.setItem(VIEW_KEY, JSON.stringify({ sort, view, ...p }));
  const setSort = (s: Sort) => {
    setSortRaw(s);
    persist({ sort: s });
  };
  const setView = (v: View) => {
    setViewRaw(v);
    persist({ view: v });
  };

  const names = useMemo(() => {
    const m = new Map<string, { name: string; online: boolean }>([[data.self.nodeId, { name: 'This device', online: true }]]);
    for (const p of data.peers) m.set(p.nodeId, { name: p.name, online: p.online });
    return m;
  }, [data]);
  const shelves = shelvesOf(data);
  const members = shelf === 'all' ? undefined : shelfMembers(data, shelf);

  const books = data.books
    .filter((b) => !members || members.has(b.id))
    .filter((b) => format === 'all' || b.format === format || (format === 'cbz' && b.format === 'cbr'))
    .filter((b) => device === 'all' || b.holders.includes(device))
    .filter((b) => (status === 'all' ? true : status === 'offline' ? b.offline : status === 'none' ? !statusOf(b) : statusOf(b) === status))
    .filter((b) => !query || `${b.title} ${b.author ?? ''} ${b.series ?? ''}`.toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => {
      switch (sort) {
        case 'author':
          return (a.author ?? '~').localeCompare(b.author ?? '~') || a.title.localeCompare(b.title);
        case 'recent':
          return (b.state.lastOpened?.value ?? 0) - (a.state.lastOpened?.value ?? 0);
        case 'added':
          return b.addedAt - a.addedAt;
        case 'progress':
          return (b.state.progress?.value.percent ?? -1) - (a.state.progress?.value.percent ?? -1);
        default:
          return a.title.localeCompare(b.title, undefined, { numeric: true });
      }
    });

  const filtered = query || format !== 'all' || device !== 'all' || status !== 'all' || shelf !== 'all';
  const reading = data.books
    .filter((b) => b.state.progress && statusOf(b) === 'reading')
    .sort((a, b) => (b.state.lastOpened?.value ?? 0) - (a.state.lastOpened?.value ?? 0))
    .slice(0, 8);

  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const [showFilters, setShowFilters] = useState(false);
  const open = (b: LibraryEntry) => (selecting ? toggle(b.id) : b.available && onOpen(b));
  const downloads = useDownloads();
  // selected books this device could keep a copy of
  const downloadable = native() ? data.books.filter((b) => selected.has(b.id) && !b.local && b.available && !downloads.has(b.id)) : [];

  const newShelf = async (bookIds: string[] = []) => {
    const name = prompt('Name of the new shelf')?.trim();
    if (!name) return;
    const id = newId();
    await api.write('@shelves', `shelf:${id}`, { name, createdAt: Date.now() });
    for (const b of bookIds) await api.write('@shelves', `member:${id}:${b}`, true);
    return id;
  };
  const addSelectedTo = async (shelfId: string) => {
    for (const b of selected) await api.write('@shelves', `member:${shelfId}:${b}`, true);
    setSelecting(false);
    setSelected(new Set());
  };
  const setSelectedStatus = async (s: ReadingStatus | null) => {
    for (const b of selected) await api.write(b, 'status', s);
    setSelecting(false);
    setSelected(new Set());
  };

  const card = (b: LibraryEntry) => <BookCard key={b.id} book={b} names={names} onOpen={open} onDetails={onDetails} selecting={selecting} selected={selected.has(b.id)} job={downloads.get(b.id)} />;
  const featured = (b: LibraryEntry) => <BookCard key={b.id} featured book={b} names={names} onOpen={open} onDetails={onDetails} selecting={selecting} selected={selected.has(b.id)} job={downloads.get(b.id)} />;
  const row = (b: LibraryEntry) => <BookRow key={b.id} book={b} names={names} onOpen={open} onDetails={onDetails} selecting={selecting} selected={selected.has(b.id)} job={downloads.get(b.id)} />;

  if (data.books.length === 0) {
    return (
      <div className="empty">
        <h2>No books yet</h2>
        <p>Add a folder with EPUB, PDF, CBZ/CBR, TXT or Markdown files on this device. Books stay where they are and nothing is uploaded.</p>
        <a className="button" href="#/settings">
          Add a folder
        </a>
      </div>
    );
  }

  return (
    <>
      <div className="shelf-tabs">
        <button className={shelf === 'all' ? 'on' : ''} onClick={() => setShelf('all')}>
          All books <small>{data.books.length}</small>
        </button>
        {shelves.map(([id, s]) => (
          <button key={id} className={shelf === id ? 'on' : ''} onClick={() => setShelf(id)}>
            {s.name} <small>{shelfMembers(data, id).size}</small>
          </button>
        ))}
        <button className="ghost" onClick={async () => setShelf((await newShelf()) ?? shelf)}>
          + Shelf
        </button>
        {shelf !== 'all' && (
          <span className="shelf-actions">
            <button
              className="ghost tiny"
              onClick={() => {
                const s = shelves.find(([id]) => id === shelf)?.[1];
                const name = s && prompt('Rename shelf', s.name)?.trim();
                if (s && name) void api.write('@shelves', `shelf:${shelf}`, { ...s, name });
              }}
            >
              Rename
            </button>
            <button
              className="ghost tiny danger"
              onClick={async () => {
                if (!confirm('Delete this shelf? The books stay in your library.')) return;
                await api.write('@shelves', `shelf:${shelf}`, null);
                for (const b of shelfMembers(data, shelf)) await api.write('@shelves', `member:${shelf}:${b}`, null);
                setShelf('all');
              }}
            >
              Delete
            </button>
          </span>
        )}
      </div>

      {!filtered && reading.length > 0 && view !== 'series' && (
        <section>
          <h2>Continue reading</h2>
          <div className="row featured">{reading.map(featured)}</div>
        </section>
      )}

      <section>
        <div className="filters">
          <input className="grow" placeholder="Search title, author or series" value={query} onChange={(e) => setQuery(e.target.value)} />
          <button type="button" className="ghost show-sm" aria-expanded={showFilters} onClick={() => setShowFilters(!showFilters)}>
            Sort and filter
          </button>
          <div className={`filter-group ${showFilters ? 'open' : ''}`}>
          <select value={status} onChange={(e) => setStatus(e.target.value as never)} aria-label="Status">
            <option value="all">Any status</option>
            <option value="want">Want to read</option>
            <option value="reading">Reading</option>
            <option value="finished">Finished</option>
            <option value="none">Not started</option>
            <option value="offline">Downloaded</option>
          </select>
          <select value={format} onChange={(e) => setFormat(e.target.value as never)} aria-label="Format">
            <option value="all">All formats</option>
            <option value="epub">EPUB</option>
            <option value="pdf">PDF</option>
            <option value="cbz">Comics</option>
            <option value="txt">Text</option>
            <option value="md">Markdown</option>
          </select>
          <select value={device} onChange={(e) => setDevice(e.target.value)} aria-label="Device">
            <option value="all">All devices</option>
            {[...names].map(([id, d]) => (
              <option key={id} value={id}>
                {d.name}
              </option>
            ))}
          </select>
          <select value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label="Sort">
            <option value="title">Title</option>
            <option value="author">Author</option>
            <option value="recent">Recently read</option>
            <option value="added">Recently added</option>
            <option value="progress">Progress</option>
          </select>
          </div>
          <div className="seg">
            {(['grid', 'list', 'series'] as View[]).map((v) => (
              <button key={v} className={view === v ? 'on' : ''} onClick={() => setView(v)}>
                {v === 'grid' ? 'Grid' : v === 'list' ? 'List' : 'Series'}
              </button>
            ))}
          </div>
          <button className={`ghost ${selecting ? 'on' : ''}`} onClick={() => (setSelecting(!selecting), setSelected(new Set()))}>
            {selecting ? 'Cancel' : 'Select'}
          </button>
        </div>

        {selecting && (
          <div className="select-bar">
            <span>{selected.size} selected</span>
            <select
              value=""
              disabled={!selected.size}
              onChange={async (e) => {
                const v = e.target.value;
                if (v === '__new') {
                  await newShelf([...selected]);
                  setSelecting(false);
                  setSelected(new Set());
                } else if (v) await addSelectedTo(v);
              }}
            >
              <option value="">Add to shelf…</option>
              {shelves.map(([id, s]) => (
                <option key={id} value={id}>
                  {s.name}
                </option>
              ))}
              <option value="__new">New shelf…</option>
            </select>
            <select value="" disabled={!selected.size} onChange={(e) => e.target.value && void setSelectedStatus(e.target.value === 'clear' ? null : (e.target.value as ReadingStatus))}>
              <option value="">Set status…</option>
              <option value="want">Want to read</option>
              <option value="reading">Reading</option>
              <option value="finished">Finished</option>
              <option value="clear">Clear status</option>
            </select>
            {native() && (
              <button
                className="ghost"
                disabled={!downloadable.length}
                title="Keep copies on this device, to read them when the device that has them is away"
                onClick={async () => {
                  await startDownload(...downloadable.map((b) => b.id));
                  setSelecting(false);
                  setSelected(new Set());
                }}
              >
                ⇩ Download for offline{downloadable.length ? ` (${downloadable.length})` : ''}
              </button>
            )}
            {shelf !== 'all' && (
              <button
                className="ghost"
                disabled={!selected.size}
                onClick={async () => {
                  for (const b of selected) await api.write('@shelves', `member:${shelf}:${b}`, null);
                  setSelecting(false);
                }}
              >
                Remove from shelf
              </button>
            )}
          </div>
        )}

        {books.length === 0 && <p className="muted">No books match.</p>}
        {view === 'grid' && <div className="grid">{books.map(card)}</div>}
        {view === 'list' && <div className="list-view">{books.map(row)}</div>}
        {view === 'series' && <SeriesView books={books} card={card} />}
      </section>
    </>
  );
}

function SeriesView({ books, card }: { books: LibraryEntry[]; card(b: LibraryEntry): React.ReactNode }) {
  const groups = new Map<string, LibraryEntry[]>();
  for (const b of books) {
    const k = b.series ?? '';
    groups.set(k, [...(groups.get(k) ?? []), b]);
  }
  const keys = [...groups.keys()].sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)));
  return (
    <>
      {keys.map((k) => (
        <div key={k || '_'} className="series-group">
          <h3>
            {k || 'Not in a series'} <small className="muted">{groups.get(k)!.length}</small>
          </h3>
          <div className="row">{groups.get(k)!.sort((a, b) => (a.seriesIndex ?? 1e9) - (b.seriesIndex ?? 1e9) || a.title.localeCompare(b.title)).map(card)}</div>
        </div>
      ))}
    </>
  );
}

interface CardProps {
  book: LibraryEntry;
  names: Map<string, { name: string; online: boolean }>;
  onOpen(b: LibraryEntry): void;
  onDetails(b: LibraryEntry): void;
  selecting: boolean;
  selected: boolean;
  /** Continue reading: a larger cover, and where you are */
  featured?: boolean;
  /** being downloaded to this device */
  job?: DownloadJob;
}

function whereText(book: LibraryEntry, names: CardProps['names']) {
  if (book.local) return book.offline ? 'Downloaded' : 'This device';
  return book.holders
    .map((h) => names.get(h))
    .filter(Boolean)
    .map((d) => `${d!.name}${d!.online ? '' : ' (offline)'}`)
    .join(', ');
}

/** Shrink factor for a stamped title whose longest word wouldn't fit a cover's width. */
const fitOf = (title: string) => Math.min(1, 8 / Math.max(8, ...title.split(/\s+/).map((w) => w.length)));

/** A bound book: its cover art, or a cloth binding with the title stamped in gilt. The ribbon marks your place. */
function Cover({ book }: { book: LibraryEntry }) {
  const [failed, setFailed] = useState(false);
  const url = coverUrl(book);
  const st = statusOf(book);
  const pct = book.state.progress?.value.percent;
  const art = url && !failed;
  return (
    <div className={`cover ${art ? 'art' : 'cloth'}`} style={{ background: clothOf(book.title) }}>
      {art ? (
        <img src={url} alt="" loading="lazy" onError={() => setFailed(true)} />
      ) : (
        <span className="stamp">
          <span className="stamp-title" style={{ '--fit': fitOf(book.title) } as CSSProperties}>
            {book.title}
          </span>
          {book.author && <span className="stamp-author">{book.author}</span>}
        </span>
      )}
      {pct != null && st !== 'finished' && <span className="ribbon" aria-hidden="true" style={{ '--p': Math.max(0.08, Math.min(1, pct)) } as CSSProperties} />}
      {st === 'finished' && <span className="seal" aria-hidden="true" title="Finished" />}
    </div>
  );
}

/**
 * One short line about a book: its format, "Want to read", and where it lives when that
 * isn't simply this device (finished books already carry the seal on the cover).
 */
function detailLine(book: LibraryEntry, where: string, job?: DownloadJob) {
  const st = statusOf(book);
  const place = job ? (job.error ? 'download failed' : `downloading ${downloadText(job)}`) : book.local && !book.offline ? '' : book.offline ? 'downloaded' : `on ${where}`;
  return [FORMAT_LABEL[book.format], st === 'want' ? 'want to read' : '', place].filter(Boolean).join(', ');
}

function BookCard({ book, names, onOpen, onDetails, selecting, selected, featured, job }: CardProps) {
  const progress = book.state.progress?.value;
  const pct = progress?.percent;
  const where = whereText(book, names);
  const place = pct != null ? `${Math.round(pct * 100)}% read${progress?.deviceName ? ` on ${progress.deviceName}` : ''}` : '';
  return (
    <div className={`card ${featured ? 'featured' : ''} ${book.available ? '' : 'unavailable'} ${selected ? 'selected' : ''}`}>
      <button className="card-open" onClick={() => onOpen(book)} title={book.available ? book.title : `${book.title}: the devices holding it are offline`}>
        <Cover book={book} />
        {selecting && <span className={`check-dot ${selected ? 'on' : ''}`}>✓</span>}
        <span className="card-title">{book.title}</span>
        {pct != null && !featured && <span className="sr-only">{place}</span>}
      </button>
      <div className="card-sub-row">
        <div className="card-sub">{featured ? place : (book.author ?? detailLine(book, where, job))}</div>
        <button className="ghost tiny more" onClick={() => onDetails(book)} aria-label={`Details for ${book.title}`}>
          ⋯
        </button>
      </div>
      {!featured && book.author && <div className="card-sub">{detailLine(book, where, job)}</div>}
    </div>
  );
}

function BookRow({ book, names, onOpen, onDetails, selecting, selected, job }: CardProps) {
  const pct = book.state.progress?.value.percent;
  const st = statusOf(book);
  return (
    <div className={`list-row ${book.available ? '' : 'unavailable'} ${selected ? 'selected' : ''}`}>
      <button className="list-open" onClick={() => onOpen(book)}>
        {selecting && <span className={`check-dot inline-dot ${selected ? 'on' : ''}`}>✓</span>}
        <div className="mini-cover">
          <Cover book={book} />
        </div>
        <div className="list-main">
          <b>{book.title}</b>
          <span className="muted">
            {[book.author, book.series && `${book.series}${book.seriesIndex != null ? ` #${book.seriesIndex}` : ''}`].filter(Boolean).join(' · ')}
          </span>
        </div>
        <span className="muted hide-sm">{FORMAT_LABEL[book.format]}</span>
        <span className="muted hide-sm">{st ? STATUS_LABEL[st] : ''}</span>
        <span className="muted hide-sm">{job ? (job.error ? 'Download failed' : `Downloading ${downloadText(job)}`) : whereText(book, names)}</span>
        <span className="num">{pct != null ? `${Math.round(pct * 100)}%` : ''}</span>
      </button>
      <button className="ghost tiny" onClick={() => onDetails(book)} aria-label="Details">
        ⋯
      </button>
    </div>
  );
}
