import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BLOB_RE, type BlobRef } from '@shelfsync/core';

/**
 * Content-addressed files that are too big for the op log (custom fonts, custom covers).
 * State refers to them as "sha256:<hex>"; any node that lacks one fetches it from a peer.
 */
export class BlobStore {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  private file(ref: BlobRef) {
    return join(this.dir, ref.slice('sha256:'.length));
  }

  has(ref: string): ref is BlobRef {
    return BLOB_RE.test(ref) && existsSync(this.file(ref as BlobRef));
  }

  static refOf(data: Buffer): BlobRef {
    return `sha256:${createHash('sha256').update(data).digest('hex')}` as BlobRef;
  }

  put(data: Buffer, type: string): BlobRef {
    const ref = BlobStore.refOf(data);
    if (!this.has(ref)) {
      writeFileSync(this.file(ref), data);
      writeFileSync(`${this.file(ref)}.type`, type);
    }
    return ref;
  }

  /** Store bytes fetched from a peer, but only if they really have this hash (nothing is written otherwise). */
  putVerified(ref: BlobRef, data: Buffer, type: string): boolean {
    if (BlobStore.refOf(data) !== ref) return false;
    this.put(data, type);
    return true;
  }

  get(ref: BlobRef): { path: string; type: string } | undefined {
    if (!this.has(ref)) return undefined;
    let type = 'application/octet-stream';
    try {
      type = readFileSync(`${this.file(ref)}.type`, 'utf8');
    } catch {
      /* keep default */
    }
    return { path: this.file(ref), type };
  }
}

/** Every blob reference inside a value (any depth). */
export function blobRefs(value: unknown, out = new Set<BlobRef>()): Set<BlobRef> {
  if (typeof value === 'string') {
    if (BLOB_RE.test(value)) out.add(value as BlobRef);
  } else if (Array.isArray(value)) {
    for (const v of value) blobRefs(v, out);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) blobRefs(v, out);
  }
  return out;
}
