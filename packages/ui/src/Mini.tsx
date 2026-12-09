import { useState } from 'react';
import type { LibraryResponse, Locator } from '@shelfsync/core';
import { native } from './native.ts';
import Reader from './Reader.tsx';

/**
 * The desktop's mini reader: the book you're reading, docked in a bottom corner of the screen.
 * It scrolls in place; ⤢ opens the same spot in the main window.
 */
export default function Mini({ data, id, at }: { data: LibraryResponse; id?: string; at?: Locator }) {
  // Picked once: a page turn elsewhere mustn't swap the book out from under you.
  const [bookId] = useState(
    () =>
      id ??
      data.books
        .filter((b) => b.available && b.state.lastOpened?.value)
        .sort((a, b) => (b.state.lastOpened?.value ?? 0) - (a.state.lastOpened?.value ?? 0))[0]?.id,
  );
  const book = bookId ? data.books.find((b) => b.id === bookId) : undefined;
  const mini = native()?.mini;

  if (!book || !book.available)
    return (
      <div className="mini-empty">
        <header className="mini-drag" />
        <p>{book ? `The devices holding “${book.title}” are offline.` : 'Open a book in your library, and it will be here to read in the corner.'}</p>
        <div className="inline">
          <button onClick={() => mini?.expand()}>Open library</button>
          <button className="ghost" onClick={() => mini?.hide()}>
            Hide
          </button>
        </div>
      </div>
    );
  return <Reader key={book.id} book={book} self={data.self} themes={data.themes} fonts={data.fonts} initialLocator={at} mini onClose={() => mini?.hide()} />;
}
