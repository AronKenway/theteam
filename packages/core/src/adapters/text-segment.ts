/**
 * Computes the minimal Markdown paragraph separator (`""`, `"\n"`, or `"\n\n"`)
 * to prepend when a model starts a new assistant text segment (for example a new
 * `step_index`, `itemId`, `content_block`, or commentary after a tool call), so
 * progressive updates render as distinct paragraphs instead of one solid wall of text.
 */
export function separatorBeforeNewTextSegment(existing: string, incoming: string): string {
  if (!existing || !existing.trim() || !incoming) return '';
  if (existing.endsWith('\n\n') || incoming.startsWith('\n\n')) return '';
  if (existing.endsWith('\n') || incoming.startsWith('\n')) return '\n';
  return '\n\n';
}
