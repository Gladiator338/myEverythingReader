/**
 * Hybrid logical clock. Encoded timestamps compare correctly as plain strings:
 *   <wall ms, 15 digits>-<counter, 6 base36>-<nodeId>
 * Tolerates skewed wall clocks: a node that receives a timestamp from the
 * future advances past it, so causally later writes always win.
 */
export interface HlcParts {
  wall: number;
  counter: number;
  node: string;
}

export function encodeHlc(p: HlcParts): string {
  return `${String(p.wall).padStart(15, '0')}-${p.counter.toString(36).padStart(6, '0')}-${p.node}`;
}

export function decodeHlc(ts: string): HlcParts {
  const [wall, counter, ...node] = ts.split('-');
  return { wall: Number(wall), counter: parseInt(counter, 36), node: node.join('-') };
}

/** Timestamps further ahead of this device's clock than this are not trusted. */
export const MAX_DRIFT_MS = 24 * 3600_000;

export const HLC_RE = /^\d{15}-[0-9a-z]{6}-[A-Za-z0-9_-]{1,64}$/;

export class HybridClock {
  private wall = 0;
  private counter = 0;

  constructor(
    private readonly node: string,
    readonly physical: () => number = Date.now,
  ) {}

  now(): string {
    const pt = this.physical();
    if (pt > this.wall) {
      this.wall = pt;
      this.counter = 0;
    } else {
      this.counter++;
    }
    return encodeHlc({ wall: this.wall, counter: this.counter, node: this.node });
  }

  receive(ts: string): void {
    const r = decodeHlc(ts);
    const pt = this.physical();
    // A timestamp far in the future would drag this clock (and every later write) with it.
    if (!Number.isFinite(r.wall) || r.wall > pt + MAX_DRIFT_MS) return;
    const maxWall = Math.max(this.wall, r.wall, pt);
    if (maxWall === this.wall && maxWall === r.wall) {
      this.counter = Math.max(this.counter, r.counter) + 1;
    } else if (maxWall === this.wall) {
      this.counter++;
    } else if (maxWall === r.wall) {
      this.counter = r.counter + 1;
    } else {
      this.counter = 0;
    }
    this.wall = maxWall;
  }
}
