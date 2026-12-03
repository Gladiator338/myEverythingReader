import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import type { Anchor, HighlightColor } from '@shelfsync/core';
import { bookUrl } from '../api.ts';
import { HIGHLIGHT_COLORS, isCenter, type ReaderProps, type SearchHit, type TocItem } from './types.ts';

/** Character offsets <-> DOM ranges over the rendered text, so anchors survive re-rendering. */
function textNodes(root: Node): Text[] {
  const out: Text[] = [];
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) out.push(n as Text);
  return out;
}
function offsetOf(root: Node, node: Node, offset: number): number {
  let total = 0;
  for (const t of textNodes(root)) {
    if (t === node) return total + offset;
    total += t.data.length;
  }
  // node is an element: count text before it
  const r = document.createRange();
  r.setStart(root, 0);
  r.setEnd(node, offset);
  return r.toString().length;
}
function rangeOf(root: Node, start: number, end: number): Range | undefined {
  const r = document.createRange();
  let pos = 0;
  let started = false;
  for (const t of textNodes(root)) {
    const len = t.data.length;
    if (!started && start <= pos + len) {
      r.setStart(t, start - pos);
      started = true;
    }
    if (started && end <= pos + len) {
      r.setEnd(t, end - pos);
      return r;
    }
    pos += len;
  }
  return undefined;
}

const supportsHighlights = typeof CSS !== 'undefined' && 'highlights' in CSS;

