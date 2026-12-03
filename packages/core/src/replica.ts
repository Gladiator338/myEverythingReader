import { HLC_RE, HybridClock, MAX_DRIFT_MS, decodeHlc } from './hlc.ts';
import { isValidField, type EntityState, type LibraryState, type Op, type VersionVector } from './types.ts';

/** Largest value one field may hold (JSON), e.g. a long note. */
export const MAX_VALUE_BYTES = 256 * 1024;
const ORIGIN_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * How to treat an op that arrived from somewhere:
 * - 'drop': malformed; it can't be placed in the log at all.
 * - 'inert': well-formed but not acceptable (unknown field, oversized, timestamp from the far
 *   future). It is kept in the log, so later ops from the same device still apply in order,
 *   but it never changes state or the clock.
 * - 'ok'
 */
export function checkOp(op: unknown, now: number = Date.now()): 'ok' | 'inert' | 'drop' {
  if (!op || typeof op !== 'object') return 'drop';
  const o = op as Partial<Op>;
  if (typeof o.origin !== 'string' || !ORIGIN_RE.test(o.origin)) return 'drop';
  if (typeof o.seq !== 'number' || !Number.isSafeInteger(o.seq) || o.seq < 1) return 'drop';
  if (typeof o.ts !== 'string' || !HLC_RE.test(o.ts)) return 'drop';
  if (typeof o.entity !== 'string' || typeof o.field !== 'string') return 'drop';
  if (!isValidField(o.entity, o.field)) return 'inert';
  if (decodeHlc(o.ts).wall > now + MAX_DRIFT_MS) return 'inert';
  let size: number;
  try {
    size = JSON.stringify(o.value ?? null).length;
  } catch {
    return 'inert';
  }
  return size > MAX_VALUE_BYTES ? 'inert' : 'ok';
}

/**
 * A replica of the shared reading state.
 *
 * Every write becomes an Op stamped with (origin, seq, HLC). Ops are kept per
 * origin so any node can forward anyone's ops: syncing A<->B then B<->C gets
 * A's writes to C. State is a last-writer-wins register per (entity, field),
 * ordered by HLC, so applying ops in any order, any number of times, converges.
 */
export class Replica {
  readonly clock: HybridClock;
  private readonly log = new Map<string, Op[]>();
  // No prototype: entity and field names come from other devices and must never reach Object.prototype.
  private readonly state: LibraryState = Object.create(null);

  constructor(
    readonly nodeId: string,
    physical?: () => number,
  ) {
    this.clock = new HybridClock(nodeId, physical);
  }

  /** Record a local write. Returns the op so it can be persisted/broadcast. */
  write(entity: string, field: string, value: unknown): Op {
    const mine = this.log.get(this.nodeId) ?? [];
    const op: Op = {
      origin: this.nodeId,
      seq: mine.length + 1,
      ts: this.clock.now(),
      entity,
      field,
      value,
    };
    this.apply([op]);
    return op;
  }

  /** Apply ops from anywhere. Returns those that were new (for persistence/forwarding). */
  apply(ops: Op[]): Op[] {
    const fresh: Op[] = [];
    // Sort so per-origin contiguity checks work even if a batch arrives shuffled.
    // Ops written before v0.2 named the entity `bookId`.
    if (!Array.isArray(ops)) return fresh;
    const now = this.clock.physical();
    const normalized = ops
      .map((o): unknown => (o && typeof o === 'object' && !('entity' in o) && 'bookId' in o ? { ...(o as object), entity: (o as unknown as { bookId: string }).bookId } : o))
      .filter((o): o is Op => checkOp(o, now) !== 'drop');
    const sorted = [...normalized].sort((a, b) => (a.origin === b.origin ? a.seq - b.seq : a.origin < b.origin ? -1 : 1));
    for (const raw of sorted) {
      const op: Op = { origin: raw.origin, seq: raw.seq, ts: raw.ts, entity: raw.entity, field: raw.field, value: raw.value ?? null };
      const list = this.log.get(op.origin) ?? [];
      if (op.seq <= list.length) continue; // already have it
      if (op.seq !== list.length + 1) continue; // gap: wait for the missing ops
      list.push(op);
      this.log.set(op.origin, list);
      fresh.push(op);
      if (checkOp(op, now) !== 'ok') continue; // kept for ordering, never applied
      if (op.origin !== this.nodeId) this.clock.receive(op.ts);
      this.merge(op);
    }
    return fresh;
  }

  private merge(op: Op): void {
    const entity = (this.state[op.entity] ??= Object.create(null) as EntityState);
    const cur = entity[op.field];
    if (!cur || op.ts > cur.ts) entity[op.field] = { ts: op.ts, value: op.value };
  }

  versionVector(): VersionVector {
    const vv: VersionVector = {};
    for (const [origin, list] of this.log) vv[origin] = list.length;
    return vv;
  }

  /** Ops the holder of `vv` hasn't seen. */
  opsSince(vv: VersionVector): Op[] {
    const out: Op[] = [];
    for (const [origin, list] of this.log) {
      const have = vv[origin] ?? 0;
      if (have < list.length) out.push(...list.slice(have));
    }
    return out;
  }

  allOps(): Op[] {
    return this.opsSince({});
  }

  getState(): LibraryState {
    return this.state;
  }

  getEntity<T = EntityState>(entity: string): T {
    return (this.state[entity] ?? {}) as T;
  }

  /** @deprecated use getEntity */
  getBook<T = EntityState>(bookId: string): T {
    return this.getEntity<T>(bookId);
  }
}
