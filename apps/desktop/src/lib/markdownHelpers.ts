const INTERACTIVE_EXPLICIT_LANGS = new Set([
  'html-widget',
  'widget',
  'interactive',
  'html-preview',
  'svg',
]);

const INTERACTIVE_HTML_SIGNAL_RE =
  /<!doctype\s+html|<html\b|<script\b|<canvas\b|<svg\b|<style\b|<input\b|<button\b|<select\b|<form\b/i;

/**
 * Normalizes LaTeX math delimiters `\[...\]` -> `$$...$$` and `\(...\)` -> `$...$`
 * while strictly ignoring fenced code blocks and inline code spans so code snippets
 * and Windows paths are never altered.
 */
export function normalizeMathDelimiters(markdown: string): string {
  if (!markdown || (!markdown.includes('\\(') && !markdown.includes('\\['))) {
    return markdown;
  }

  // Split by fenced code blocks (``` or ~~~) so code blocks remain untouched.
  const segments = markdown.split(/(^|\r?\n)(```[\s\S]*?```|~~~[\s\S]*?~~~)/g);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || seg.startsWith('```') || seg.startsWith('~~~')) continue;

    // Split non-fenced text by inline code spans (`...`) so inline code stays untouched.
    const inlineParts = seg.split(/(`[^`\r\n]+`)/g);
    for (let j = 0; j < inlineParts.length; j++) {
      const part = inlineParts[j];
      if (!part || (part.startsWith('`') && part.endsWith('`'))) continue;

      let next = part.replace(/\\\[([\s\S]+?)\\\]/g, (_m, inner: string) => {
        const trimmed = inner.trim();
        return trimmed ? `\n$$\n${trimmed}\n$$\n` : _m;
      });
      next = next.replace(/\\\(([^\r\n]+?)\\\)/g, (_m, inner: string) => {
        const trimmed = inner.trim();
        return trimmed ? `$${trimmed}$` : _m;
      });
      inlineParts[j] = next;
    }
    segments[i] = inlineParts.join('');
  }
  return segments.join('');
}

/**
 * Detects whether a fenced code block should render as an interactive live preview widget
 * directly inside the chat bubble.
 */
export function isInteractiveHtmlBlock(language: string, code: string): boolean {
  const lang = language.trim().toLowerCase();
  const trimmed = code.trim();
  if (!trimmed) return false;
  if (INTERACTIVE_EXPLICIT_LANGS.has(lang)) {
    return trimmed.includes('<');
  }
  if (lang === 'html' || lang === 'htm') {
    return trimmed.length >= 40 && INTERACTIVE_HTML_SIGNAL_RE.test(trimmed);
  }
  return false;
}

/**
 * Resolves a Markdown image `src` to a fetchable URL.
 * Supports external URLs, data/blob URIs, daemon `/api/...` paths, and workspace paths
 * like `/workspace/output/sigshare.png` or `output/sigshare.png`.
 */
export function resolveMarkdownImageSrc(
  src: string | undefined,
  workspaceId: string | undefined,
  daemonBaseUrl: string,
): { url: string; isWorkspaceFile: boolean } {
  const raw = (src ?? '').trim();
  if (!raw) return { url: '', isWorkspaceFile: false };
  if (/^(?:https?:|data:|blob:)/i.test(raw)) {
    return { url: raw, isWorkspaceFile: false };
  }
  if (raw.startsWith('/api/')) {
    return { url: `${daemonBaseUrl}${raw}`, isWorkspaceFile: false };
  }
  if (workspaceId) {
    const cleanPath = raw.replace(/^<\s*|\s*>$/g, '');
    return {
      url: `${daemonBaseUrl}/api/workspaces/${encodeURIComponent(workspaceId)}/file-raw?path=${encodeURIComponent(cleanPath)}`,
      isWorkspaceFile: true,
    };
  }
  return { url: raw, isWorkspaceFile: false };
}

/**
 * Wraps an interactive HTML or SVG widget snippet into a self-contained `srcDoc`
 * with a lightweight postMessage auto-resize script.
 */
export function buildInteractiveWidgetSrcDoc(
  language: string,
  code: string,
  widgetId: string,
  isDark: boolean,
): string {
  const trimmed = code.trim();
  const lang = language.trim().toLowerCase();
  const resizeScript = `<script>
(function(){
  var id=${JSON.stringify(widgetId)};
  function report(){
    try{
      var h=Math.max(document.documentElement?document.documentElement.scrollHeight:0, document.body?document.body.scrollHeight:0);
      if(h>0){parent.postMessage({type:'theteam-widget-height',widgetId:id,height:h},'*');}
    }catch(e){}
  }
  window.addEventListener('load',report);
  window.addEventListener('resize',report);
  if(typeof ResizeObserver!=='undefined'){
    var ro=new ResizeObserver(report);
    if(document.documentElement)ro.observe(document.documentElement);
    if(document.body)ro.observe(document.body);
  }
  setTimeout(report,80);
  setTimeout(report,320);
})();
</script>`;

  // Offline-only CSP: preserves smooth instant Canvas/SVG/JS interactivity while blocking ALL network/127.0.0.1 access.
  const offlineCspMeta =
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none';" />`;

  const isFullHtml = /<!doctype\s+html|<html\b/i.test(trimmed);
  if (isFullHtml) {
    let html = trimmed;
    if (/<head\b[^>]*>/i.test(html)) {
      html = html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${offlineCspMeta}`);
    } else if (/<html\b[^>]*>/i.test(html)) {
      html = html.replace(/<html\b[^>]*>/i, (m) => `${m}\n<head>${offlineCspMeta}</head>`);
    } else {
      html = `${offlineCspMeta}\n${html}`;
    }
    if (/<\/body>/i.test(html)) {
      return html.replace(/<\/body>/i, `${resizeScript}\n</body>`);
    }
    return `${html}\n${resizeScript}`;
  }

  const baseBg = isDark ? '#11131a' : '#ffffff';
  const baseFg = isDark ? '#e6eaf2' : '#18181b';
  const bodyContent =
    lang === 'svg' || /^<svg\b/i.test(trimmed)
      ? `<div style="display:flex;justify-content:center;align-items:center;padding:12px;">${trimmed}</div>`
      : trimmed;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
${offlineCspMeta}
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>
  :root { color-scheme: ${isDark ? 'dark' : 'light'}; }
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 12px;
    background: ${baseBg};
    color: ${baseFg};
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    font-size: 13px;
    line-height: 1.5;
  }
  svg, canvas, img { max-width: 100%; height: auto; }
</style>
</head>
<body>
${bodyContent}
${resizeScript}
</body>
</html>`;
}
