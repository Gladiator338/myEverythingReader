import { describe, expect, it } from 'vitest';
import { HybridClock, Replica, decodeHlc, type BookState, type Progress } from '../src/index.ts';

/** book ids are content hashes (hex) */
const BOOK = 'b00c0001';

const prog = (page: number, device: string): Progress => ({
  locator: { kind: 'page', page },
  percent: page / 100,
  device,
});

function sync(a: Replica, b: Replica) {
  b.apply(a.opsSince(b.versionVector()));
  a.apply(b.opsSince(a.versionVector()));
}

/** Deterministic PRNG so failures reproduce. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) % 2 ** 32;
    return seed / 2 ** 32;
  };
}

describe('HybridClock', () => {
  it('is strictly increasing even when the wall clock stalls or goes back', () => {
    let t = 1000;
    const c = new HybridClock('a', () => t);
    const seen: string[] = [];
    for (let i = 0; i < 50; i++) {
      seen.push(c.now());
      t += i % 3 === 0 ? -5 : 0;
    }
    for (let i = 1; i < seen.length; i++) expect(seen[i] > seen[i - 1]).toBe(true);
  });

  it('advances past timestamps received from a clock that runs ahead', () => {
    const fast = new HybridClock('fast', () => 10_000);
    const slow = new HybridClock('slow', () => 1_000);
    const remote = fast.now();
    slow.receive(remote);
    const local = slow.now();
    expect(local > remote).toBe(true);
    expect(decodeHlc(local).wall).toBe(10_000);
  });
});

describe('Replica', () => {
  it('last writer wins per field', () => {
    let t = 0;
    const a = new Replica('a', () => t);
    const b = new Replica('b', () => t);
    t = 1;
    a.write(BOOK, 'progress', prog(10, 'a'));
    t = 2;
    b.write(BOOK, 'progress', prog(20, 'b'));
    sync(a, b);
    expect(a.getBook<BookState>(BOOK).progress?.value.locator).toEqual({ kind: 'page', page: 20 });
    expect(b.getState()).toEqual(a.getState());
  });

  it('a later write on a node with a slow clock still wins once it has seen the earlier one', () => {
    const a = new Replica('a', () => 50_000); // clock ahead
    const b = new Replica('b', () => 1_000);
    a.write(BOOK, 'progress', prog(10, 'a'));
    sync(a, b);
    b.write(BOOK, 'progress', prog(11, 'b')); // user continued reading on b
    sync(a, b);
    expect(a.getBook<BookState>(BOOK).progress?.value.locator).toEqual({ kind: 'page', page: 11 });
  });

  it('is idempotent and ignores out-of-order gaps until filled', () => {
    const a = new Replica('a');
    const b = new Replica('b');
    a.write(BOOK, 'lastOpened', 1);
    a.write(BOOK, 'lastOpened', 2);
    const [op1, op2] = a.allOps();
    expect(b.apply([op2])).toHaveLength(0); // gap
    expect(b.apply([op1, op2, op1])).toHaveLength(2);
    expect(b.apply([op1, op2])).toHaveLength(0);
    expect(b.getBook<BookState>(BOOK).lastOpened?.value).toBe(2);
  });

  it('relays ops between nodes that never meet (A<->B, then B<->C)', () => {
    const a = new Replica('a');
    const b = new Replica('b');
    const c = new Replica('c');
    a.write(BOOK, 'progress', prog(42, 'a'));
    sync(a, b);
    sync(b, c);
    expect(c.getBook<BookState>(BOOK).progress?.value.locator).toEqual({ kind: 'page', page: 42 });
  });

  it('converges under random writes and random partial syncs', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const r = rng(seed);
      let t = 0;
      const nodes = ['a', 'b', 'c', 'd'].map((id) => new Replica(id, () => t + Math.floor(r() * 50)));
      const books = ['000000b1', '000000b2', '000000b3'];
      for (let step = 0; step < 200; step++) {
        t += Math.floor(r() * 10);
        const n = nodes[Math.floor(r() * nodes.length)];
        if (r() < 0.6) {
          n.write(books[Math.floor(r() * books.length)], 'progress', prog(step, n.nodeId));
        } else {
          sync(n, nodes[Math.floor(r() * nodes.length)]);
        }
      }
      // full sync rounds
      for (let round = 0; round < 2; round++) for (const x of nodes) for (const y of nodes) sync(x, y);
      for (const n of nodes) expect(n.getState()).toEqual(nodes[0].getState());
    }
  });

  it('deletes with tombstones that converge like any other write', () => {
    let t = 0;
    const a = new Replica('a', () => t);
    const b = new Replica('b', () => t);
    t = 1;
    a.write(BOOK, 'annotation:h1', { kind: 'highlight', text: 'hi' });
    sync(a, b);
    t = 2;
    b.write(BOOK, 'annotation:h1', null); // deleted on b
    t = 3;
    a.write(BOOK, 'annotation:h2', { kind: 'bookmark' });
    sync(a, b);
    for (const r of [a, b]) {
      expect(r.getEntity(BOOK)['annotation:h1'].value).toBeNull();
      expect(r.getEntity(BOOK)['annotation:h2'].value).toEqual({ kind: 'bookmark' });
    }
  });

  it('accepts ops in the pre-0.2 format (bookId instead of entity)', () => {
    const r = new Replica('x');
    const old = { origin: 'a', seq: 1, ts: '000000000000001-000000-a', bookId: '000000b1', field: 'lastOpened', value: 5 };
    expect(r.apply([old as never])).toHaveLength(1);
    expect(r.getEntity('000000b1').lastOpened.value).toBe(5);
    expect(r.allOps()[0].entity).toBe('000000b1');
  });

  it('never lets entity or field names reach Object.prototype', () => {
    const r = new Replica('x');
    const evil = [
      { origin: 'm', seq: 1, ts: '000000000000001-000000-m', entity: '__proto__', field: 'polluted', value: 1 },
      { origin: 'm', seq: 2, ts: '000000000000002-000000-m', entity: 'constructor', field: 'prototype', value: 1 },
    ];
    r.apply(evil);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(r.getState())).toHaveLength(0);
  });

  it('keeps invalid ops in order but never applies them', () => {
    const r = new Replica('x', () => 10_000);
    const ok = (seq: number, field: string, value: unknown, wall = seq) => ({ origin: 'm', seq, ts: `${String(wall).padStart(15, '0')}-000000-m`, entity: BOOK, field, value });
    const fresh = r.apply([
      ok(1, 'isAdmin', true), // not a field books have
      ok(2, 'lastOpened', 'x'.repeat(300_000)), // oversized
      ok(3, 'status', 'finished', 10_000 + 3 * 24 * 3600_000), // 3 days in the future
      ok(4, 'progress', { percent: 0.5 }),
    ]);
    expect(fresh).toHaveLength(4); // all logged, so later ops from m still apply
    const st = r.getEntity(BOOK);
    expect(Object.keys(st)).toEqual(['progress']);
    // the future timestamp did not drag the clock forward
    expect(r.write(BOOK, 'status', 'reading').ts.startsWith('000000000010000')).toBe(true);
  });

  it('drops malformed ops', () => {
    const r = new Replica('x');
    const bad = [null, 'op', { origin: 'a', seq: 1.5, ts: '000000000000001-000000-a', entity: BOOK, field: 'status', value: 1 }, { origin: 'a', seq: 1, ts: 'tomorrow', entity: BOOK, field: 'status' }];
    expect(r.apply(bad as never)).toHaveLength(0);
    expect(r.allOps()).toHaveLength(0);
  });
});
