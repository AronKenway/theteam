import { StringDecoder } from 'node:string_decoder';

/**
 * Incrementally parses UTF-8 chunks into newline-delimited JSON objects,
 * passing non-JSON diagnostic lines to an optional callback.
 * Uses StringDecoder so multi-byte UTF-8 characters (e.g. Chinese) split across chunks never corrupt into U+FFFD.
 */
export class JsonLineParser {
  private buffer = '';
  private readonly decoder = new StringDecoder('utf8');

  constructor(
    private readonly onJson: (obj: Record<string, unknown>) => void,
    private readonly onRawLine?: (line: string) => void,
  ) {}

  feed(chunk: Buffer | string): void {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      this.parseLine(line);
    }
  }

  flush(): void {
    const tail = this.decoder.end();
    if (tail) this.buffer += tail;
    const line = this.buffer.trim();
    this.buffer = '';
    if (line) {
      this.parseLine(line);
    }
  }

  private parseLine(line: string): void {
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          this.onJson(parsed as Record<string, unknown>);
          return;
        }
      } catch {
        // fall through to raw line handler
      }
    }
    this.onRawLine?.(line);
  }
}
