import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { Anchor, Annotation, BookState, FontsState, HighlightColor, LibraryEntry, Locator, NodeInfo, Progress, ThemesState } from '@shelfsync/core';
import { annotationsOf, download, exportFiles, locatorParam, newId } from './annotations.ts';
import { api, deviceLabel, downloadText, nodeOrigin, startDownload, useDownloads, useLive } from './api.ts';
import { native } from './native.ts';
import { allThemes, liveFonts, themeVars, useActiveTheme, usePrefs } from './themes.ts';
import { chunks, speak, stopSpeaking, ttsAvailable, voices, type Voice } from './tts.ts';
import ZoomView from './ZoomView.tsx';
import { HIGHLIGHT_COLORS, type ReaderHandle, type SearchHit, type SelectionInfo, type TocItem } from './readers/types.ts';

const EpubReader = lazy(() => import('./readers/EpubReader.tsx'));
const PdfReader = lazy(() => import('./readers/PdfReader.tsx'));
const ComicReader = lazy(() => import('./readers/ComicReader.tsx'));
const TextReader = lazy(() => import('./readers/TextReader.tsx'));

const sameLocator = (a?: Locator, b?: Locator) => JSON.stringify(a) === JSON.stringify(b);
type Panel = 'toc' | 'search' | 'notes' | null;
type Popup = { kind: 'new'; sel: SelectionInfo } | { kind: 'existing'; id: string; rect: SelectionInfo['rect'] } | null;

