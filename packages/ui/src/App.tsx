import { useEffect, useState } from 'react';
import type { NodeInfo } from '@shelfsync/core';
import { parseDeepLink, parseLocatorParam } from './annotations.ts';
import { api, useLibrary } from './api.ts';
import AnnotationsHub from './AnnotationsHub.tsx';
import BookDetails from './BookDetails.tsx';
import Library from './Library.tsx';
import Mini from './Mini.tsx';
import Pair from './Pair.tsx';
import Reader from './Reader.tsx';
import Settings from './Settings.tsx';
import { useFontFaces, useUiTheme } from './themes.ts';

type Route = { page: 'library' } | { page: 'settings'; section?: string } | { page: 'annotations' } | { page: 'read'; id: string; hash: string } | { page: 'mini'; id?: string; hash: string };

function parse(hash: string): Route {
  const m = hash.match(/^#\/read\/([\w-]+)/);
  if (m) return { page: 'read', id: m[1], hash };
  const mini = hash.match(/^#\/mini(?:\/([\w-]+))?/);
  if (mini) return { page: 'mini', id: mini[1], hash };
  const s = hash.match(/^#\/settings(?:\/(\w+))?/);
  if (s) return { page: 'settings', section: s[1] };
  if (hash.startsWith('#/annotations')) return { page: 'annotations' };
  return { page: 'library' };
}

export default function App() {
  useUiTheme();
  const [me, setMe] = useState<{ authorized: boolean; role?: 'app' | 'browser'; self: NodeInfo }>();
  const [down, setDown] = useState(false);
  useEffect(() => {
    // The app's own node may still be starting (Android): keep trying for a while.
    let tries = 0;
    let timer: number;
    const attempt = () =>
      api.me().then(setMe, () => {
        if (++tries < 30) timer = window.setTimeout(attempt, 1000);
        else setDown(true);
      });
    attempt();
    return () => window.clearTimeout(timer);
  }, []);
  if (down) return <div className="loading">Can't reach the ShelfSync node. Is the app running on that device?</div>;
  if (!me) return <div className="loading">Connecting…</div>;
  if (!me.authorized) return <Pair nodeName={me.self.name} onPaired={() => api.me().then(setMe)} />;
  return <Main role={me.role} />;
}

function Main({ role }: { role?: 'app' | 'browser' }) {
  const [route, setRoute] = useState(() => parse(location.hash));
  const [details, setDetails] = useState<string>();
  const { data, error } = useLibrary();
  useFontFaces(data?.fonts);
  useEffect(() => {
    const h = () => setRoute(parse(location.hash));
    window.addEventListener('hashchange', h);
    return () => window.removeEventListener('hashchange', h);
  }, []);
  const go = (hash: string) => (location.hash = hash);

  if (!data) return <div className="loading">{error ?? 'Loading library…'}</div>;
  if (route.page === 'mini') return <Mini key={route.hash} data={data} id={route.id} at={parseLocatorParam(route.hash)} />;
  if (route.page === 'read') {
    const book = data.books.find((b) => b.id === route.id);
    if (!book) return <div className="loading">Book not found. <a href="#/">Back</a></div>;
    if (!book.available) return <div className="loading">The devices holding “{book.title}” are offline. <a href="#/">Back</a></div>;
    return <Reader key={route.hash} book={book} self={data.self} themes={data.themes} fonts={data.fonts} initialAnchor={parseDeepLink(route.hash)} initialLocator={parseLocatorParam(route.hash)} onClose={() => go('#/')} />;
  }

  const detailsBook = details ? data.books.find((b) => b.id === details) : undefined;
  return (
    <div className="library">
      <header className="lib-bar">
        <a href="#/" className="brand">
          <span className="brand-ribbon" aria-hidden="true" />
          ShelfSync
        </a>
        <nav className="tabs">
          <a href="#/" className={route.page === 'library' ? 'on' : ''}>
            Library
          </a>
          <a href="#/annotations" className={route.page === 'annotations' ? 'on' : ''}>
            Highlights
          </a>
          <a href="#/settings" className={route.page === 'settings' ? 'on' : ''}>
            Settings
          </a>
        </nav>
        <div className="devices hide-sm">
          <span className="chip online">This device</span>
          {data.peers
            .filter((p) => p.paired)
            .map((p) => (
              <span key={p.nodeId} className={`chip ${p.online ? 'online' : 'offline'}`} title={p.online ? 'online' : 'offline'}>
                {p.name}
              </span>
            ))}
        </div>
      </header>
      {route.page === 'library' && <Library data={data} onOpen={(b) => go(`#/read/${b.id}`)} onDetails={(b) => setDetails(b.id)} />}
      {route.page === 'annotations' && <AnnotationsHub data={data} />}
      {route.page === 'settings' && <Settings data={data} section={route.section} isApp={role === 'app'} />}
      {detailsBook && (
        <BookDetails
          book={detailsBook}
          data={data}
          onClose={() => setDetails(undefined)}
          onOpen={() => {
            setDetails(undefined);
            go(`#/read/${detailsBook.id}`);
          }}
        />
      )}
    </div>
  );
}