export default function TextReader(props: ReaderProps & { format: 'txt' | 'md' }) {
  const { bookId, initial, theme, prefs, annotations, ref, format } = props;
  const [html, setHtml] = useState<string>();
  const [text, setText] = useState<string>();
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLElement>(null);
  const restored = useRef(false);
  const cb = useRef(props);
  cb.current = props;

  const scrollTo = (fraction: number) => {
    const s = scroller.current;
    if (s) s.scrollTop = fraction * (s.scrollHeight - s.clientHeight);
  };
  const scrollToOffset = (start: number, end = start) => {
    const s = scroller.current;
    const r = content.current && rangeOf(content.current, start, end);
    if (!s || !r) return;
    s.scrollTop += r.getBoundingClientRect().top - s.getBoundingClientRect().top - s.clientHeight / 3;
  };
  /** character offset of the first text visible at the top of the view */
  const topOffset = (): number => {
    const s = scroller.current;
    const root = content.current;
    if (!s || !root) return 0;
    const sr = s.getBoundingClientRect();
    const x = sr.left + sr.width / 2;
    for (let y = sr.top + 8; y < sr.top + 200; y += 12) {
      const pos = caretAt(x, y);
      if (pos && root.contains(pos.node)) return offsetOf(root, pos.node, pos.offset);
    }
    return 0;
  };
  const pageBy = (dir: 1 | -1) => scroller.current?.scrollBy({ top: dir * scroller.current.clientHeight * 0.9, behavior: 'smooth' });

  useImperativeHandle(ref, () => ({
    goTo: (t) => {
      if (t.kind === 'scroll') scrollTo(t.fraction);
      if (t.kind === 'text') scrollToOffset(t.start, t.end);
    },
    next: () => pageBy(1),
    prev: () => pageBy(-1),
    search: async (q) => {
      const all = content.current?.textContent ?? '';
      const needle = q.trim().toLowerCase();
      if (!needle) return [];
      const lower = all.toLowerCase();
      const hits: SearchHit[] = [];
      for (let i = lower.indexOf(needle); i >= 0 && hits.length < 500; i = lower.indexOf(needle, i + needle.length)) {
        hits.push({ anchor: { kind: 'text', start: i, end: i + needle.length }, excerpt: all.slice(Math.max(0, i - 50), i + needle.length + 70).replace(/\s+/g, ' ') });
      }
      return hits;
    },
    flash: (a: Anchor) => {
      if (a.kind !== 'text' || !supportsHighlights || !content.current) return;
      const r = rangeOf(content.current, a.start, a.end);
      if (!r) return;
      CSS.highlights.set('shelf-flash', new Highlight(r));
      setTimeout(() => CSS.highlights.delete('shelf-flash'), 2200);
    },
    bookmarkHere: () => {
      const start = topOffset();
      const all = content.current?.textContent ?? '';
      return { anchor: { kind: 'text', start, end: start }, text: all.slice(start, start + 140).trim() };
    },
    speechText: async () => (content.current?.textContent ?? '').slice(topOffset(), topOffset() + 4000),
    clearSelection: () => window.getSelection()?.removeAllRanges(),
  }));

  useEffect(() => {
    restored.current = false;
    fetch(bookUrl(bookId, 'file'))
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`could not load (${r.status})`))))
      .then(async (t) => {
        if (format === 'md') setHtml(DOMPurify.sanitize(await marked.parse(t)));
        else setText(t);
      })
      .catch((e: Error) => cb.current.onError(e.message));
  }, [bookId, format]);

  useEffect(() => {
    if ((html == null && text == null) || restored.current) return;
    restored.current = true;
    requestAnimationFrame(() => {
      if (initial?.kind === 'scroll') scrollTo(initial.fraction);
      const s = scroller.current;
      if (format === 'md' && s && content.current) {
        const heads = [...s.querySelectorAll('h1, h2, h3')] as HTMLElement[];
        cb.current.onToc?.(
          heads.map<TocItem>((h) => {
            const start = offsetOf(content.current!, h, 0);
            return { label: h.textContent ?? '', depth: Number(h.tagName[1]) - 1, target: { kind: 'text', start, end: start } };
          }),
        );
      }
      paint();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html, text]);

  // Draw highlights with the CSS Custom Highlight API (no DOM changes, so offsets stay valid).
  function paint() {
    if (!supportsHighlights || !content.current) return;
    const byColor = new Map<HighlightColor, Range[]>();
    for (const [, a] of cb.current.annotations) {
      if (a.anchor.kind !== 'text' || a.anchor.end <= a.anchor.start) continue;
      const r = rangeOf(content.current, a.anchor.start, a.anchor.end);
      if (!r) continue;
      const c = a.color ?? 'yellow';
      byColor.set(c, [...(byColor.get(c) ?? []), r]);
    }
    for (const c of Object.keys(HIGHLIGHT_COLORS) as HighlightColor[]) {
      const ranges = byColor.get(c);
      if (ranges?.length) CSS.highlights.set(`shelf-${c}`, new Highlight(...ranges));
      else CSS.highlights.delete(`shelf-${c}`);
    }
  }
  useEffect(paint, [annotations]);
  useEffect(
    () => () => {
      if (supportsHighlights) for (const c of Object.keys(HIGHLIGHT_COLORS)) CSS.highlights.delete(`shelf-${c}`);
    },
    [],
  );

  const onScroll = () => {
    const s = scroller.current!;
    const max = s.scrollHeight - s.clientHeight;
    const fraction = max > 0 ? s.scrollTop / max : 1;
    cb.current.onLocation({ kind: 'scroll', fraction }, fraction);
    cb.current.onSelection?.(null);
  };

  const onPointerUp = () =>
    setTimeout(() => {
      const sel = window.getSelection();
      const root = content.current;
      const t = sel?.toString().trim();
      if (!sel || !t || !root || sel.rangeCount === 0) return;
      const r = sel.getRangeAt(0);
      if (!root.contains(r.commonAncestorContainer)) return;
      const start = offsetOf(root, r.startContainer, r.startOffset);
      const end = offsetOf(root, r.endContainer, r.endOffset);
      const br = r.getBoundingClientRect();
      const total = root.textContent?.length || 1;
      cb.current.onSelection?.({ anchor: { kind: 'text', start, end }, text: t, rect: { left: br.left, right: br.right, top: br.top, bottom: br.bottom }, percent: start / total });
    }, 0);

  const onClick = (e: React.MouseEvent) => {
    if (window.getSelection()?.toString()) return;
    // tapped an existing highlight?
    const pos = caretAt(e.clientX, e.clientY);
    if (pos && content.current?.contains(pos.node)) {
      const off = offsetOf(content.current, pos.node, pos.offset);
      const hit = cb.current.annotations.find(([, a]) => a.anchor.kind === 'text' && off >= a.anchor.start && off < a.anchor.end);
      if (hit) {
        cb.current.onAnnotationClick?.(hit[0], { left: e.clientX, right: e.clientX, top: e.clientY - 8, bottom: e.clientY + 8 });
        return;
      }
    }
    if (isCenter(e.clientX, window.innerWidth, prefs.tapZone)) cb.current.onCenterTap?.();
  };

  return (
    <div
      ref={scroller}
      className="text-view"
      onScroll={onScroll}
      onMouseUp={onPointerUp}
      onTouchEnd={onPointerUp}
      onClick={onClick}
      style={{ fontSize: `${prefs.fontScale}rem`, background: theme.bg, color: theme.fg }}
    >
      {html != null ? (
        <article ref={content} className="prose" dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <pre ref={content as React.Ref<HTMLPreElement>} className="prose plain">
          {text}
        </pre>
      )}
    </div>
  );
}

function caretAt(x: number, y: number): { node: Node; offset: number } | undefined {
  const d = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  const p = d.caretPositionFromPoint?.(x, y);
  if (p) return { node: p.offsetNode, offset: p.offset };
  const r = d.caretRangeFromPoint?.(x, y);
  return r ? { node: r.startContainer, offset: r.startOffset } : undefined;
}