export default function Reader({
  book,
  self,
  themes,
  fonts,
  initialAnchor,
  initialLocator,
  mini = false,
  onClose,
}: {
  book: LibraryEntry;
  self: NodeInfo;
  themes: ThemesState;
  fonts: FontsState;
  initialAnchor?: Anchor;
  /** start here instead of the saved progress (handed over from the mini or full reader) */
  initialLocator?: Locator;
  /** the desktop's docked corner reader: scrolls in place, no toolbars */
  mini?: boolean;
  onClose(): void;
}) {
  const handle = useRef<ReaderHandle>(null);
  const [savedPrefs, setPrefs] = usePrefs();
  // The mini reader always scrolls, whatever this device uses for the full reader.
  const prefs = useMemo(
    () => (mini ? { ...savedPrefs, epubFlow: 'scrolled' as const, pdfMode: 'scroll' as const, comicFit: 'width' as const, tapZone: 0, tapCenterToggles: false } : savedPrefs),
    [mini, savedPrefs],
  );
  const dock = native()?.mini;
  const job = useDownloads().get(book.id);
  const { id: themeId, theme } = useActiveTheme(themes);
  const fontList = useMemo(() => liveFonts(fonts), [fonts]);
  const [toc, setToc] = useState<TocItem[]>([]);
  const [panel, setPanel] = useState<Panel>(null);
  const [showDisplay, setShowDisplay] = useState(false);
  const [immersive, setImmersive] = useState(false);
  const [help, setHelp] = useState(false);
  const [error, setError] = useState<string>();
  const [where, setWhere] = useState({ percent: book.state.progress?.value.percent ?? 0, label: '' });
  const [remote, setRemote] = useState<Progress>();
  const [popup, setPopup] = useState<Popup>(null);
  const [noteFor, setNoteFor] = useState<{ id?: string; sel?: SelectionInfo; text: string; color?: HighlightColor }>();
  const [image, setImage] = useState<string>();
  const [state, setState] = useState<BookState>(book.state);
  const annotations = useMemo(() => annotationsOf(state), [state]);
  const highlights = useMemo(() => annotations.filter(([, a]) => a.kind !== 'bookmark'), [annotations]);
  const bookmarks = useMemo(() => annotations.filter(([, a]) => a.kind === 'bookmark'), [annotations]);

  const initial = useRef(initialLocator ?? (initialAnchor?.kind === 'epub' ? ({ kind: 'epub', cfi: initialAnchor.cfi } as Locator) : book.state.progress?.value.locator)).current;
  const current = useRef<Locator | undefined>(initial);
  const lastSent = useRef<Locator | undefined>(initial);
  const percentRef = useRef(where.percent);
  const lastPercent = useRef(where.percent);
  const pending = useRef<number | undefined>(undefined);
  const reports = useRef(0);
  const myLabel = useRef(deviceLabel()).current;
  const rtl = (book.format === 'cbz' || book.format === 'cbr') && prefs.comicRtl;
  const next = () => (rtl ? handle.current?.prev() : handle.current?.next());
  const prev = () => (rtl ? handle.current?.next() : handle.current?.prev());

  useEffect(() => setState(book.state), [book.state]);

  useEffect(() => {
    void api.write(book.id, 'lastOpened', Date.now()).catch(() => {});
    if (!book.state.status?.value) void api.write(book.id, 'status', 'reading').catch(() => {});
    return () => flush();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book.id]);

  // ---- progress -----------------------------------------------------------------
  const flush = () => {
    if (pending.current === undefined) return;
    window.clearTimeout(pending.current);
    pending.current = undefined;
    save();
  };
  const save = (): Promise<unknown> => {
    const locator = current.current;
    const percent = percentRef.current;
    if (!locator || (sameLocator(locator, lastSent.current) && percent === lastPercent.current)) return Promise.resolve();
    lastSent.current = locator;
    lastPercent.current = percent;
    const finished = percent >= 0.995;
    return api
      .write(book.id, 'progress', { locator, percent, finished, deviceName: myLabel })
      .then(() => {
        if (finished && state.status?.value !== 'finished') return api.write(book.id, 'status', 'finished');
      })
      .catch(() => (lastSent.current = undefined)); // retry with the next page turn
  };
  /** Save now and say where we are, to continue in the other (mini or full) reader. */
  const handOver = async () => {
    window.clearTimeout(pending.current);
    pending.current = undefined;
    await save();
    return current.current ? locatorParam(current.current) : undefined;
  };
  const expand = () => void handOver().then((loc) => dock?.expand(book.id, loc));
  const toCorner = () =>
    void handOver().then((loc) => {
      dock?.show(book.id, loc);
      onClose();
    });

  const onLocation = (locator: Locator, reported: number, label?: string) => {
    const percent = Number.isFinite(reported) ? reported : percentRef.current;
    const moved = !sameLocator(locator, current.current);
    current.current = locator;
    percentRef.current = percent;
    setWhere({ percent, label: label ?? '' });
    // The first report is the reader restoring the saved position (possibly rounded to a
    // page boundary on this screen); saving it would nudge other devices backwards.
    if (reports.current++ === 0) {
      lastSent.current = locator;
      if (initialAnchor) setTimeout(() => handle.current?.goTo(initialAnchor), 50); // opened from a deep link
      return;
    }
    if (!moved) return; // e.g. the percentage became known: display only
    setRemote(undefined);
    setPopup(null);
    window.clearTimeout(pending.current);
    pending.current = window.setTimeout(() => {
      pending.current = undefined;
      save();
    }, 1200);
  };

  // Save when the tab is hidden or closed (phones kill background tabs).
  useEffect(() => {
    const h = () => document.visibilityState === 'hidden' && flush();
    document.addEventListener('visibilitychange', h);
    window.addEventListener('pagehide', flush);
    return () => {
      document.removeEventListener('visibilitychange', h);
      window.removeEventListener('pagehide', flush);
    };
  });

  // Someone kept reading this book on another device: offer to jump there. Annotations update live.
  useLive((m) => {
    if (m.type !== 'state' || m.entity !== book.id) return;
    setState(m.state as BookState);
    const p = (m.state as BookState).progress?.value;
    if (!p || sameLocator(p.locator, lastSent.current) || sameLocator(p.locator, current.current)) return;
    if (p.device === self.nodeId && p.deviceName === myLabel) return;
    setRemote(p);
  });

  // ---- annotations ------------------------------------------------------------------
  const writeAnnotation = (id: string, a: Annotation | null) => {
    setState((s) => ({ ...s, [`annotation:${id}`]: { ts: '~', value: a } }) as BookState); // optimistic
    return api.write(book.id, `annotation:${id}`, a).catch((e: Error) => setError(`Couldn't save: ${e.message}`));
  };
  const createFromSelection = (sel: SelectionInfo, color: HighlightColor, note?: string) => {
    const now = Date.now();
    void writeAnnotation(newId(), {
      kind: note ? 'note' : 'highlight',
      anchor: sel.anchor,
      text: sel.text.slice(0, 4000),
      color,
      note,
      percent: sel.percent ?? percentRef.current,
      label: sel.label ?? (where.label || undefined),
      createdAt: now,
      updatedAt: now,
      deviceName: myLabel,
    });
    handle.current?.clearSelection?.();
    setPopup(null);
  };
  const updateAnnotation = (id: string, patch: Partial<Annotation>) => {
    const a = annotations.find(([x]) => x === id)?.[1];
    if (a) void writeAnnotation(id, { ...a, ...patch, updatedAt: Date.now() });
  };
  const currentBookmark = useMemo(() => {
    const here = JSON.stringify(current.current);
    return bookmarks.find(([, a]) => {
      const loc = a.anchor.kind === 'epub' ? { kind: 'epub', cfi: a.anchor.cfi } : a.anchor.kind === 'text' ? null : { kind: 'page', page: (a.anchor as { page: number }).page };
      return loc && JSON.stringify(loc) === here;
    })?.[0];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookmarks, where]);
  const toggleBookmark = () => {
    if (currentBookmark) return void writeAnnotation(currentBookmark, null);
    const b = handle.current?.bookmarkHere?.();
    if (!b) return;
    const now = Date.now();
    void writeAnnotation(newId(), { kind: 'bookmark', anchor: b.anchor, text: b.text, label: b.label ?? (where.label || undefined), percent: percentRef.current, createdAt: now, updatedAt: now, deviceName: myLabel });
  };

  // ---- read aloud ------------------------------------------------------------------
  const [speaking, setSpeaking] = useState(false);
  const speakingRef = useRef(false);
  const [voiceList, setVoiceList] = useState<Voice[]>([]);
  const startSpeaking = async () => {
    if (!handle.current?.speechText) return;
    speakingRef.current = true;
    setSpeaking(true);
    setVoiceList(await voices());
    let guard = 0;
    while (speakingRef.current && guard++ < 2000) {
      const text = await handle.current.speechText();
      for (const c of chunks(text)) {
        if (!speakingRef.current) break;
        await speak(c, { rate: prefs.ttsRate, voice: prefs.ttsVoice || undefined });
      }
      if (!speakingRef.current) break;
      const before = JSON.stringify(current.current);
      handle.current.next();
      await new Promise((r) => setTimeout(r, 900));
      if (JSON.stringify(current.current) === before) break; // end of book
    }
    speakingRef.current = false;
    setSpeaking(false);
  };
  const stop = () => {
    speakingRef.current = false;
    stopSpeaking();
    setSpeaking(false);
  };
  useEffect(() => () => stopSpeaking(), []);

  // ---- keyboard ------------------------------------------------------------------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes((e.target as HTMLElement)?.tagName)) return;
      if (mini && !['ArrowRight', 'ArrowLeft', 'PageDown', 'PageUp', 'Escape'].includes(e.key)) return; // the rest needs the full reader
      if (['ArrowRight', 'PageDown'].includes(e.key) || (e.key === ' ' && book.format !== 'txt' && book.format !== 'md')) {
        e.preventDefault();
        next();
      } else if (['ArrowLeft', 'PageUp'].includes(e.key)) prev();
      else if (e.key === 'Escape') {
        if (popup || panel || help || image || showDisplay) {
          setPopup(null);
          setPanel(null);
          setHelp(false);
          setImage(undefined);
          setShowDisplay(false);
        } else onClose();
      } else if (e.key === '/') {
        e.preventDefault();
        setPanel('search');
      } else if (e.key === 't') setPanel((p) => (p === 'toc' ? null : 'toc'));
      else if (e.key === 'n') setPanel((p) => (p === 'notes' ? null : 'notes'));
      else if (e.key === 'b') toggleBookmark();
      else if (e.key === 'f') setImmersive((v) => !v);
      else if (e.key === '?') setHelp((v) => !v);
      else if (e.key === '+' || e.key === '=') setPrefs({ fontScale: Math.min(3, +(prefs.fontScale + 0.1).toFixed(2)) });
      else if (e.key === '-') setPrefs({ fontScale: Math.max(0.5, +(prefs.fontScale - 0.1).toFixed(2)) });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const readerProps = {
    bookId: book.id,
    initial,
    theme,
    prefs,
    fonts: fontList,
    annotations: highlights,
    onLocation,
    onToc: setToc,
    onError: setError,
    onSelection: (sel: SelectionInfo | null) => setPopup(sel ? { kind: 'new', sel } : null),
    onAnnotationClick: (id: string, rect: SelectionInfo['rect']) => setPopup({ kind: 'existing', id, rect }),
    onCenterTap: () => prefs.tapCenterToggles && setImmersive((v) => !v),
    onImage: setImage,
    ref: handle,
  };
  const paged = book.format !== 'txt' && book.format !== 'md' && !(book.format === 'pdf' && prefs.pdfMode === 'scroll') && !(book.format === 'epub' && prefs.epubFlow === 'scrolled');
  const zone = prefs.tapZone;

  return (
    <div className={`reader ${immersive ? 'immersive' : ''} ${mini ? 'mini' : ''}`} style={themeVars(theme)}>
      {mini ? (
        <header className="reader-bar mini-drag">
          <div className="mini-title" title={book.title}>
            {book.title}
          </div>
          <span className="mini-pct">{Math.round(where.percent * 100)}%</span>
          <button className="ghost" onClick={expand} title="Open in the full reader" aria-label="Open in the full reader">
            ⤢
          </button>
          <button className="ghost" onClick={onClose} title="Hide the mini reader" aria-label="Hide the mini reader">
            ✕
          </button>
        </header>
      ) : (
        <header className="reader-bar">
          <button className="ghost" onClick={onClose} aria-label="Back to library">
            ← <span className="hide-sm">Library</span>
          </button>
          <div className="reader-title" title={book.title}>
            {book.title}
          </div>
          <div className="reader-tools">
            <button className={`ghost ${panel === 'toc' ? 'on' : ''}`} onClick={() => setPanel(panel === 'toc' ? null : 'toc')} title="Contents (t)" disabled={!toc.length}>
              ☰
            </button>
            {book.format !== 'cbz' && book.format !== 'cbr' && (
              <button className={`ghost ${panel === 'search' ? 'on' : ''}`} onClick={() => setPanel(panel === 'search' ? null : 'search')} title="Search in book (/)">
                ⌕
              </button>
            )}
            <button className={`ghost ${panel === 'notes' ? 'on' : ''}`} onClick={() => setPanel(panel === 'notes' ? null : 'notes')} title="Highlights & bookmarks (n)">
              ✎{annotations.length ? <sup>{annotations.length}</sup> : null}
            </button>
            <button className={`ghost ${currentBookmark ? 'on' : ''}`} onClick={toggleBookmark} title="Bookmark this page (b)">
              {currentBookmark ? '★' : '☆'}
            </button>
            {ttsAvailable() && book.format !== 'cbz' && book.format !== 'cbr' && (
              <button className={`ghost ${speaking ? 'on' : ''}`} onClick={() => (speaking ? stop() : void startSpeaking())} title="Read aloud">
                {speaking ? '■' : '🔊'}
              </button>
            )}
            <button className={`ghost ${showDisplay ? 'on' : ''}`} onClick={() => setShowDisplay((v) => !v)} title="Display settings">
              Aa
            </button>
            {native() && !book.local && (
              <button
                className={`ghost ${job && !job.error ? 'on' : ''}`}
                onClick={() => void startDownload(book.id).catch((e: Error) => setError(`Couldn't download: ${e.message}`))}
                disabled={!!job && !job.error}
                title={job?.error ? `Download failed: ${job.error}. Try again?` : job ? 'Downloading to this device' : 'Download to this device, to read it when the device that has it is away'}
              >
                {job && !job.error ? downloadText(job) : '⇩'}
              </button>
            )}
            {dock && (
              <button className="ghost hide-sm" onClick={toCorner} title="Keep reading in a small window in the corner of the screen">
                ⧉
              </button>
            )}
          </div>
        </header>
      )}

      {showDisplay && (
        <DisplaySettings format={book.format} themes={themes} themeId={themeId} onClose={() => setShowDisplay(false)} voices={voiceList} onLoadVoices={() => voices().then(setVoiceList)} />
      )}

      {remote && (
        <div className="jump-banner">
          <span>
            Read further on <b>{remote.deviceName ?? 'another device'}</b> ({Math.round(remote.percent * 100)}%)
          </span>
          <button
            onClick={() => {
              handle.current?.goTo(remote.locator);
              setRemote(undefined);
            }}
          >
            Jump there
          </button>
          <button className="ghost" onClick={() => setRemote(undefined)}>
            Stay
          </button>
        </div>
      )}

      <main className="reader-body">
        {error ? (
          <div className="reader-error">
            <p>{error}</p>
            <p className="muted">The device holding this book may have gone offline.</p>
            <button onClick={() => setError(undefined)}>Dismiss</button>
          </div>
        ) : (
          <Suspense fallback={<div className="loading">Opening…</div>}>
            {book.format === 'epub' && <EpubReader {...readerProps} />}
            {book.format === 'pdf' && <PdfReader {...readerProps} />}
            {(book.format === 'cbz' || book.format === 'cbr') && <ComicReader {...readerProps} />}
            {(book.format === 'txt' || book.format === 'md') && <TextReader {...readerProps} format={book.format} />}
          </Suspense>
        )}
        {paged && !error && zone > 0 && (
          <>
            <button className="tap-zone left" style={{ width: `${zone}%` }} aria-label={prefs.swapTapZones ? 'Next page' : 'Previous page'} onClick={() => (prefs.swapTapZones ? next() : prev())} />
            <button className="tap-zone right" style={{ width: `${zone}%` }} aria-label={prefs.swapTapZones ? 'Previous page' : 'Next page'} onClick={() => (prefs.swapTapZones ? prev() : next())} />
          </>
        )}
        {panel && (
          <nav className="drawer" onClick={() => setPanel(null)}>
            <div className="drawer-panel" onClick={(e) => e.stopPropagation()}>
              <div className="drawer-tabs">
                <button className={panel === 'toc' ? 'on' : ''} onClick={() => setPanel('toc')} disabled={!toc.length}>
                  Contents
                </button>
                {book.format !== 'cbz' && book.format !== 'cbr' && (
                  <button className={panel === 'search' ? 'on' : ''} onClick={() => setPanel('search')}>
                    Search
                  </button>
                )}
                <button className={panel === 'notes' ? 'on' : ''} onClick={() => setPanel('notes')}>
                  Notes ({annotations.length})
                </button>
              </div>
              {panel === 'toc' &&
                toc.map((t, i) => (
                  <button
                    key={i}
                    className="toc-item"
                    style={{ paddingLeft: 12 + t.depth * 16 }}
                    onClick={() => {
                      handle.current?.goTo(t.target);
                      setPanel(null);
                    }}
                  >
                    {t.label}
                  </button>
                ))}
              {panel === 'search' && (
                <SearchPanel
                  onSearch={(q, signal) => handle.current?.search?.(q, signal) ?? Promise.resolve([])}
                  onPick={(hit, q) => {
                    handle.current?.goTo(hit.anchor);
                    setTimeout(() => handle.current?.flash?.(hit.anchor, q), 600);
                    if (window.innerWidth < 700) setPanel(null);
                  }}
                />
              )}
              {panel === 'notes' && (
                <NotesPanel
                  book={book}
                  annotations={annotations}
                  onJump={(a) => {
                    handle.current?.goTo(a.anchor);
                    setTimeout(() => handle.current?.flash?.(a.anchor), 600);
                    if (window.innerWidth < 700) setPanel(null);
                  }}
                  onEdit={(id) => {
                    const a = annotations.find(([x]) => x === id)?.[1];
                    if (a) setNoteFor({ id, text: a.note ?? '' });
                  }}
                  onDelete={(id) => void writeAnnotation(id, null)}
                  onColor={(id, color) => updateAnnotation(id, { color })}
                />
              )}
            </div>
          </nav>
        )}
      </main>

      {popup && <SelectionMenu popup={popup} annotations={annotations} onClose={() => setPopup(null)} onCreate={createFromSelection} onUpdate={updateAnnotation} onDelete={(id) => {
        void writeAnnotation(id, null);
        setPopup(null);
      }} onNote={(n) => {
        setNoteFor(n);
        setPopup(null);
      }} />}

      {noteFor && (
        <div className="modal" onClick={() => setNoteFor(undefined)}>
          <form
            className="modal-panel"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              if (noteFor.id) updateAnnotation(noteFor.id, { note: noteFor.text.trim() || undefined, kind: noteFor.text.trim() ? 'note' : 'highlight' });
              else if (noteFor.sel) createFromSelection(noteFor.sel, noteFor.color ?? 'yellow', noteFor.text.trim() || undefined);
              setNoteFor(undefined);
            }}
          >
            <h3>Note</h3>
            {noteFor.sel && <blockquote className="quote">{noteFor.sel.text.slice(0, 300)}</blockquote>}
            <textarea autoFocus rows={5} value={noteFor.text} onChange={(e) => setNoteFor({ ...noteFor, text: e.target.value })} placeholder="Your thoughts…" />
            <div className="inline">
              <button type="submit">Save</button>
              <button type="button" className="ghost" onClick={() => setNoteFor(undefined)}>
                Cancel
              </button>
            </div>
          </form>
        </div>
      )}

      {image && (
        <div className="lightbox" onClick={(e) => e.target === e.currentTarget && setImage(undefined)}>
          <ZoomView src={image} />
          <button className="lightbox-close" onClick={() => setImage(undefined)} aria-label="Close">
            ✕
          </button>
        </div>
      )}

      {help && <ShortcutHelp onClose={() => setHelp(false)} />}

      {speaking && (
        <div className="tts-bar">
          <span>Reading aloud</span>
          <label>
            Speed
            <input type="range" min={0.6} max={2} step={0.1} value={prefs.ttsRate} onChange={(e) => setPrefs({ ttsRate: Number(e.target.value) })} />
          </label>
          <button onClick={stop}>Stop</button>
        </div>
      )}

      {!mini && (
        <footer className="reader-foot">
          <div className="progress">
            <div style={{ width: `${Math.round(where.percent * 100)}%` }} />
          </div>
          <span>
            {where.label ? `${where.label} · ` : ''}
            {Math.round(where.percent * 100)}%
          </span>
          <button className="ghost tiny" onClick={() => setHelp(true)} title="Keyboard shortcuts (?)">
            ?
          </button>
        </footer>
      )}
    </div>
  );
}

