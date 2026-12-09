import { useEffect, useImperativeHandle, useRef } from 'react';
import ePub, { type Book, type NavItem, type Rendition } from 'epubjs';
import type { Anchor } from '@shelfsync/core';
import { bookUrl } from '../api.ts';
import { fontFaceCss } from '../themes.ts';
import { HIGHLIGHT_COLORS, isCenter, type ReaderProps, type SearchHit, type TocItem } from './types.ts';

/** The parts of epub.js's runtime API whose bundled typings are wrong or missing. */
interface EpubContents {
  document: Document;
  window: Window;
  range(cfi: string): Range;
  cfiFromRange(range: Range): string;
}
interface EpubLocation {
  start: { cfi: string; href: string };
  end: { cfi: string };
}
interface SpineItem {
  href: string;
  load(request: unknown): Promise<unknown>;
  find(q: string): { cfi: string; excerpt: string }[];
  unload(): void;
}

const STYLE_ID = 'shelf-theme';

export default function EpubReader(props: ReaderProps) {
  const { bookId, initial, theme, prefs, fonts, annotations, ref } = props;
  const el = useRef<HTMLDivElement>(null);
  const rendition = useRef<Rendition>(null);
  const book = useRef<Book>(null);
  const drawn = useRef(new Map<string, string>()); // annotation id -> "cfi|color"
  const cb = useRef(props);
  cb.current = props;
  const css = useRef('');
  const toc = useRef<TocItem[]>([]);

  const contentsList = (): EpubContents[] => {
    const c = rendition.current?.getContents() as unknown;
    return Array.isArray(c) ? (c as EpubContents[]) : c ? [c as EpubContents] : [];
  };
  const location = () => (rendition.current as unknown as { location?: EpubLocation })?.location;

  useImperativeHandle(ref, () => ({
    goTo: (t) => {
      const target = 'cfi' in t ? t.cfi : 'href' in (t as object) ? (t as unknown as { href: string }).href : undefined;
      if (target) void rendition.current?.display(target);
    },
    next: () => void rendition.current?.next(),
    prev: () => void rendition.current?.prev(),
    search: async (q, signal) => {
      const b = book.current;
      if (!b || !q.trim()) return [];
      const hits: SearchHit[] = [];
      const items = (b.spine as unknown as { spineItems: SpineItem[] }).spineItems;
      for (const item of items) {
        if (signal.aborted) break;
        try {
          await item.load(b.load.bind(b));
          for (const r of item.find(q.trim())) hits.push({ anchor: { kind: 'epub', cfi: r.cfi }, excerpt: r.excerpt, label: chapterLabel(item.href) });
        } finally {
          item.unload();
        }
        if (hits.length >= 500) break;
      }
      return hits;
    },
    flash: (a: Anchor) => {
      if (a.kind !== 'epub' || !rendition.current) return;
      const r = rendition.current;
      r.annotations.highlight(a.cfi, {}, undefined, 'shelf-flash', { fill: '#ff9800', 'fill-opacity': '0.45' });
      setTimeout(() => r.annotations.remove(a.cfi, 'highlight'), 2200);
    },
    bookmarkHere: () => {
      const loc = location();
      if (!loc) return undefined;
      let text: string | undefined;
      try {
        const c = contentsList()[0];
        const range = c?.range(loc.start.cfi);
        text = range?.startContainer.textContent?.slice(range.startOffset, range.startOffset + 140).trim();
      } catch {
        /* excerpt is optional */
      }
      return { anchor: { kind: 'epub', cfi: loc.start.cfi }, text, label: chapterLabel(loc.start.href) };
    },
    speechText: async () => {
      const loc = location();
      const c = contentsList()[0];
      if (!loc || !c) return '';
      try {
        const start = c.range(loc.start.cfi);
        const end = c.range(loc.end.cfi);
        const r = c.document.createRange();
        r.setStart(start.startContainer, start.startOffset);
        r.setEnd(end.endContainer, end.endOffset);
        return r.toString();
      } catch {
        return c.document.body?.innerText ?? '';
      }
    },
    clearSelection: () => contentsList().forEach((c) => c.window.getSelection()?.removeAllRanges()),
  }));

  function chapterLabel(href: string): string | undefined {
    const clean = href.split('#')[0];
    return toc.current.find((t) => 'cfi' in t.target && t.target.cfi.split('#')[0].endsWith(clean))?.label;
  }

  // Theme, fonts and size go into every chapter document as one <style>.
  css.current = `${fontFaceCss(fonts)}
html, body { background: ${theme.bg} !important; color: ${theme.fg} !important; }
body { line-height: ${theme.lineHeight} !important; ${theme.fontFamily ? `font-family: ${theme.fontFamily} !important;` : ''} }
${theme.fontFamily ? `p, div, span, li, blockquote { font-family: inherit !important; }` : ''}
p { margin-top: 0 !important; margin-bottom: ${theme.paragraphSpacing}em !important; line-height: inherit !important; }
a, a:visited { color: ${theme.link} !important; }
img, svg { max-width: 100%; }
::selection { background: rgba(80, 140, 255, 0.35); }`;
  const applyCss = (doc: Document) => {
    let s = doc.getElementById(STYLE_ID);
    if (!s) {
      s = doc.createElement('style');
      s.id = STYLE_ID;
      doc.head?.appendChild(s);
    }
    s.textContent = css.current;
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(bookUrl(bookId, 'file'));
        if (!res.ok) throw new Error(`could not load book (${res.status})`);
        const data = await res.arrayBuffer();
        if (cancelled || !el.current) return;
        const b = ePub(data);
        book.current = b;
        const r = b.renderTo(el.current, {
          width: '100%',
          height: '100%',
          flow: prefs.epubFlow === 'scrolled' ? 'scrolled-doc' : 'paginated',
          spread: 'auto',
          allowScriptedContent: false,
        });
        rendition.current = r;
        r.themes.fontSize(`${Math.round(prefs.fontScale * 100)}%`);

        r.hooks.content.register((c: EpubContents) => {
          applyCss(c.document);
          // taps: images open zoomable, the middle of the page toggles full-screen reading
          c.document.addEventListener('click', (e) => {
            const t = e.target as HTMLElement;
            if (t.closest('a')) return;
            const img = t.closest('img, image') as HTMLImageElement | SVGImageElement | null;
            if (img) {
              const src = img instanceof HTMLImageElement ? img.src : img.getAttribute('href') ?? img.getAttribute('xlink:href');
              if (src) cb.current.onImage?.(src);
              return;
            }
            if (c.window.getSelection()?.toString()) return;
            const frame = c.window.frameElement?.getBoundingClientRect();
            const x = (frame?.left ?? 0) + e.clientX;
            if (isCenter(x, window.innerWidth, cb.current.prefs.tapZone)) cb.current.onCenterTap?.();
          });
          c.document.addEventListener('keyup', (e) => {
            if (e.key === 'ArrowRight') void r.next();
            if (e.key === 'ArrowLeft') void r.prev();
          });
        });

        r.on('selected', (cfiRange: string, c: EpubContents) => {
          const range = c.range(cfiRange);
          const text = range.toString().trim();
          if (!text) return;
          const frame = c.window.frameElement?.getBoundingClientRect();
          const rr = range.getBoundingClientRect();
          const loc = location();
          cb.current.onSelection?.({
            anchor: { kind: 'epub', cfi: cfiRange },
            text,
            rect: { left: rr.left + (frame?.left ?? 0), right: rr.right + (frame?.left ?? 0), top: rr.top + (frame?.top ?? 0), bottom: rr.bottom + (frame?.top ?? 0) },
            percent: locationsReady ? b.locations.percentageFromCfi(cfiRange) : undefined,
            label: loc ? chapterLabel(loc.start.href) : undefined,
          });
        });

        // Whole-book percentages need a map of the text. It's cached per book because building it takes a while.
        const locKey = `shelfsync.locations.${bookId}`;
        let locationsReady = false;
        await b.ready;
        const cachedLocations = localStorage.getItem(locKey);
        if (cachedLocations) {
          b.locations.load(cachedLocations);
          locationsReady = true;
        }
        r.on('relocated', (loc: EpubLocation) => {
          // NaN = not known yet; the shell keeps the last known percentage
          const pct = locationsReady ? b.locations.percentageFromCfi(loc.start.cfi) : NaN;
          cb.current.onLocation({ kind: 'epub', cfi: loc.start.cfi }, pct, chapterLabel(loc.start.href));
          cb.current.onSelection?.(null);
        });
        await r.display(initial?.kind === 'epub' ? initial.cfi : undefined);
        // epub.js measures where the saved spot is before the book's fonts and our margins have
        // settled, and lands short of it (a spread early, or paragraphs up when scrolling).
        // Once they have, go there again.
        if (initial?.kind === 'epub') {
          const c = (r.getContents() as unknown as EpubContents[])[0];
          await c?.document.fonts?.ready;
          await new Promise((ok) => requestAnimationFrame(ok));
          if (cancelled) return;
          if (prefs.epubFlow !== 'scrolled') await r.display(initial.cfi);
          else {
            // scrolled: epub.js's own jump is off here too, so scroll the spot to the top. In a
            // window that was just shown the first scroll may not take yet: retry for a moment.
            const scroller = (r as unknown as { manager?: { container?: HTMLElement } }).manager?.container;
            for (let i = 0; i < 30 && scroller && !cancelled; i++) {
              try {
                const frame = c.window.frameElement?.getBoundingClientRect();
                const spot = c.range(initial.cfi).getBoundingClientRect();
                const by = (frame?.top ?? 0) + spot.top - scroller.getBoundingClientRect().top;
                if (Math.abs(by) < 2) break;
                scroller.scrollTop += by;
              } catch {
                break; // a CFI this chapter can't resolve: keep where epub.js put us
              }
              await new Promise((ok) => setTimeout(ok, 50));
            }
          }
        }
        drawAnnotations();

        const nav = await b.loaded.navigation;
        const items: TocItem[] = [];
        const walk = (list: NavItem[], depth: number) => {
          for (const it of list) {
            items.push({ label: it.label.trim(), target: { kind: 'epub', cfi: it.href }, depth });
            if (it.subitems?.length) walk(it.subitems, depth + 1);
          }
        };
        walk(nav.toc, 0);
        toc.current = items;
        cb.current.onToc?.(items);

        if (!locationsReady) {
          await b.locations.generate(1600);
          if (cancelled) return;
          try {
            localStorage.setItem(locKey, b.locations.save());
          } catch {
            /* storage full: regenerate next time */
          }
          locationsReady = true;
          const cfi = location()?.start?.cfi;
          if (cfi) cb.current.onLocation({ kind: 'epub', cfi }, b.locations.percentageFromCfi(cfi));
        }
      } catch (e) {
        if (!cancelled) cb.current.onError((e as Error).message);
      }
    })();
    return () => {
      cancelled = true;
      drawn.current.clear();
      rendition.current?.destroy();
      book.current?.destroy();
      rendition.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId, prefs.epubFlow]);

  // re-style open chapters when the theme or fonts change
  useEffect(() => {
    for (const c of contentsList()) applyCss(c.document);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [theme, fonts]);

  useEffect(() => {
    rendition.current?.themes.fontSize(`${Math.round(prefs.fontScale * 100)}%`);
  }, [prefs.fontScale]);

  // Draw highlights; only redraw the ones that changed.
  function drawAnnotations() {
    const r = rendition.current;
    if (!r) return;
    const want = new Map<string, string>();
    for (const [id, a] of cb.current.annotations) {
      if (a.anchor.kind === 'epub' && (a.kind === 'highlight' || a.kind === 'note')) want.set(id, `${a.anchor.cfi}|${a.color ?? 'yellow'}`);
    }
    for (const [id, key] of drawn.current) {
      if (want.get(id) !== key) {
        r.annotations.remove(key.split('|')[0], 'highlight');
        drawn.current.delete(id);
      }
    }
    for (const [id, key] of want) {
      if (drawn.current.has(id)) continue;
      const [cfi, color] = key.split('|');
      r.annotations.highlight(
        cfi,
        { id },
        (e: MouseEvent) => {
          const t = (e.target as Element).getBoundingClientRect();
          cb.current.onAnnotationClick?.(id, { left: t.left, right: t.right, top: t.top, bottom: t.bottom });
        },
        'shelf-hl',
        { fill: HIGHLIGHT_COLORS[color as keyof typeof HIGHLIGHT_COLORS] ?? HIGHLIGHT_COLORS.yellow, 'fill-opacity': '0.4', 'mix-blend-mode': 'multiply' },
      );
      drawn.current.set(id, key);
    }
  }
  useEffect(drawAnnotations, [annotations]);

  return <div ref={el} className="epub-view" style={{ left: `${theme.margin}%`, right: `${theme.margin}%` }} />;
}

