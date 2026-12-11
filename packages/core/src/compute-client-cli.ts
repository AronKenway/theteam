import http from 'node:http';

const PORT = Number(process.env.THETEAM_COMPUTE_PORT ?? 47980);
const BASE_HOST = process.env.THETEAM_COMPUTE_HOST ?? '127.0.0.1';

function requestJson(method: 'GET' | 'POST', urlPath: string, body?: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = http.request(
      {
        hostname: BASE_HOST,
        port: PORT,
        path: urlPath,
        method,
        headers: {
          Accept: 'application/json',
          ...(payload
            ? {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': String(payload.length),
              }
            : {}),
        },
        timeout: 120_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 0;
          try {
            const parsed = JSON.parse(text || '{}') as Record<string, unknown>;
            if (status >= 200 && status < 300) {
              resolve(parsed);
            } else {
              reject(new Error(String(parsed.error || `HTTP ${status}`)));
            }
          } catch {
            reject(new Error(`HTTP ${status}: ${text.slice(0, 200)}`));
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('Request to local The Team Compute bridge timed out')));
    req.on('error', (err) =>
      reject(
        new Error(
          `Cannot reach local The Team Compute bridge at http://${BASE_HOST}:${PORT} (${err.message}). Make sure The Team Compute is running.`,
        ),
      ),
    );
    if (payload) req.write(payload);
    req.end();
  });
}

function parseFlags(argv: string[]): { positionals: string[]; flags: Record<string, string | boolean> } {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function usage(): void {
  console.log(
    [
      'The Team Compute CLI (ttcompute)',
      'Usage:',
      '  ttcompute status',
      '  ttcompute run [--node <id|auto|local>] --kind <matlab|python|shell> --cmd "<command>" [--dir "<workspaceDir>"] [--label "<label>"] [--wait 30] [--no-sync] [--pull "a.png,b.csv"]',
      '  ttcompute logs <nodeId> <jobId> [--offset 0]',
      '  ttcompute kill <nodeId> <jobId>',
      '  ttcompute pull <nodeId> --dir "<workspaceDir>" --files "a.png,b.csv" [--dest compute_outputs]',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const [sub, ...rest] = process.argv.slice(2);
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    usage();
    return;
  }
  const { positionals, flags } = parseFlags(rest);

  if (sub === 'status') {
    const out = await requestJson('GET', '/api/compute/status');
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (sub === 'run') {
    const command = String(flags.cmd ?? flags.command ?? positionals.join(' ') ?? '').trim();
    if (!command) {
      throw new Error('Missing --cmd "<command>"');
    }
    const kind = String(flags.kind ?? 'shell');
    const pullRaw = typeof flags.pull === 'string' ? flags.pull : '';
    const pullPaths = pullRaw
      ? pullRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const out = await requestJson('POST', '/api/compute/execute', {
      nodeId: typeof flags.node === 'string' ? flags.node : 'auto',
      kind: kind === 'matlab' || kind === 'python' ? kind : 'shell',
      command,
      label: typeof flags.label === 'string' ? flags.label : undefined,
      workspaceDir: typeof flags.dir === 'string' ? flags.dir : undefined,
      subdir: typeof flags.subdir === 'string' ? flags.subdir : undefined,
      syncWorkspace: flags['no-sync'] ? false : true,
      waitSeconds: flags.wait !== undefined ? Number(flags.wait) : 30,
      pullPaths,
    });
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (sub === 'logs') {
    const nodeId = positionals[0] || String(flags.node ?? 'auto');
    const jobId = positionals[1] || String(flags.job ?? '');
    if (!jobId) throw new Error('Usage: ttcompute logs <nodeId> <jobId> [--offset 0]');
    const offset = Number(flags.offset ?? 0) || 0;
    const out = await requestJson(
      'GET',
      `/api/compute/nodes/${encodeURIComponent(nodeId)}/jobs/${encodeURIComponent(jobId)}/logs?offset=${offset}`,
    );
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (sub === 'kill') {
    const nodeId = positionals[0] || String(flags.node ?? 'auto');
    const jobId = positionals[1] || String(flags.job ?? '');
    if (!jobId) throw new Error('Usage: ttcompute kill <nodeId> <jobId>');
    const out = await requestJson(
      'POST',
      `/api/compute/nodes/${encodeURIComponent(nodeId)}/jobs/${encodeURIComponent(jobId)}/kill`,
      {},
    );
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (sub === 'pull') {
    const nodeId = positionals[0] || String(flags.node ?? 'auto');
    const filesRaw = String(flags.files ?? flags.paths ?? '');
    const paths = filesRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (paths.length === 0) throw new Error('Missing --files "a.png,b.csv"');
    const out = await requestJson('POST', `/api/compute/nodes/${encodeURIComponent(nodeId)}/sync-pull`, {
      workspaceDir: typeof flags.dir === 'string' ? flags.dir : undefined,
      subdir: typeof flags.subdir === 'string' ? flags.subdir : undefined,
      paths,
      destDir: typeof flags.dest === 'string' ? flags.dest : 'compute_outputs',
    });
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  throw new Error(`Unknown subcommand: ${sub}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
