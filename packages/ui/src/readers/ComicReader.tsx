import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import { bookUrl } from '../api.ts';
import ZoomView from '../ZoomView.tsx';
import { isCenter, type ReaderProps } from './types.ts';

/** Pages are extracted on the device that holds the archive, so only images travel. */
export default function ComicReader({ bookId, initial, theme, prefs, onLocation, onError, onCenterTap, ref }: ReaderProps) {
  const [count, setCount] = useState(0);
  const [page, setPage] = useState(initial?.kind === 'page' ? initial.page : 1);
  const cb = useRef({ onLocation, onError, onCenterTap });
  cb.current = { onLocation, onError, onCenterTap };
  const clamp = (n: number) => Math.max(1, Math.min(count || 1, n));

  useImperativeHandle(ref, () => ({
    goTo: (l) => {
      if ('page' in l) setPage(clamp(l.page));
    },
    next: () => setPage((p) => clamp(p + 1)),
    prev: () => setPage((p) => clamp(p - 1)),
    bookmarkHere: () => ({ anchor: { kind: 'page', page }, label: `Page ${page}` }),
  }));

  useEffect(() => {
    fetch(bookUrl(bookId, 'pages'))
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`could not open comic (${r.status})`))))
      .then((d: { count: number }) => setCount(d.count))
      .catch((e: Error) => cb.current.onError(e.message));
  }, [bookId]);

  useEffect(() => {
    if (!count) return;
    cb.current.onLocation({ kind: 'page', page }, count > 1 ? (page - 1) / (count - 1) : 1, `Page ${page} of ${count}`);
    for (const n of [page + 1, page + 2]) if (n <= count) new Image().src = bookUrl(bookId, `pages/${n - 1}`);
  }, [bookId, count, page]);

  return (
    <div className={`comic-view fit-${prefs.comicFit}`} style={{ background: theme.bg === '#ffffff' ? '#111' : theme.bg }}>
      {count > 0 && (
        <ZoomView
          src={bookUrl(bookId, `pages/${page - 1}`)}
          alt={`Page ${page}`}
          fit={prefs.comicFit}
          onTap={(e) => isCenter(e.clientX, window.innerWidth, prefs.tapZone) && cb.current.onCenterTap?.()}
        />
      )}
    </div>
  );
}
