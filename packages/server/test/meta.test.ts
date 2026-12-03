import { describe, expect, it } from 'vitest';
import { comicPages } from '../src/library/meta.ts';

describe('comic page order', () => {
  it('sorts numbers naturally and skips junk entries', () => {
    expect(comicPages(['p10.jpg', 'p2.jpg', 'P1.png', '__MACOSX/p1.jpg', '.hidden.png', 'notes.txt', 'ch10/p1.jpg', 'ch2/p1.jpg'])).toEqual([
      'ch2/p1.jpg',
      'ch10/p1.jpg',
      'P1.png',
      'p2.jpg',
      'p10.jpg',
    ]);
  });
});