// ---- pieces ---------------------------------------------------------------------------

function SelectionMenu({
  popup,
  annotations,
  onClose,
  onCreate,
  onUpdate,
  onDelete,
  onNote,
}: {
  popup: NonNullable<Popup>;
  annotations: [string, Annotation][];
  onClose(): void;
  onCreate(sel: SelectionInfo, color: HighlightColor): void;
  onUpdate(id: string, patch: Partial<Annotation>): void;
  onDelete(id: string): void;
  onNote(n: { id?: string; sel?: SelectionInfo; text: string; color?: HighlightColor }): void;
}) {
  const rect = popup.kind === 'new' ? popup.sel.rect : popup.rect;
  const existing = popup.kind === 'existing' ? annotations.find(([id]) => id === popup.id)?.[1] : undefined;
  const below = rect.top < 90;
  const style: React.CSSProperties = {
    left: Math.min(Math.max(8, (rect.left + rect.right) / 2 - 130), window.innerWidth - 268),
    top: below ? rect.bottom + 10 : rect.top - 56,
  };
  const text = popup.kind === 'new' ? popup.sel.text : existing?.text ?? '';
  return (
    <div className="sel-menu" style={style} onMouseDown={(e) => e.preventDefault()}>
      {(Object.keys(HIGHLIGHT_COLORS) as HighlightColor[]).map((c) => (
        <button
          key={c}
          className={`swatch ${existing?.color === c ? 'on' : ''}`}
          style={{ background: HIGHLIGHT_COLORS[c] }}
          aria-label={`Highlight ${c}`}
          onClick={() => {
            if (popup.kind === 'new') onCreate(popup.sel, c);
            else {
              onUpdate(popup.id, { color: c });
              onClose();
            }
          }}
        />
      ))}
      <button className="ghost" onClick={() => (popup.kind === 'new' ? onNote({ sel: popup.sel, text: '' }) : onNote({ id: popup.id, text: existing?.note ?? '' }))}>
        Note
      </button>
      <button
        className="ghost"
        onClick={() => {
          void navigator.clipboard?.writeText(text);
          onClose();
        }}
      >
        Copy
      </button>
      {popup.kind === 'existing' && (
        <button className="ghost danger" onClick={() => onDelete(popup.id)}>
          Delete
        </button>
      )}
    </div>
  );
}

