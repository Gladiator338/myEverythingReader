import { useEffect, useImperativeHandle, useRef, useState } from 'react';
// The legacy build polyfills the very new JS APIs the modern build calls
// (Map.prototype.getOrInsertComputed, Math.sumPrecise, ...). Without it, PDFs render
// blank in Electron 39 / Chromium 142, Safari and most Android WebViews.
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerSrc from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { Anchor } from '@shelfsync/core';
import { API_BASE, bookUrl } from '../api.ts';
import { isDark } from '../themes.ts';
import { HIGHLIGHT_COLORS, isCenter, type AnnotationEntry, type ReaderProps, type SearchHit, type TocItem } from './types.ts';

pdfjs.GlobalWorkerOptions.workerSrc = workerSrc;

/** Decoder data copied from pdfjs-dist by the Vite build (see vite.config.ts). */
const asset = (dir: string) => new URL(`/pdfjs/${dir}/`, API_BASE || location.origin).href;
const isCancel = (e: unknown) => (e as { name?: string })?.name === 'RenderingCancelledException';
const MAX_PIXELS = 16_000_000; // bigger canvases come out blank in some browsers

type Rect = [number, number, number, number];

/** Renders one page (canvas + selectable text + highlight marks) into `host`. */
async function renderPage(
  p: PDFPageProxy,
  host: HTMLElement,
  cssScale: number,
  isCancelled: () => boolean,
  tasks: { current: RenderTask | null },
) {
  const base = p.getViewport({ scale: 1 });
  const dpr = window.devicePixelRatio || 1;
  const pixelScale = Math.min(cssScale * dpr, Math.sqrt(MAX_PIXELS / (base.width * base.height)));
  const vp = p.getViewport({ scale: pixelScale });
  const cssVp = p.getViewport({ scale: cssScale });

  // Draw off-screen, then swap in: the visible page is never blanked mid-render.
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(vp.width);
  canvas.height = Math.floor(vp.height);
  canvas.style.width = `${cssVp.width}px`;
  canvas.style.height = `${cssVp.height}px`;
  tasks.current = p.render({ canvas, viewport: vp });
  await tasks.current.promise;
  if (isCancelled()) return;

  const text = document.createElement('div');
  text.className = 'textLayer';
  text.style.setProperty('--total-scale-factor', String(cssScale));
  const marks = document.createElement('div');
  marks.className = 'pdf-marks';
  const layer = new pdfjs.TextLayer({ textContentSource: p.streamTextContent(), container: text, viewport: cssVp });

  host.style.width = `${cssVp.width}px`;
  host.style.height = `${cssVp.height}px`;
  host.replaceChildren(canvas, marks, text);
  host.dataset.rendered = String(cssScale);
  await layer.render().catch(() => {}); // text is a bonus; the page is already visible
}

