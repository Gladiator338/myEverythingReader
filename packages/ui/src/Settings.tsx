import { useEffect, useRef, useState } from 'react';
import type { FontInfo, LibraryResponse, PeerStatus } from '@shelfsync/core';
import { newId, download } from './annotations.ts';
import { api, useLive } from './api.ts';
import { native } from './native.ts';
import ThemeEditor from './ThemeEditor.tsx';
import { safeFamily, usePrefs } from './themes.ts';

const FONT_FORMAT: Record<string, FontInfo['format']> = { ttf: 'truetype', otf: 'opentype', woff: 'woff', woff2: 'woff2' };

type Client = Awaited<ReturnType<typeof api.clients>>[number];

export default function Settings({ data, section, isApp }: { data: LibraryResponse; section?: string; isApp: boolean }) {
  const [clients, setClients] = useState<Client[]>([]);
  const [prefs, setPrefs] = usePrefs();
  const themesRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (section === 'themes') themesRef.current?.scrollIntoView();
  }, [section]);
  const [s, setS] = useState<Awaited<ReturnType<typeof api.settings>>>();
  const [peers, setPeers] = useState<PeerStatus[]>([]);
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  const [name, setName] = useState('');
  const [newFolder, setNewFolder] = useState('');
  const [peerAddr, setPeerAddr] = useState('');
  const [code, setCode] = useState<{ code: string; expiresAt: number }>();
  const [join, setJoin] = useState({ address: '', code: '' });

  const load = async () => {
    const [st, ps, cs] = await Promise.all([api.settings(), api.peers(), isApp ? api.clients() : Promise.resolve([])]);
    setS(st);
    setName(st.name);
    setPeers(ps);
    setClients(cs);
  };
  useEffect(() => void load(), []);
  useLive((m) => m.type === 'library-changed' && void api.peers().then(setPeers));

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      setMsg({ ok: true, text: ok });
      await load();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  };

  const addFolder = async (path: string) => {
    if (!path || !s) return;
    await run(() => api.saveSettings({ folders: [...s.folders, path] }), 'Folder added. Indexing…');
    setNewFolder('');
  };
  const bridge = native();

  const uploadFont = async (file: File) => {
    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
    const format = FONT_FORMAT[ext];
    if (!format) throw new Error('Use a .ttf, .otf, .woff or .woff2 font file');
    if (file.size > 15e6) throw new Error('That font file is too large (15 MB max)');
    const family = safeFamily(file.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' '));
    if (!family) throw new Error('Rename the font file to its family name, e.g. Literata.woff2');
    const blob = await api.putBlob(file, `font/${ext}`);
    await api.write('@fonts', `font:${newId()}`, { family, blob, format, addedAt: Date.now() } satisfies FontInfo);
  };
  const exportAll = async () => {
    const state = await api.state();
    const plain: Record<string, Record<string, unknown>> = {};
    for (const [entity, fields] of Object.entries(state)) {
      plain[entity] = {};
      for (const [f, r] of Object.entries(fields)) if (r) plain[entity][f] = r.value;
    }
    const titles = Object.fromEntries(data.books.map((b) => [b.id, b.title]));
    download({
      name: `shelfsync-backup-${new Date().toISOString().slice(0, 10)}.json`,
      data: new Blob([JSON.stringify({ app: 'shelfsync', version: 1, exportedAt: new Date().toISOString(), titles, state: plain }, null, 2)], { type: 'application/json' }),
    });
  };
  const importAll = async (file: File) => {
    const parsed = JSON.parse(await file.text()) as { app?: string; state?: Record<string, Record<string, unknown>> };
    if (parsed.app !== 'shelfsync' || !parsed.state) throw new Error("That isn't a ShelfSync backup file");
    const r = await api.importState(parsed.state);
    return r.written;
  };
  const fontList = Object.entries(data.fonts).filter(([, r]) => r.value);

  if (!s) return <div className="loading">Loading…</div>;
  return (
    <div className="settings">
      {msg && <div className={`notice ${msg.ok ? 'ok' : 'err'}`}>{msg.text}</div>}

      <section className="panel">
        <h2>Appearance</h2>
        <div className="row-between">
          <span>App colours on this device</span>
          <div className="seg">
            {(['system', 'light', 'dark'] as const).map((v) => (
              <button key={v} className={prefs.ui === v ? 'on' : ''} onClick={() => setPrefs({ ui: v })}>
                {v === 'system' ? 'System' : v === 'light' ? 'Light' : 'Dark'}
              </button>
            ))}
          </div>
        </div>
      </section>

      <section className="panel" ref={themesRef}>
        <h2>Reading themes</h2>
        <p className="muted">Pick the theme this device reads with. Themes you create appear on all your devices; the choice of theme stays per device.</p>
        <ThemeEditor themes={data.themes} fonts={data.fonts} />
      </section>

      <section className="panel">
        <h2>Fonts</h2>
        <p className="muted">Add your own fonts (TTF, OTF, WOFF, WOFF2). They're copied to your other devices and can be used in themes.</p>
        <ul className="list">
          {fontList.map(([k, r]) => (
            <li key={k}>
              <span style={{ fontFamily: JSON.stringify(r.value!.family), fontSize: '1.15rem', flex: 1 }}>{r.value!.family} — The quick brown fox</span>
              <button className="ghost" onClick={() => run(() => api.write('@fonts', k, null), 'Font removed')}>
                Remove
              </button>
            </li>
          ))}
          {fontList.length === 0 && <li className="muted">No custom fonts yet.</li>}
        </ul>
        <label className="button ghost">
          Add font…
          <input type="file" hidden accept=".ttf,.otf,.woff,.woff2" onChange={(e) => e.target.files?.[0] && void run(() => uploadFont(e.target.files![0]), 'Font added')} />
        </label>
      </section>

      <section className="panel">
        <h2>Your data</h2>
        <p className="muted">
          One file with your reading progress, highlights, bookmarks, shelves, book details and themes. Book files aren't included; they stay in your folders.
        </p>
        <div className="inline">
          <button onClick={() => void run(exportAll, 'Backup downloaded')}>Export backup</button>
          <label className="button ghost">
            Import backup…
            <input type="file" hidden accept="application/json,.json" onChange={(e) => e.target.files?.[0] && void run(async () => importAll(e.target.files![0]), 'Backup imported. Anything already on your devices was kept.')} />
          </label>
          <a className="button ghost" href="#/annotations">
            Export highlights…
          </a>
        </div>
      </section>

      <section className="panel">
        <h2>This device</h2>
        {isApp ? (
          <label>
            Name shown on your other devices
            <div className="inline">
              <input value={name} onChange={(e) => setName(e.target.value)} />
              <button onClick={() => run(() => api.saveSettings({ name }), 'Saved')}>Save</button>
            </div>
          </label>
        ) : (
          <p>
            <b>{s.name}</b>
          </p>
        )}
        {s.urls.length > 0 && (
          <p className="muted">
            Open from any browser on this Wi-Fi: {s.urls.map((u) => <code key={u}>{u}</code>)}
          </p>
        )}
      </section>

      <section className="panel">
        <h2>Book folders on this device</h2>
        <p className="muted">Files are read where they are; nothing is copied or uploaded.</p>
        <ul className="list">
          {s.folders.map((f) => (
            <li key={f}>
              <code>{f}</code>
              {isApp && (
                <button className="ghost" onClick={() => run(() => api.saveSettings({ folders: s.folders.filter((x) => x !== f) }), 'Folder removed')}>
                  Remove
                </button>
              )}
            </li>
          ))}
          {s.folders.length === 0 && <li className="muted">No folders yet.</li>}
        </ul>
        {!isApp && <p className="muted">Book folders can only be changed in the ShelfSync app on that device. A browser can read the books, but can't choose what the device shares.</p>}
        <div className="inline" hidden={!isApp}>
          {bridge && (
            <button
              onClick={async () => {
                const p = await bridge.pickFolder();
                if (p) await addFolder(p);
              }}
            >
              Choose folder…
            </button>
          )}
          <input placeholder={bridge ? 'or type a path' : 'Folder path on this device, e.g. /Users/me/Books'} value={newFolder} onChange={(e) => setNewFolder(e.target.value)} />
          <button onClick={() => addFolder(newFolder.trim())}>Add</button>
          <button className="ghost" onClick={() => run(async () => `Found ${(await api.rescan()).count} books`, 'Rescanned')}>
            Rescan
          </button>
        </div>
      </section>

      <section className="panel">
        <h2>Your devices</h2>
        <ul className="list">
          {peers.map((p) => (
            <li key={p.nodeId}>
              <span className={`dot ${p.online ? 'on' : ''}`} />
              <b>{p.name}</b>
              <span className="muted">
                {p.address} · {p.online ? 'online' : p.lastSeen ? `last seen ${new Date(p.lastSeen).toLocaleString()}` : 'offline'}
                {!p.paired && ' · not in this library'}
              </span>
              <button className="ghost" onClick={() => run(() => api.forgetPeer(p.nodeId), 'Device forgotten')}>
                Forget
              </button>
            </li>
          ))}
          {peers.length === 0 && <li className="muted">No other devices found yet. They appear automatically when they're on the same Wi-Fi.</li>}
        </ul>
        <div className="inline">
          <input placeholder="Add by address, e.g. 192.168.1.20" value={peerAddr} onChange={(e) => setPeerAddr(e.target.value)} />
          <button onClick={() => run(() => api.addPeer(peerAddr), 'Looking for that device…')}>Add</button>
        </div>
      </section>

      <section className="panel">
        <h2>Pair a new device</h2>
        <p className="muted">
          On the new device, open one of the addresses above in a browser (or use the app's “Join a library”), then enter this code.
        </p>
        {code ? (
          <div className="pair-code">
            {code.code}
            <span className="muted"> valid until {new Date(code.expiresAt).toLocaleTimeString()}</span>
          </div>
        ) : (
          <button onClick={() => api.pairCode().then(setCode)}>Show pairing code</button>
        )}
      </section>

      {isApp && (
        <section className="panel">
          <h2>Browsers with access</h2>
          <p className="muted">Each browser you pair gets its own key. Revoke one you no longer use, or that's on a device you lost.</p>
          <ul className="list">
            {clients.map((c) => (
              <li key={c.id}>
                <b>{c.name}</b>
                <span className="muted">
                  {c.kind === 'app' ? 'signed in from this device · ' : ''}paired {new Date(c.createdAt).toLocaleDateString()}
                  {c.lastSeen ? ` · last used ${new Date(c.lastSeen).toLocaleDateString()}` : ''}
                </span>
                <button className="ghost" onClick={() => run(() => api.revokeClient(c.id), 'Access revoked')}>
                  Revoke
                </button>
              </li>
            ))}
            {clients.length === 0 && <li className="muted">No browsers paired with this device.</li>}
          </ul>
          <h3>Reset library key</h3>
          <p className="muted">
            If a device or browser you no longer trust was ever paired, reset the key. Every other device and browser loses access, and you pair the ones you still use
            again. Books, progress and highlights stay.
          </p>
          <button
            className="ghost danger"
            onClick={() => {
              if (confirm('Reset the library key? All other devices and browsers will have to pair again.')) void run(() => api.rotateKey(), 'Key reset. Pair your other devices again.');
            }}
          >
            Reset library key
          </button>
        </section>
      )}

      {isApp && <section className="panel">
        <h2>Join another device's library</h2>
        <p className="muted">Use this on a newly installed app to share books and progress with your existing devices.</p>
        <div className="inline">
          <input placeholder="Address of a paired device" value={join.address} onChange={(e) => setJoin({ ...join, address: e.target.value })} />
          <input placeholder="6-digit code" inputMode="numeric" value={join.code} onChange={(e) => setJoin({ ...join, code: e.target.value })} />
          <button onClick={() => run(() => api.join(join.address, join.code), 'Joined. Syncing…')}>Join</button>
        </div>
      </section>}
    </div>
  );
}
