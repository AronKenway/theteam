import type { ConnectorId } from '@theteam/shared';

export interface ParsedConnectorCard {
  id: ConnectorId;
  reason?: string;
}

const VALID_CONNECTOR_IDS = new Set<ConnectorId>(['github', 'cloudflare']);

/**
 * Resilient parser for ```connector-card fenced JSON blocks emitted by models.
 * Returns null while JSON is incomplete (e.g. mid-stream) or when `id` is unknown.
 */
export function parseConnectorCardJson(raw: string): ParsedConnectorCard | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  if (!candidate.startsWith('{')) {
    const startIdx = candidate.indexOf('{');
    if (startIdx === -1) return null;
    candidate = candidate.slice(startIdx);
  }
  if (!candidate.endsWith('}')) {
    const endIdx = candidate.lastIndexOf('}');
    if (endIdx === -1) return null;
    candidate = candidate.slice(0, endIdx + 1);
  }

  try {
    const parsed = JSON.parse(candidate) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rawId = typeof parsed.id === 'string' ? parsed.id.trim().toLowerCase() : '';
    if (!VALID_CONNECTOR_IDS.has(rawId as ConnectorId)) return null;
    const reason =
      typeof parsed.reason === 'string' && parsed.reason.trim()
        ? parsed.reason.trim().slice(0, 260)
        : undefined;
    return { id: rawId as ConnectorId, reason };
  } catch {
    return null;
  }
}
