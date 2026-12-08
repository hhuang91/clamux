import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';

export function readJson<T>(file: string, fallback: T): T {
  try {
    if (!existsSync(file)) return fallback;
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

/** Write JSON atomically (temp file + rename). */
export function writeJson(file: string, data: unknown, pretty = true, mode?: number): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data), mode === undefined ? undefined : { mode });
  renameSync(tmp, file);
}

/** A JSON-backed value that saves itself (debounced) when marked dirty. */
export class JsonStore<T> {
  data: T;
  private timer: NodeJS.Timeout | undefined;
  constructor(
    readonly file: string,
    fallback: T,
    private readonly delayMs = 400,
  ) {
    this.data = readJson(file, fallback);
  }
  save(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, this.delayMs);
  }
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    try {
      writeJson(this.file, this.data);
    } catch {
      /* best effort */
    }
  }
}
