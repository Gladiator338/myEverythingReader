import type { Anchor, Annotation, FontInfo, HighlightColor, Locator, ReaderTheme } from '@shelfsync/core';
import type { DevicePrefs } from '../themes.ts';

export interface TocItem {
  label: string;
  target: Locator | Anchor;
  depth: number;
}

export interface SearchHit {
  anchor: Anchor;
  excerpt: string;
  label?: string;
}

/** What the user selected in the book, with where it is on screen (viewport coords). */
export interface SelectionInfo {
  anchor: Anchor;
  text: string;
  rect: { left: number; top: number; bottom: number; right: number };
  percent?: number;
  label?: string;
}

export interface ReaderHandle {
  goTo(target: Locator | Anchor): void;
  next(): void;
  prev(): void;
  /** Search the whole book. */
  search?(query: string, signal: AbortSignal): Promise<SearchHit[]>;
  /** Mark a search hit or anchor briefly after jumping to it. */
  flash?(anchor: Anchor, query?: string): void;
  /** Where a bookmark for the current position should point. */
  bookmarkHere?(): { anchor: Anchor; text?: string; label?: string } | undefined;
  /** Text from the current position to the end of what's on screen (or the section), for read-aloud. */
  speechText?(): Promise<string>;
  clearSelection?(): void;
}

export type AnnotationEntry = [id: string, annotation: Annotation];

export interface ReaderProps {
  bookId: string;
  initial?: Locator;
  theme: ReaderTheme;
  prefs: DevicePrefs;
  fonts: FontInfo[];
  /** highlights to draw (bookmarks are shown by the shell) */
  annotations: AnnotationEntry[];
  onLocation(locator: Locator, percent: number, label?: string): void;
  onToc?(toc: TocItem[]): void;
  onError(msg: string): void;
  onSelection?(sel: SelectionInfo | null): void;
  onAnnotationClick?(id: string, rect: SelectionInfo['rect']): void;
  /** a tap in the middle of the page (toggles full-screen reading) */
  onCenterTap?(): void;
  /** an image in the book was tapped (EPUB): show it zoomable */
  onImage?(src: string): void;
  ref?: React.Ref<ReaderHandle>;
}

export const HIGHLIGHT_COLORS: Record<HighlightColor, string> = {
  yellow: '#ffd84d',
  green: '#7bd88f',
  blue: '#6cb6ff',
  pink: '#ff8fb1',
  purple: '#c39bff',
};

/** Is a click at clientX in the centre band (not a page-turn zone)? */
export function isCenter(clientX: number, width: number, zone: number) {
  const z = (Math.max(zone, 10) / 100) * width;
  return clientX > z && clientX < width - z;
}
