import { closeSync, existsSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { Replica, type Op } from '@shelfsync/core';

/** Replica persisted as an append-only JSONL log of every op it has accepted. */
export class PersistentReplica {
  readonly replica: Replica;
  private readonly file: string;
  /**
   * Kept open for the node's lifetime. Opening and closing the file for every write
   * (appendFileSync) cost ~8 ms a write on macOS and capped a node at ~100 writes/s;
   * a write to an open descriptor takes microseconds.
   */
  private fd?: number;

  constructor(dataDir: string, nodeId: string) {
    this.replica = new Replica(nodeId);
    this.file = join(dataDir, 'ops.jsonl');
    if (existsSync(this.file)) {
      const ops: Op[] = [];
      for (const line of readFileSync(this.file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          ops.push(JSON.parse(line));
        } catch {
          // a torn final line after a crash: ignore it, peers will resend
        }
      }
      this.replica.apply(ops);
    }
  }

  write(entity: string, field: string, value: unknown): Op {
    const op = this.replica.write(entity, field, value);
    this.persist([op]);
    return op;
  }

  apply(ops: Op[]): Op[] {
    const fresh = this.replica.apply(ops);
    this.persist(fresh);
    return fresh;
  }

  private persist(ops: Op[]): void {
    if (!ops.length) return;
    this.fd ??= openSync(this.file, 'a', 0o600);
    writeSync(this.fd, ops.map((o) => JSON.stringify(o)).join('\n') + '\n');
  }

  close(): void {
    if (this.fd === undefined) return;
    closeSync(this.fd);
    this.fd = undefined;
  }
}
