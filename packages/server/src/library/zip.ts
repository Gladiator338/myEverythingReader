import yauzl from 'yauzl';

/** Limits against zip bombs: no book needs more, and reading stops at the limit. */
export const MAX_ENTRIES = 20_000;
export const MAX_ENTRY_BYTES = 100 * 1024 * 1024;

/** Random-access zip reading: only the central directory and requested entries are read. */
export async function withZip<T>(path: string, fn: (zip: ZipReader) => Promise<T>): Promise<T> {
  const zip = await new Promise<yauzl.ZipFile>((res, rej) =>
    yauzl.open(path, { lazyEntries: true, autoClose: false }, (err, z) => (err ? rej(err) : res(z!))),
  );
  try {
    const entries = await new Promise<yauzl.Entry[]>((res, rej) => {
      const list: yauzl.Entry[] = [];
      zip.on('entry', (e: yauzl.Entry) => {
        list.push(e);
        if (list.length > MAX_ENTRIES) return rej(new Error('archive has too many entries'));
        zip.readEntry();
      });
      zip.on('end', () => res(list));
      zip.on('error', rej);
      zip.readEntry();
    });
    return await fn(new ZipReader(zip, entries));
  } finally {
    zip.close();
  }
}

export class ZipReader {
  constructor(
    private readonly zip: yauzl.ZipFile,
    readonly entries: yauzl.Entry[],
  ) {}

  names(): string[] {
    return this.entries.filter((e) => !e.fileName.endsWith('/')).map((e) => e.fileName);
  }

  async read(name: string, limit = MAX_ENTRY_BYTES): Promise<Buffer | undefined> {
    const entry = this.entries.find((e) => e.fileName === name);
    if (!entry) return undefined;
    if (entry.uncompressedSize > limit) throw new Error(`${name} is too large`);
    const stream = await new Promise<NodeJS.ReadableStream>((res, rej) =>
      this.zip.openReadStream(entry, (err, s) => (err ? rej(err) : res(s!))),
    );
    // yauzl also checks the declared size, but count anyway: the header can lie
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const c of stream) {
      total += (c as Buffer).length;
      if (total > limit) {
        (stream as NodeJS.ReadableStream & { destroy?(): void }).destroy?.();
        throw new Error(`${name} is too large`);
      }
      chunks.push(c as Buffer);
    }
    return Buffer.concat(chunks);
  }
}