function SearchPanel({ onSearch, onPick }: { onSearch(q: string, signal: AbortSignal): Promise<SearchHit[]>; onPick(hit: SearchHit, q: string): void }) {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<SearchHit[]>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const ctrl = useRef<AbortController>(null);
  const run = async () => {
    ctrl.current?.abort();
    const c = new AbortController();
    ctrl.current = c;
    setBusy(true);
    setErr(undefined);
    try {
      const r = await onSearch(q, c.signal);
      if (!c.signal.aborted) setHits(r);
    } catch (e) {
      if (!c.signal.aborted) {
        setHits(undefined);
        setErr((e as Error).message);
      }
    } finally {
      if (!c.signal.aborted) setBusy(false);
    }
  };
  useEffect(() => () => ctrl.current?.abort(), []);
  return (
    <div className="search-panel">
      <form
        className="inline"
        onSubmit={(e) => {
          e.preventDefault();
          void run();
        }}
      >
        <input autoFocus placeholder="Find in book" value={q} onChange={(e) => setQ(e.target.value)} />
        <button type="submit" disabled={!q.trim() || busy}>
          {busy ? '…' : 'Find'}
        </button>
      </form>
      {err && <p className="muted">{err}</p>}
      {hits && <p className="muted">{hits.length >= 500 ? '500+ results' : `${hits.length} result${hits.length === 1 ? '' : 's'}`}</p>}
      {hits?.map((h, i) => (
        <button key={i} className="hit" onClick={() => onPick(h, q)}>
          {h.label && <small>{h.label}</small>}
          <span>{highlightTerm(h.excerpt, q)}</span>
        </button>
      ))}
    </div>
  );
}

