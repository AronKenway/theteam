import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ArtifactItem, ArtifactKind } from '@theteam/shared';
import { VirtualPathMapper } from '../bridge/virtual-fs.js';

const EXT_MAP: Record<string, { kind: ArtifactKind; mimeType: string }> = {
  '.html': { kind: 'html', mimeType: 'text/html' },
  '.htm': { kind: 'html', mimeType: 'text/html' },
  '.pdf': { kind: 'pdf', mimeType: 'application/pdf' },
  '.pptx': {
    kind: 'pptx',
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  },
  '.mp4': { kind: 'video', mimeType: 'video/mp4' },
  '.webm': { kind: 'video', mimeType: 'video/webm' },
  '.mov': { kind: 'video', mimeType: 'video/quicktime' },
  '.png': { kind: 'image', mimeType: 'image/png' },
  '.jpg': { kind: 'image', mimeType: 'image/jpeg' },
  '.jpeg': { kind: 'image', mimeType: 'image/jpeg' },
  '.webp': { kind: 'image', mimeType: 'image/webp' },
  '.gif': { kind: 'image', mimeType: 'image/gif' },
  '.svg': { kind: 'image', mimeType: 'image/svg+xml' },
  '.md': { kind: 'markdown', mimeType: 'text/markdown' },
};

const FILE_REF_RE = /(?:\/workspace\/|[A-Za-z]:[\\/])?[\w\-./\\]+\.(?:html|htm|pdf|pptx|mp4|webm|mov|png|jpg|jpeg|webp|gif|svg|md)\b/gi;

export function detectArtifactFromPath(
  hostPath: string,
  runId: string,
  workspaceId: string,
): ArtifactItem | null {
  const ext = path.extname(hostPath).toLowerCase();
  const info = EXT_MAP[ext];
  if (!info || !fs.existsSync(hostPath)) return null;
  return {
    id: randomUUID(),
    runId,
    workspaceId,
    kind: info.kind,
    title: path.basename(hostPath),
    localPath: path.resolve(hostPath),
    mimeType: info.mimeType,
    createdAt: new Date().toISOString(),
  };
}

export function scanTextForArtifacts(
  text: string,
  workspaceRoot: string,
  runId: string,
  workspaceId: string,
): ArtifactItem[] {
  const mapper = new VirtualPathMapper(workspaceRoot);
  const seen = new Set<string>();
  const artifacts: ArtifactItem[] = [];

  const matches = text.match(FILE_REF_RE) ?? [];
  for (const raw of matches) {
    const trimmed = raw.trim();
    try {
      let hostPath: string;
      if (path.isAbsolute(trimmed) && !trimmed.startsWith('/workspace')) {
        hostPath = path.resolve(trimmed);
      } else {
        hostPath = mapper.toHostPath(trimmed);
      }
      if (seen.has(hostPath)) continue;
      const item = detectArtifactFromPath(hostPath, runId, workspaceId);
      if (item) {
        seen.add(hostPath);
        artifacts.push(item);
      }
    } catch {
      // ignore out-of-sandbox or invalid refs
    }
  }

  return artifacts;
}
