export type BookFormat = 'epub' | 'pdf' | 'cbz' | 'cbr' | 'txt' | 'md';

export const FORMAT_BY_EXT: Record<string, BookFormat> = {
  '.epub': 'epub',
  '.pdf': 'pdf',
  '.cbz': 'cbz',
  '.cbr': 'cbr',
  '.txt': 'txt',
  '.md': 'md',
  '.markdown': 'md',
};

/** A book as published in a node's catalog. Never contains the local path. */
export interface CatalogBook {
  id: string;
  title: string;
  author?: string;
  series?: string;
  seriesIndex?: number;
  format: BookFormat;
  size: number;
  hasCover: boolean;
  addedAt: number;
}

export interface NodeInfo {
  nodeId: string;
  name: string;
  port: number;
  version: string;
  platform: string;
}

/** Where the reader is inside a book. */
export type Locator =
  | { kind: 'epub'; cfi: string }
  | { kind: 'page'; page: number }
  | { kind: 'scroll'; fraction: number };

export interface Progress {
  locator: Locator;
  /** 0..1 */
  percent: number;
  finished?: boolean;
  /** nodeId of the device the progress was made on */
  device: string;
  deviceName?: string;
}

/** A blob in the content-addressed store, e.g. "sha256:<64 hex>". Fonts and custom covers. */
export type BlobRef = `sha256:${string}`;
export const BLOB_RE = /^sha256:[0-9a-f]{64}$/;

export type ReadingStatus = 'want' | 'reading' | 'finished';

/** User edits that override what was extracted from the file. */
export interface BookMeta {
  title?: string;
  author?: string;
  series?: string;
  seriesIndex?: number;
  cover?: BlobRef;
}

/** Where an annotation sits, per format. */
export type Anchor =
  | { kind: 'epub'; cfi: string }
  | { kind: 'pdf'; page: number; rects?: [number, number, number, number][] }
  | { kind: 'text'; start: number; end: number }
  | { kind: 'page'; page: number };

export type HighlightColor = 'yellow' | 'green' | 'blue' | 'pink' | 'purple';

export interface Annotation {
  kind: 'highlight' | 'bookmark' | 'note';
  anchor: Anchor;
  /** the selected text, or a short excerpt for bookmarks */
  text?: string;
  color?: HighlightColor;
  note?: string;
  /** rough position, for sorting and display */
  percent?: number;
  label?: string;
  createdAt: number;
  updatedAt: number;
  deviceName?: string;
}

export interface Shelf {
  name: string;
  createdAt: number;
}

export interface ReaderTheme {
  name: string;
  bg: string;
  fg: string;
  link: string;
  /** tint used for the UI chrome lines etc. */
  line: string;
  fontFamily: string;
  lineHeight: number;
  /** horizontal page margin, % of width */
  margin: number;
  paragraphSpacing: number;
  builtIn?: boolean;
}

export interface FontInfo {
  family: string;
  blob: BlobRef;
  format: 'truetype' | 'opentype' | 'woff' | 'woff2';
  addedAt: number;
}

/**
 * Replicated fields. Entities are book ids, or one of the collections below.
 * A value of null is a deletion (tombstone); last-writer-wins still applies.
 */
export interface BookState {
  progress?: Register<Progress>;
  lastOpened?: Register<number>;
  meta?: Register<BookMeta | null>;
  status?: Register<ReadingStatus | null>;
  [annotation: `annotation:${string}`]: Register<Annotation | null>;
}
export interface ShelvesState {
  [shelf: `shelf:${string}`]: Register<Shelf | null>;
  /** member:<shelfId>:<bookId> */
  [member: `member:${string}`]: Register<true | null>;
}
export interface ThemesState {
  [theme: `theme:${string}`]: Register<ReaderTheme | null>;
}
export interface FontsState {
  [font: `font:${string}`]: Register<FontInfo | null>;
}

export const SHELVES = '@shelves';
export const THEMES = '@themes';
export const FONTS = '@fonts';

/** Which fields may be written on which entity. */
export function isValidField(entity: string, field: string): boolean {
  const id = '[A-Za-z0-9_-]{1,64}';
  if (entity === SHELVES) return new RegExp(`^(shelf:${id}|member:${id}:${id})$`).test(field);
  if (entity === THEMES) return new RegExp(`^theme:${id}$`).test(field);
  if (entity === FONTS) return new RegExp(`^font:${id}$`).test(field);
  if (!/^[0-9a-f]{8,64}$/.test(entity)) return false; // book ids are content hashes
  return ['progress', 'lastOpened', 'meta', 'status'].includes(field) || new RegExp(`^annotation:${id}$`).test(field);
}

export interface Op {
  origin: string;
  seq: number;
  /** HLC timestamp string, lexicographically ordered */
  ts: string;
  /** book id or a collection such as @shelves */
  entity: string;
  field: string;
  value: unknown;
}

export type VersionVector = Record<string, number>;

export interface Register<T> {
  ts: string;
  value: T;
}
export type EntityState = Record<string, Register<unknown>>;
export type LibraryState = Record<string, EntityState>;

export interface PeerStatus {
  nodeId: string;
  name: string;
  address?: string;
  online: boolean;
  paired: boolean;
  lastSeen?: number;
  platform?: string;
}

export interface LibraryEntry extends CatalogBook {
  /** extracted values before user edits (title/author above already include edits) */
  original: { title: string; author?: string; series?: string; seriesIndex?: number };
  series?: string;
  seriesIndex?: number;
  /** a downloaded copy kept for offline reading */
  offline?: boolean;
  /** nodeIds holding this book */
  holders: string[];
  /** true if at least one holder (or this node) is reachable now */
  available: boolean;
  local: boolean;
  state: BookState;
}

export interface LibraryResponse {
  self: NodeInfo;
  peers: PeerStatus[];
  books: LibraryEntry[];
  shelves: ShelvesState;
  themes: ThemesState;
  fonts: FontsState;
}

/** Messages pushed over the UI live socket. */
export type LiveMessage =
  | { type: 'state'; entity: string; state: EntityState }
  | { type: 'library-changed' };
