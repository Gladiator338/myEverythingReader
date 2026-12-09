import { useEffect, useMemo, useRef, useState } from 'react';
import type { BlobRef, BookState, EntityState, LibraryResponse, LiveMessage, NodeInfo, PeerStatus } from '@shelfsync/core';

/** '' when the node serves the UI (desktop, browsers); absolute inside the Android shell. */
export const API_BASE = window.shelf?.apiBase ?? '';
/**
 * The Android shell's private token for its own node. Browsers and the desktop app use an
 * httpOnly cookie instead; nothing is trusted just for being on the same machine.
 */
const LOCAL_TOKEN = window.shelf?.localToken;
/** For URLs that can't carry headers (<img>, pdf.js, the live socket) in the Android shell. */
const withToken = (url: string) => (LOCAL_TOKEN ? `${url}${url.includes('?') ? '&' : '?'}k=${encodeURIComponent(LOCAL_TOKEN)}` : url);
const authHeaders = (): Record<string, string> => (LOCAL_TOKEN ? { 'x-shelf-token': LOCAL_TOKEN } : {});

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function req<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(API_BASE + path, {
    ...init,
    credentials: 'same-origin',
    headers: { ...authHeaders(), ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers as Record<string, string>) },
  });
  if (!res.ok) {
    let msg = res.statusText;
    try {
      msg = (await res.json()).error ?? msg;
    } catch {
      /* not json */
    }
    throw new ApiError(res.status, msg);
  }
  return res.json() as Promise<T>;
}
const body = (method: string, data: unknown): RequestInit => ({ method, body: JSON.stringify(data) });

export const api = {
  me: () => req<{ authorized: boolean; role?: 'app' | 'browser'; self: NodeInfo }>('/api/me'),
  pair: (code: string, name?: string) => req<{ ok: true }>('/api/pair', body('POST', { code, name })),
  clients: () => req<{ id: string; kind: 'app' | 'browser'; name: string; createdAt: number; lastSeen?: number }[]>('/api/clients'),
  revokeClient: (id: string) => req(`/api/clients/${id}`, { method: 'DELETE' }),
  rotateKey: () => req('/api/library-key/rotate', body('POST', {})),
  pairCode: () => req<{ code: string; expiresAt: number }>('/api/pair/code'),
  join: (address: string, code: string) => req('/api/join', body('POST', { address, code })),
  library: () => req<LibraryResponse>('/api/library'),
  settings: () => req<{ name: string; folders: string[]; nodeId: string; urls: string[] }>('/api/settings'),
  saveSettings: (s: { name?: string; folders?: string[] }) => req('/api/settings', body('PUT', s)),
  rescan: () => req<{ count: number }>('/api/rescan', { method: 'POST' }),
  peers: () => req<PeerStatus[]>('/api/peers'),
  addPeer: (address: string) => req('/api/peers', body('POST', { address })),
  forgetPeer: (nodeId: string) => req(`/api/peers/${nodeId}`, { method: 'DELETE' }),
  /** Write one synced field; value null deletes it. */
  write: (entity: string, field: string, value: unknown) => req<EntityState>(`/api/state/${encodeURIComponent(entity)}`, body('POST', { field, value })),
  state: () => req<Record<string, EntityState>>('/api/state'),
  importState: (state: Record<string, Record<string, unknown>>) => req<{ written: number }>('/api/import', body('POST', { state })),
  putBlob: async (data: Blob, type: string): Promise<BlobRef> => {
    const res = await fetch(`${API_BASE}/api/blobs`, { method: 'PUT', headers: { ...authHeaders(), 'content-type': type }, body: data, credentials: 'same-origin' });
    if (!res.ok) throw new ApiError(res.status, 'upload failed');
    return ((await res.json()) as { ref: BlobRef }).ref;
  },
  /** Start downloading a copy of a book to this device (keep), or delete the downloaded copy. */
  offline: (id: string, keep: boolean) => req<{ ok: true }>(`/api/offline/${id}`, { method: keep ? 'POST' : 'DELETE' }),
  /** Downloads in progress on this device. */
  downloads: () => req<DownloadJob[]>('/api/offline'),
};

// ---- downloads for offline reading ----------------------------------------------
// Only the apps keep copies. A download runs on this device's node; the UI just watches.

