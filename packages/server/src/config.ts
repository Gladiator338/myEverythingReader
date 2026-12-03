import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

export interface NodeConfig {
  nodeId: string;
  name: string;
  folders: string[];
  /** Shared by every device in one library; proves a request comes from a paired device. */
  librarySecret: string;
  libraryId: string;
}

/** mode 0o600 for files holding secrets: readable by this user only. */
export function writeJsonAtomic(file: string, data: unknown, mode = 0o644): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode });
  chmodSync(tmp, mode); // the mode option is ignored when the file already exists
  renameSync(tmp, file);
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

export class ConfigStore {
  private readonly file: string;
  config: NodeConfig;

  constructor(readonly dataDir: string, defaults: Partial<NodeConfig> = {}) {
    // the library secret, client list and reading data live here: this user only
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dataDir, 0o700);
    } catch {
      /* not ours to change (e.g. a mounted volume) */
    }
    this.file = join(dataDir, 'config.json');
    const existing = existsSync(this.file) ? readJson<Partial<NodeConfig>>(this.file, {}) : {};
    this.config = {
      nodeId: existing.nodeId ?? randomUUID(),
      name: existing.name ?? defaults.name ?? hostname().replace(/\.local$/, ''),
      folders: existing.folders ?? defaults.folders ?? [],
      librarySecret: existing.librarySecret ?? randomBytes(32).toString('hex'),
      libraryId: existing.libraryId ?? randomUUID(),
    };
    this.save();
  }

  update(patch: Partial<NodeConfig>): NodeConfig {
    this.config = { ...this.config, ...patch };
    this.save();
    return this.config;
  }

  private save(): void {
    writeJsonAtomic(this.file, this.config, 0o600);
  }
}