/** Highlight rectangles are stored as fractions of the page, so they fit any zoom. */
function drawMarks(host: HTMLElement, page: number, annotations: AnnotationEntry[], onClick: ReaderProps['onAnnotationClick']) {
  const marks = host.querySelector('.pdf-marks');
  if (!marks) return;
  marks.replaceChildren();
  for (const [id, a] of annotations) {
    if (a.anchor.kind !== 'pdf' || a.anchor.page !== page || !a.anchor.rects) continue;
    for (const [x, y, w, h] of a.anchor.rects) {
      const m = document.createElement('div');
      m.className = 'pdf-mark';
      Object.assign(m.style, { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%`, background: HIGHLIGHT_COLORS[a.color ?? 'yellow'] });
      m.addEventListener('click', (e) => {
        e.stopPropagation();
        const r = m.getBoundingClientRect();
        onClick?.(id, { left: r.left, right: r.right, top: r.top, bottom: r.bottom });
      });
      marks.appendChild(m);
    }
  }
}

function markSearchTerm(host: HTMLElement, query: string) {
  const q = query.toLowerCase();
  for (const span of host.querySelectorAll<HTMLElement>('.textLayer span')) {
    if (span.textContent?.toLowerCase().includes(q)) {
      span.classList.add('search-hit');
      setTimeout(() => span.classList.remove('search-hit'), 2500);
    }
  }
}

export default function PdfReader(props: ReaderProps) {
  const { bookId, initial, theme, prefs, annotations, ref } = props;
  const [doc, setDoc] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(initial?.kind === 'page' ? initial.page : 1);
  const [pageError, setPageError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const pageEl = useRef<HTMLDivElement>(null);
  const task = useRef<RenderTask>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const textCache = useRef(new Map<number, string>());
  const pendingFlash = useRef<{ page: number; query?: string }>(null);
  const cb = useRef(props);
  cb.current = props;
  const scrollMode = prefs.pdfMode === 'scroll';

  const clamp = (n: number) => Math.max(1, Math.min(doc?.numPages ?? 1, n));
  const pageText = async (n: number) => {
    if (!doc) return '';
    let t = textCache.current.get(n);
    if (t == null) {
      const c = await (await doc.getPage(n)).getTextContent();
      t = c.items.map((i) => ('str' in i ? i.str + (i.hasEOL ? '\n' : '') : '')).join('');
      textCache.current.set(n, t);
    }
    return t;
  };
  const goToPage = (n: number) => {
    n = clamp(n);
    if (scrollMode) box.current?.querySelector(`[data-page="${n}"]`)?.scrollIntoView({ block: 'start' });
    else setPage(n);
  };

  useImperativeHandle(ref, () => ({
    goTo: (t) => {
      if ('page' in t) goToPage(t.page);
    },
    next: () => (scrollMode ? box.current?.scrollBy({ top: box.current.clientHeight * 0.9, behavior: 'smooth' }) : setPage((p) => clamp(p + 1))),
    prev: () => (scrollMode ? box.current?.scrollBy({ top: -box.current.clientHeight * 0.9, behavior: 'smooth' }) : setPage((p) => clamp(p - 1))),
    search: async (q, signal) => {
      if (!doc || !q.trim()) return [];
      const needle = q.trim().toLowerCase();
      const hits: SearchHit[] = [];
      let anyText = false;
      for (let n = 1; n <= doc.numPages && !signal.aborted && hits.length < 500; n++) {
        const t = await pageText(n);
        anyText ||= t.trim().length > 0;
        const lower = t.toLowerCase();
        for (let i = lower.indexOf(needle); i >= 0 && hits.length < 500; i = lower.indexOf(needle, i + needle.length)) {
          hits.push({ anchor: { kind: 'pdf', page: n }, excerpt: t.slice(Math.max(0, i - 50), i + needle.length + 70).replace(/\s+/g, ' '), label: `Page ${n}` });
        }
      }
      if (!anyText && !signal.aborted) throw new Error("This PDF has no text to search: its pages are images. Text in scanned or outlined PDFs can't be searched or highlighted.");
      return hits;
    },
    flash: (a: Anchor, query?: string) => {
      if (a.kind !== 'pdf') return;
      const host = box.current?.querySelector<HTMLElement>(`[data-page="${a.page}"]`);
      if (host?.querySelector('.textLayer') && query) markSearchTerm(host, query);
      else pendingFlash.current = { page: a.page, query };
    },
    bookmarkHere: () => ({ anchor: { kind: 'pdf', page }, label: `Page ${page}`, text: textCache.current.get(page)?.slice(0, 140).trim() }),
    speechText: () => pageText(page),
    clearSelection: () => window.getSelection()?.removeAllRanges(),
  }));

  useEffect(() => {
    textCache.current.clear();
    // Range requests: only the pages being read are transferred, even from another device.
    const loading = pdfjs.getDocument({
      url: bookUrl(bookId, 'file'),
      disableAutoFetch: true,
      rangeChunkSize: 256 * 1024,
      wasmUrl: asset('wasm'),
      iccUrl: asset('iccs'),
      cMapUrl: asset('cmaps'),
      cMapPacked: true,
      standardFontDataUrl: asset('standard_fonts'),
    });
    loading.promise.then(
      async (d) => {
        setDoc(d);
        try {
          cb.current.onToc?.(await outlineToToc(d));
        } catch {
          /* the outline is optional */
        }
      },
      (e: Error) => cb.current.onError(`Couldn't open this PDF: ${e.message}`),
    );
    return () => void loading.destroy();
  }, [bookId]);

  useEffect(() => {
    const ro = new ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }));
    if (box.current) ro.observe(box.current);
    return () => ro.disconnect();
  }, []);

  const report = (n: number) => {
    if (!doc) return;
    cb.current.onLocation({ kind: 'page', page: n }, doc.numPages > 1 ? (n - 1) / (doc.numPages - 1) : 1, `Page ${n} of ${doc.numPages}`);
  };

  // ---- single page mode --------------------------------------------------------
  useEffect(() => {
    if (scrollMode || !doc || !pageEl.current || !size.w) return;
    let cancelled = false;
    task.current?.cancel(); // stop the previous page before starting this one
    (async () => {
      try {
        const n = clamp(page);
        const p = await doc.getPage(n);
        if (cancelled) return;
        const base = p.getViewport({ scale: 1 });
        const scale = Math.min(size.w / base.width, size.h / base.height) * prefs.fontScale;
        await renderPage(p, pageEl.current!, scale, () => cancelled, task);
        if (cancelled) return;
        pageEl.current!.dataset.page = String(n);
        drawMarks(pageEl.current!, n, cb.current.annotations, cb.current.onAnnotationClick);
        if (pendingFlash.current?.page === n && pendingFlash.current.query) markSearchTerm(pageEl.current!, pendingFlash.current.query);
        pendingFlash.current = null;
        setPageError(undefined);
        report(n);
        if (n < doc.numPages) void doc.getPage(n + 1); // warm the next page
      } catch (e) {
        if (cancelled || isCancel(e)) return;
        console.error('PDF render failed', e);
        setPageError((e as Error).message || String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, page, size, prefs.fontScale, attempt, scrollMode]);

  // ---- continuous scroll mode: placeholders for every page, render the visible ones -----
  useEffect(() => {
    if (!scrollMode || !doc || !box.current || !size.w) return;
    let cancelled = false;
    const container = box.current.querySelector<HTMLElement>('.pdf-scroll')!;
    container.replaceChildren();
    const visible = new Map<number, number>();
    const tasks = new Map<number, { current: RenderTask | null }>();
    let io: IntersectionObserver | undefined;
    let current = 0;
    (async () => {
      const first = await doc.getPage(1);
      const base = first.getViewport({ scale: 1 });
      const scale = (Math.min(size.w - 24, 1100) / base.width) * prefs.fontScale;
      const hosts: HTMLElement[] = [];
      for (let n = 1; n <= doc.numPages; n++) {
        const host = document.createElement('div');
        host.className = 'pdf-page';
        host.dataset.page = String(n);
        host.style.width = `${base.width * scale}px`;
        host.style.height = `${base.height * scale}px`;
        container.appendChild(host);
        hosts.push(host);
      }
      io = new IntersectionObserver(
        (entries) => {
          for (const e of entries) {
            const n = Number((e.target as HTMLElement).dataset.page);
            if (e.isIntersecting) visible.set(n, e.intersectionRatio);
            else visible.delete(n);
            const host = e.target as HTMLElement;
            if (e.isIntersecting && host.dataset.rendered !== String(scale) && !tasks.has(n)) {
              const t = { current: null as RenderTask | null };
              tasks.set(n, t);
              void doc
                .getPage(n)
                .then((p) => renderPage(p, host, scale, () => cancelled, t))
                .then(() => {
                  if (cancelled) return;
                  drawMarks(host, n, cb.current.annotations, cb.current.onAnnotationClick);
                  if (pendingFlash.current?.page === n && pendingFlash.current.query) markSearchTerm(host, pendingFlash.current.query);
                })
                .catch((err) => !isCancel(err) && console.error('PDF render failed', err))
                .finally(() => tasks.delete(n));
            }
          }
          const top = [...visible.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
          if (top && top !== current) {
            current = top;
            setPage(top);
            report(top);
          }
        },
        { root: box.current, rootMargin: '100% 0px', threshold: [0, 0.25, 0.5, 0.75, 1] },
      );
      for (const h of hosts) io.observe(h);
      hosts[clamp(page) - 1]?.scrollIntoView({ block: 'start' });
    })();
    return () => {
      cancelled = true;
      io?.disconnect();
      for (const t of tasks.values()) t.current?.cancel();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, size.w, prefs.fontScale, scrollMode]);

  // redraw highlight marks when annotations change
  useEffect(() => {
    for (const host of box.current?.querySelectorAll<HTMLElement>('.pdf-page[data-page]') ?? []) {
      drawMarks(host, Number(host.dataset.page), annotations, cb.current.onAnnotationClick);
    }
  }, [annotations]);

  // selection on the text layer -> highlight candidate
  const onPointerUp = () => {
    setTimeout(() => {
      const sel = window.getSelection();
      const text = sel?.toString().trim();
      if (!sel || !text || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);
      const host = (range.startContainer.parentElement ?? null)?.closest<HTMLElement>('.pdf-page');
      if (!host) return;
      const n = Number(host.dataset.page);
      const hr = host.getBoundingClientRect();
      const rects: Rect[] = [...range.getClientRects()]
        .filter((r) => r.width > 1 && r.height > 1)
        .map((r) => [(r.left - hr.left) / hr.width, (r.top - hr.top) / hr.height, r.width / hr.width, r.height / hr.height]);
      const br = range.getBoundingClientRect();
      cb.current.onSelection?.({
        anchor: { kind: 'pdf', page: n, rects },
        text,
        rect: { left: br.left, right: br.right, top: br.top, bottom: br.bottom },
        percent: doc && doc.numPages > 1 ? (n - 1) / (doc.numPages - 1) : 0,
        label: `Page ${n}`,
      });
    }, 0);
  };

  const onClick = (e: React.MouseEvent) => {
    if (window.getSelection()?.toString()) return;
    if (isCenter(e.clientX, window.innerWidth, prefs.tapZone)) cb.current.onCenterTap?.();
  };

  return (
    <div
      ref={box}
      className={`pdf-view ${scrollMode ? 'scroll' : ''} ${isDark(theme.bg) ? 'dark' : ''}`}
      style={{ background: theme.bg }}
      onMouseUp={onPointerUp}
      onTouchEnd={onPointerUp}
      onClick={onClick}
    >
      {scrollMode ? <div className="pdf-scroll" /> : <div ref={pageEl} className="pdf-page" />}
      {pageError && !scrollMode && (
        <div className="pdf-page-error">
          <p>Page {page} couldn't be displayed.</p>
          <p className="muted">{pageError}</p>
          <button onClick={() => setAttempt((a) => a + 1)}>Try again</button>
        </div>
      )}
    </div>
  );
}

async function outlineToToc(d: PDFDocumentProxy): Promise<TocItem[]> {
  const outline = (await d.getOutline()) ?? [];
  const toc: TocItem[] = [];
  const walk = async (items: typeof outline, depth: number) => {
    for (const it of items) {
      let dest = it.dest;
      if (typeof dest === 'string') dest = await d.getDestination(dest);
      if (Array.isArray(dest) && dest[0]) {
        const idx = await d.getPageIndex(dest[0] as never);
        toc.push({ label: it.title, target: { kind: 'page', page: idx + 1 }, depth });
      }
      await walk(it.items ?? [], depth + 1);
    }
  };
  await walk(outline, 0);
  return toc;
}