export interface DownloadJob {
  id: string;
  received: number;
  total: number;
  /** why it failed (kept for a few minutes) */
  error?: string;
}
let jobs: DownloadJob[] = [];
const jobListeners = new Set<() => void>();
let polling: number | undefined;
async function pollDownloads() {
  polling = -1;
  try {
    jobs = await api.downloads();
  } catch {
    /* node busy: try again */
  }
  for (const l of jobListeners) l();
  polling = jobs.some((j) => !j.error) ? window.setTimeout(pollDownloads, 1000) : undefined;
}
/** Download a book (or several) to this device to read without the device that has it. */
export async function startDownload(...ids: string[]) {
  for (const id of ids) await api.offline(id, true);
  if (polling === undefined) void pollDownloads();
}
/** This device's downloads in progress, by book id (empty outside the apps). */
export function useDownloads(): Map<string, DownloadJob> {
  const [, render] = useState(0);
  useEffect(() => {
    if (!window.shelf) return;
    const l = () => render((n) => n + 1);
    jobListeners.add(l);
    if (polling === undefined) void pollDownloads();
    return () => void jobListeners.delete(l);
  }, []);
  return useMemo(() => new Map(jobs.map((j) => [j.id, j])), [jobs]); // eslint-disable-line react-hooks/exhaustive-deps
}
/** "42%" or "12 MB" for a download in progress. */
export const downloadText = (j: DownloadJob) => (j.total ? `${Math.floor((j.received / j.total) * 100)}%` : `${Math.round(j.received / 1e6)} MB`);

export const blobUrl = (ref: string) => withToken(`${API_BASE}/api/blobs/${ref}`);
/** Absolute base URL of this device's node (for content inside EPUB iframes). */
export const nodeOrigin = () => API_BASE || location.origin;

export const bookUrl = (id: string, sub: 'file' | 'cover' | 'pages' | `pages/${number}`) => withToken(`${API_BASE}/api/open/${id}/${sub}`);

/** A short label for this reading device, e.g. "Safari on iPad". */
export function deviceLabel(): string {
  const ua = navigator.userAgent;
  const os = /iPad/.test(ua) ? 'iPad' : /iPhone/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'Linux';
  const br = window.shelf || /Electron/.test(ua) ? 'App' : /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  return `${br} on ${os}`;
}

type Listener = (m: LiveMessage) => void;
const listeners = new Set<Listener>();
let socket: WebSocket | undefined;
let retry = 1000;

function connect() {
  const base = new URL(API_BASE || location.origin);
  socket = new WebSocket(withToken(`${base.protocol === 'https:' ? 'wss' : 'ws'}://${base.host}/api/live`));
  socket.onopen = () => {
    retry = 1000;
    // we may have missed updates while disconnected
    for (const l of listeners) l({ type: 'library-changed' });
  };
  socket.onmessage = (e) => {
    const msg = JSON.parse(e.data) as LiveMessage;
    for (const l of listeners) l(msg);
  };
  socket.onclose = () => {
    socket = undefined;
    // random spread, so every open browser doesn't reconnect (and reload) at the same instant after a restart
    retry = Math.min(retry * 2, 15_000);
    setTimeout(connect, retry * (0.5 + Math.random()));
  };
}

/** Subscribe to live updates pushed by this device's node. */
export function useLive(fn: Listener) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    const l: Listener = (m) => ref.current(m);
    listeners.add(l);
    if (!socket) connect();
    return () => void listeners.delete(l);
  }, []);
}

export function useLibrary() {
  const [data, setData] = useState<LibraryResponse>();
  const [error, setError] = useState<string>();
  const load = () =>
    api
      .library()
      .then((d) => {
        setData(d);
        setError(undefined);
      })
      .catch((e: Error) => setError(e.message));
  useEffect(() => void load(), []);
  // Coalesce bursts of "library changed" and spread clients out in time, so a change seen by
  // many open browsers doesn't make them all rebuild the library on the node at once.
  const reloadTimer = useRef<number | undefined>(undefined);
  const reloadSoon = () => {
    if (reloadTimer.current) return;
    reloadTimer.current = window.setTimeout(() => {
      reloadTimer.current = undefined;
      void load();
    }, 150 + Math.random() * 850);
  };
  useEffect(() => () => window.clearTimeout(reloadTimer.current), []);
  useLive((m) => {
    if (m.type === 'library-changed') reloadSoon();
    if (m.type === 'state') {
      setData((d) => {
        if (!d) return d;
        if (m.entity === '@shelves') return { ...d, shelves: m.state as never };
        if (m.entity === '@themes') return { ...d, themes: m.state as never };
        if (m.entity === '@fonts') return { ...d, fonts: m.state as never };
        // title/author edits are merged on the node: reload to get them
        const before = d.books.find((b) => b.id === m.entity);
        if (before && before.state.meta?.ts !== (m.state.meta as { ts?: string } | undefined)?.ts) reloadSoon();
        return { ...d, books: d.books.map((b) => (b.id === m.entity ? { ...b, state: m.state as BookState } : b)) };
      });
    }
  });
  return { data, error, reload: load };
}
