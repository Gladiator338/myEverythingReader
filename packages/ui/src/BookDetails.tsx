import { useState } from 'react';
import type { BookMeta, LibraryEntry, LibraryResponse, ReadingStatus } from '@shelfsync/core';
import { annotationsOf } from './annotations.ts';
import { api, downloadText, startDownload, useDownloads } from './api.ts';
import { FORMAT_LABEL, STATUS_LABEL, coverUrl, shelfMembers, shelvesOf, statusOf } from './Library.tsx';
import { native } from './native.ts';

/** Shrinks a picked image to a ~600px JPEG so covers stay small to sync. */
async function resizeCover(file: File): Promise<Blob> {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, 600 / bmp.width, 900 / bmp.height);
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('could not encode image'))), 'image/jpeg', 0.85));
}

const fmtSize = (n: number) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e3)} KB`);

export default function BookDetails({ book, data, onClose, onOpen }: { book: LibraryEntry; data: LibraryResponse; onClose(): void; onOpen(): void }) {
  const meta: BookMeta = book.state.meta?.value ?? {};
  const [form, setForm] = useState({
    title: book.title,
    author: book.author ?? '',
    series: book.series ?? '',
    seriesIndex: book.seriesIndex != null ? String(book.seriesIndex) : '',
  });
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  const [busy, setBusy] = useState(false);
  const shelves = shelvesOf(data);
  const st = statusOf(book);
  const notes = annotationsOf(book.state);
  const holders = book.holders.map((h) => (h === data.self.nodeId ? 'This device' : data.peers.find((p) => p.nodeId === h)?.name ?? 'Unknown device'));
  const isApp = !!native();
  const cover = coverUrl(book);
  const job = useDownloads().get(book.id);

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      setMsg({ ok: true, text: ok });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const saveMeta = (patch: Partial<BookMeta>) => {
    const next: BookMeta = { ...meta, ...patch };
    for (const k of Object.keys(next) as (keyof BookMeta)[]) if (next[k] === undefined || next[k] === '') delete next[k];
    return api.write(book.id, 'meta', Object.keys(next).length ? next : null);
  };

  return (
    <div className="modal" onClick={onClose}>
      <div className="modal-panel details" onClick={(e) => e.stopPropagation()}>
        <div className="details-head">
          <div className="details-cover">
            {cover ? <img src={cover} alt="" /> : <div className="cover-ph">{book.title}</div>}
            <label className="button ghost tiny">
              Change cover
              <input
                type="file"
                accept="image/*"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void run(async () => saveMeta({ cover: await api.putBlob(await resizeCover(f), 'image/jpeg') }), 'Cover updated on all your devices');
                }}
              />
            </label>
            {meta.cover && (
              <button className="ghost tiny" onClick={() => void run(() => saveMeta({ cover: undefined }), 'Original cover restored')}>
                Use original
              </button>
            )}
          </div>
          <div className="details-info">
            <h2>{book.title}</h2>
            {book.author && <p>{book.author}</p>}
            <p className="muted">
              {FORMAT_LABEL[book.format]} · {fmtSize(book.size)} · on {holders.join(', ')}
              {book.offline ? ' · downloaded' : ''}
            </p>
            {book.state.progress && <p className="muted">{Math.round(book.state.progress.value.percent * 100)}% read · {notes.length} highlights & bookmarks</p>}
            <div className="inline">
              <button onClick={onOpen} disabled={!book.available}>
                {book.state.progress ? 'Continue reading' : 'Read'}
              </button>
              {isApp && !book.local && (
                <button
                  className="ghost"
                  disabled={busy || !book.available || (!!job && !job.error)}
                  title={`Keep a copy on this device (${fmtSize(book.size)}), to read it when ${holders.join(', ')} is away`}
                  onClick={() => void run(() => startDownload(book.id), 'Downloading. You can close this; it carries on.')}
                >
                  {job && !job.error ? `Downloading… ${downloadText(job)}` : '⇩ Download for offline'}
                </button>
              )}
              {isApp && book.offline && (
                <button className="ghost" disabled={busy} onClick={() => void run(() => api.offline(book.id, false), 'Download removed')}>
                  Remove download
                </button>
              )}
            </div>
          </div>
        </div>

        {job?.error ? (
          <div className="notice err">Couldn't download: {job.error}</div>
        ) : book.offline && msg?.text.startsWith('Downloading') ? (
          <div className="notice ok">Downloaded. You can read it without the other device.</div>
        ) : (
          msg && <div className={`notice ${msg.ok ? 'ok' : 'err'}`}>{msg.text}</div>
        )}

        <div className="details-grid">
          <label>
            Status
            <select value={st ?? ''} onChange={(e) => void api.write(book.id, 'status', (e.target.value || null) as ReadingStatus | null)}>
              <option value="">Not started</option>
              {(Object.keys(STATUS_LABEL) as ReadingStatus[]).map((s) => (
                <option key={s} value={s}>
                  {STATUS_LABEL[s]}
                </option>
              ))}
            </select>
          </label>
          <div>
            Shelves
            <div className="shelf-checks">
              {shelves.length === 0 && <span className="muted">No shelves yet. Create one from the library.</span>}
              {shelves.map(([id, s]) => {
                const on = shelfMembers(data, id).has(book.id);
                return (
                  <label key={id} className="check">
                    <input type="checkbox" checked={on} onChange={() => void api.write('@shelves', `member:${id}:${book.id}`, on ? null : true)} /> {s.name}
                  </label>
                );
              })}
            </div>
          </div>
        </div>

        <form
          className="details-grid"
          onSubmit={(e) => {
            e.preventDefault();
            const idx = form.seriesIndex.trim() ? Number(form.seriesIndex) : undefined;
            void run(
              () =>
                saveMeta({
                  title: form.title.trim() && form.title.trim() !== book.original.title ? form.title.trim() : undefined,
                  author: form.author.trim() !== (book.original.author ?? '') ? form.author.trim() : undefined,
                  series: form.series.trim() !== (book.original.series ?? '') ? form.series.trim() : undefined,
                  seriesIndex: idx !== book.original.seriesIndex && idx != null && !Number.isNaN(idx) ? idx : undefined,
                }),
              'Saved on all your devices',
            );
          }}
        >
          <label>
            Title
            <input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
          </label>
          <label>
            Author
            <input value={form.author} onChange={(e) => setForm({ ...form, author: e.target.value })} />
          </label>
          <label>
            Series
            <input value={form.series} onChange={(e) => setForm({ ...form, series: e.target.value })} placeholder="e.g. The Expanse" />
          </label>
          <label>
            Number in series
            <input value={form.seriesIndex} inputMode="decimal" onChange={(e) => setForm({ ...form, seriesIndex: e.target.value })} />
          </label>
          <div className="inline span2">
            <button type="submit" disabled={busy}>
              Save details
            </button>
            {book.state.meta?.value && (
              <button
                type="button"
                className="ghost"
                onClick={() => {
                  setForm({ title: book.original.title, author: book.original.author ?? '', series: book.original.series ?? '', seriesIndex: book.original.seriesIndex != null ? String(book.original.seriesIndex) : '' });
                  void run(() => saveMeta({ title: undefined, author: undefined, series: undefined, seriesIndex: undefined }), 'Restored the details from the file');
                }}
              >
                Reset to file's details
              </button>
            )}
            <button type="button" className="ghost" onClick={onClose}>
              Close
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