function highlightTerm(text: string, q: string) {
  const i = text.toLowerCase().indexOf(q.trim().toLowerCase());
  if (i < 0 || !q.trim()) return text;
  return (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + q.trim().length)}</mark>
      {text.slice(i + q.trim().length)}
    </>
  );
}

function NotesPanel({
  book,
  annotations,
  onJump,
  onEdit,
  onDelete,
  onColor,
}: {
  book: LibraryEntry;
  annotations: [string, Annotation][];
  onJump(a: Annotation): void;
  onEdit(id: string): void;
  onDelete(id: string): void;
  onColor(id: string, c: HighlightColor): void;
}) {
  const [kind, setKind] = useState<'all' | 'highlight' | 'bookmark'>('all');
  const list = annotations.filter(([, a]) => kind === 'all' || (kind === 'bookmark' ? a.kind === 'bookmark' : a.kind !== 'bookmark'));
  const exp = (f: 'md' | 'csv' | 'json') => download(exportFiles([{ book, items: annotations }], f, nodeOrigin()));
  return (
    <div className="notes-panel">
      <div className="inline">
        <select value={kind} onChange={(e) => setKind(e.target.value as never)}>
          <option value="all">All</option>
          <option value="highlight">Highlights & notes</option>
          <option value="bookmark">Bookmarks</option>
        </select>
        <select value="" onChange={(e) => e.target.value && exp(e.target.value as never)} disabled={!annotations.length}>
          <option value="">Export…</option>
          <option value="md">Markdown</option>
          <option value="csv">CSV</option>
          <option value="json">JSON</option>
        </select>
      </div>
      {list.length === 0 && <p className="muted">Select text to highlight it, or press ☆ to bookmark a page.</p>}
      {list.map(([id, a]) => (
        <div key={id} className="note-item" style={{ borderColor: a.kind === 'bookmark' ? 'var(--r-line)' : HIGHLIGHT_COLORS[a.color ?? 'yellow'] }}>
          <button className="note-jump" onClick={() => onJump(a)}>
            <small>
              {a.kind === 'bookmark' ? '🔖 ' : ''}
              {[a.label, a.percent != null ? `${Math.round(a.percent * 100)}%` : ''].filter(Boolean).join(' · ')}
            </small>
            {a.text && <span className="note-text">{a.text.length > 280 ? `${a.text.slice(0, 280)}…` : a.text}</span>}
            {a.note && <span className="note-note">{a.note}</span>}
          </button>
          <div className="note-actions">
            {a.kind !== 'bookmark' &&
              (Object.keys(HIGHLIGHT_COLORS) as HighlightColor[]).map((c) => (
                <button key={c} className={`swatch small ${a.color === c ? 'on' : ''}`} style={{ background: HIGHLIGHT_COLORS[c] }} onClick={() => onColor(id, c)} aria-label={c} />
              ))}
            {a.kind !== 'bookmark' && (
              <button className="ghost tiny" onClick={() => onEdit(id)}>
                {a.note ? 'Edit note' : 'Add note'}
              </button>
            )}
            <button className="ghost tiny danger" onClick={() => onDelete(id)}>
              Delete
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

function DisplaySettings({
  format,
  themes,
  themeId,
  onClose,
  voices: voiceList,
  onLoadVoices,
}: {
  format: LibraryEntry['format'];
  themes: ThemesState;
  themeId: string;
  onClose(): void;
  voices: Voice[];
  onLoadVoices(): void;
}) {
  const [prefs, setPrefs] = usePrefs();
  const list = allThemes(themes);
  useEffect(() => onLoadVoices(), []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="display-pop" onClick={(e) => e.stopPropagation()}>
      <div className="row-between">
        <b>Display</b>
        <button className="ghost tiny" onClick={onClose}>
          ✕
        </button>
      </div>
      <div className="theme-chips">
        {Object.entries(list).map(([id, t]) => (
          <button
            key={id}
            className={`theme-chip ${id === themeId ? 'on' : ''}`}
            style={{ background: t.bg, color: t.fg, fontFamily: t.fontFamily || undefined }}
            onClick={() => setPrefs({ themeId: id, followSystem: false })}
            title={t.name}
          >
            Aa
            <small>{t.name}</small>
          </button>
        ))}
      </div>
      <label className="check">
        <input type="checkbox" checked={prefs.followSystem} onChange={(e) => setPrefs({ followSystem: e.target.checked })} /> Follow system light/dark
      </label>
      {prefs.followSystem && (
        <div className="inline">
          <select value={prefs.lightThemeId} onChange={(e) => setPrefs({ lightThemeId: e.target.value })}>
            {Object.entries(list).map(([id, t]) => (
              <option key={id} value={id}>
                Light: {t.name}
              </option>
            ))}
          </select>
          <select value={prefs.darkThemeId} onChange={(e) => setPrefs({ darkThemeId: e.target.value })}>
            {Object.entries(list).map(([id, t]) => (
              <option key={id} value={id}>
                Dark: {t.name}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="row-between">
        <span>{format === 'pdf' || format === 'cbz' || format === 'cbr' ? 'Zoom' : 'Text size'}</span>
        <div className="inline nowrap">
          <button className="ghost" onClick={() => setPrefs({ fontScale: Math.max(0.5, +(prefs.fontScale - 0.1).toFixed(2)) })}>
            A−
          </button>
          <span className="num">{Math.round(prefs.fontScale * 100)}%</span>
          <button className="ghost" onClick={() => setPrefs({ fontScale: Math.min(3, +(prefs.fontScale + 0.1).toFixed(2)) })}>
            A+
          </button>
        </div>
      </div>
      {format === 'epub' && (
        <Seg label="Layout" value={prefs.epubFlow} options={[['paginated', 'Pages'], ['scrolled', 'Scroll']]} onChange={(v) => setPrefs({ epubFlow: v })} />
      )}
      {format === 'pdf' && <Seg label="Layout" value={prefs.pdfMode} options={[['page', 'Single page'], ['scroll', 'Continuous']]} onChange={(v) => setPrefs({ pdfMode: v })} />}
      {(format === 'cbz' || format === 'cbr') && (
        <>
          <Seg label="Fit" value={prefs.comicFit} options={[['page', 'Page'], ['width', 'Width'], ['height', 'Height']]} onChange={(v) => setPrefs({ comicFit: v })} />
          <label className="check">
            <input type="checkbox" checked={prefs.comicRtl} onChange={(e) => setPrefs({ comicRtl: e.target.checked })} /> Right-to-left (manga)
          </label>
        </>
      )}
      <div className="row-between">
        <span>Tap zones</span>
        <input type="range" min={0} max={40} step={2} value={prefs.tapZone} onChange={(e) => setPrefs({ tapZone: Number(e.target.value) })} title={`${prefs.tapZone}% each side`} />
      </div>
      <label className="check">
        <input type="checkbox" checked={prefs.swapTapZones} onChange={(e) => setPrefs({ swapTapZones: e.target.checked })} /> Left side goes forward
      </label>
      <label className="check">
        <input type="checkbox" checked={prefs.tapCenterToggles} onChange={(e) => setPrefs({ tapCenterToggles: e.target.checked })} /> Tap the middle for full screen
      </label>
      {voiceList.length > 0 && (
        <label className="stack">
          Read-aloud voice
          <select value={prefs.ttsVoice} onChange={(e) => setPrefs({ ttsVoice: e.target.value })}>
            <option value="">System default</option>
            {voiceList.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name} ({v.lang})
              </option>
            ))}
          </select>
        </label>
      )}
      <a href="#/settings/themes" className="muted">
        Create or edit themes →
      </a>
    </div>
  );
}

function Seg<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: [T, string][]; onChange(v: T): void }) {
  return (
    <div className="row-between">
      <span>{label}</span>
      <div className="seg">
        {options.map(([v, l]) => (
          <button key={v} className={v === value ? 'on' : ''} onClick={() => onChange(v)}>
            {l}
          </button>
        ))}
      </div>
    </div>
  );
}

function ShortcutHelp({ onClose }: { onClose(): void }) {
  const rows: [string, string][] = [
    ['→ / PgDn / Space', 'Next page'],
    ['← / PgUp', 'Previous page'],
    ['/', 'Search in book'],
    ['t', 'Contents'],
    ['n', 'Highlights & bookmarks'],
    ['b', 'Bookmark this page'],
    ['f', 'Full-screen reading'],
    ['+ / −', 'Text size / zoom'],
    ['Esc', 'Close panel / back to library'],
    ['?', 'This help'],
  ];
  return (
    <div className="modal" onClick={onClose}>
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <h3>Keyboard shortcuts</h3>
        <table className="keys">
          <tbody>
            {rows.map(([k, d]) => (
              <tr key={k}>
                <td>
                  <kbd>{k}</kbd>
                </td>
                <td>{d}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="muted">Select text to highlight it. Tap a highlight to recolour, add a note or delete it.</p>
        <button onClick={onClose}>Close</button>
      </div>
    </div>
  );
}
