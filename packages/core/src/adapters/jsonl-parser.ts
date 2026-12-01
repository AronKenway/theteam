/**
 * Incrementally parses UTF-8 chunks into newline-delimited JSON objects,
 * passing non-JSON diagnostic lines to an optional callback.
 */
export class JsonLineParser {
  private buffer = '';

  constructor(
    private readonly onJson: (obj: Record<string, unknown>) => void,
    private readonly onRawLine?: (line: string) => void,
  ) {}

  feed(chunk: Buffer | string): void {
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      this.parseLine(line);
    }
  }

  flush(): void {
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
