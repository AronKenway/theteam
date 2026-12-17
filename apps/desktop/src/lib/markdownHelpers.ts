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

export type WidgetSurfaceTheme = 'light' | 'dark';

export type PrismThemeKey = 'obsidian' | 'warm-dark' | 'daylight' | 'alabaster';

export interface WidgetPalette {
  surface: WidgetSurfaceTheme;
  bg: string;
  surfaceBg: string;
  text: string;
  muted: string;
  border: string;
  accent: string;
}

const PALETTE_BY_PRISM_THEME: Record<PrismThemeKey, WidgetPalette> = {
  obsidian: {
    surface: 'dark',
    bg: '#11131a',
    surfaceBg: '#181b25',
    text: '#e6eaf2',
    muted: '#94a3b8',
    border: 'rgba(218, 228, 255, 0.14)',
    accent: '#5cc6fc',
  },
  'warm-dark': {
    surface: 'dark',
    bg: '#171614',
    surfaceBg: '#21201d',
    text: '#f0ece4',
    muted: '#a39c90',
    border: 'rgba(245, 240, 230, 0.15)',
    accent: '#e08d68',
  },
  daylight: {
    surface: 'light',
    bg: '#ffffff',
    surfaceBg: '#f4f7fb',
    text: '#0f172a',
    muted: '#64748b',
    border: 'rgba(15, 23, 42, 0.14)',
    accent: '#2563eb',
  },
  alabaster: {
    surface: 'light',
    bg: '#fdfcf8',
    surfaceBg: '#f5f2eb',
    text: '#1d1b18',
    muted: '#766f63',
    border: 'rgba(42, 32, 20, 0.15)',
    accent: '#c96442',
  },
};

function parseCssColorLuminance(raw: string): number | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (s === 'black') return 0;
  if (s === 'white') return 1;
  if (s === 'transparent' || s === 'inherit' || s === 'currentcolor' || s === 'none') return null;

  const hexMatch = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hexMatch) {
    const h = hexMatch[1];
    const r = h.length === 3 ? parseInt(h[0] + h[0], 16) : parseInt(h.slice(0, 2), 16);
    const g = h.length === 3 ? parseInt(h[1] + h[1], 16) : parseInt(h.slice(2, 4), 16);
    const b = h.length === 3 ? parseInt(h[2] + h[2], 16) : parseInt(h.slice(4, 6), 16);
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }

  const rgbMatch = s.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([0-9.]+))?\s*\)$/);
  if (rgbMatch) {
    if (rgbMatch[4] !== undefined && Number(rgbMatch[4]) < 0.25) return null;
    const r = Math.min(255, Number(rgbMatch[1]));
    const g = Math.min(255, Number(rgbMatch[2]));
    const b = Math.min(255, Number(rgbMatch[3]));
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }
  return null;
}

/**
 * Inspects an HTML / Canvas / SVG interactive widget to choose the most legible canvas backdrop
 * so dark-ink charts/demos authored for standard light browsers never become unreadable on dark mode
 * (and dark dashboards never wash out on light mode).
 */
export function detectWidgetSurfaceTheme(
  language: string,
  code: string,
  appIsDark: boolean,
): WidgetSurfaceTheme {
  const trimmed = code.trim();
  const lang = language.trim().toLowerCase();

  // 1. Widgets that explicitly read The Team's theme CSS vars or prefers-color-scheme follow the app theme directly.
  if (/var\(--tt-(?:bg|surface|text|card)\b|prefers-color-scheme\s*:/i.test(trimmed)) {
    return appIsDark ? 'dark' : 'light';
  }

  // 2. Check explicit html/body background declarations first.
  const bodyBgRe =
    /(?:html|body|:root)\s*[^{}]*\{[^}]*background(?:-color)?\s*:\s*([^;}\n]+)/gi;
  let explicitBodySurface: WidgetSurfaceTheme | null = null;
  let m: RegExpExecArray | null;
  while ((m = bodyBgRe.exec(trimmed)) !== null) {
    const val = (m[1] ?? '').trim();
    const colorToken = val.match(/#[0-9a-f]{3,6}\b|rgba?\([^)]+\)|\b(?:white|black)\b/i)?.[0];
    if (!colorToken) continue;
    const lum = parseCssColorLuminance(colorToken);
    if (lum !== null) {
      explicitBodySurface = lum < 0.45 ? 'dark' : 'light';
    }
  }
  // Also check inline <body style="...background:...">
  const inlineBodyBg = trimmed.match(/<body\b[^>]*style\s*=\s*["'][^"']*background(?:-color)?\s*:\s*([^;"']+)/i);
  if (inlineBodyBg) {
    const colorToken = inlineBodyBg[1].match(/#[0-9a-f]{3,6}\b|rgba?\([^)]+\)|\b(?:white|black)\b/i)?.[0];
    if (colorToken) {
      const lum = parseCssColorLuminance(colorToken);
      if (lum !== null) explicitBodySurface = lum < 0.45 ? 'dark' : 'light';
    }
  }
  if (explicitBodySurface) return explicitBodySurface;

  // 3. No explicit page background: inspect text / Canvas / SVG ink colors to avoid dark-on-dark or white-on-white.
  let darkInk = 0;
  let lightInk = 0;
  const inkRe =
    /(?:(?:^|[;{\s])color\s*:\s*|(?:fillStyle|strokeStyle)\s*=\s*['"]|(?:\bfill|\bstroke)\s*=\s*['"])(#[0-9a-f]{3,6}|rgba?\([^)]+\)|black|white)\b/gi;
  while ((m = inkRe.exec(trimmed)) !== null) {
    const lum = parseCssColorLuminance(m[1] ?? '');
    if (lum === null) continue;
    if (lum <= 0.35) darkInk += 1;
    else if (lum >= 0.72) lightInk += 1;
  }

  if (darkInk > 0 && darkInk >= lightInk) return 'light';
  if (lightInk > 0 && lightInk > darkInk) return 'dark';

  // 4. Full HTML documents or standalone SVGs without explicit theme colors assume standard white browser paper
  //    (default HTML/SVG text & stroke color is black).
  const isFullHtml = /<!doctype\s+html|<html\b/i.test(trimmed);
  const isStandaloneSvg = lang === 'svg' || /^<svg\b/i.test(trimmed);
  if (isFullHtml || isStandaloneSvg) {
    // Unless SVG uses currentColor (designed to adapt to host foreground)
    if (isStandaloneSvg && /currentColor/i.test(trimmed)) {
      return appIsDark ? 'dark' : 'light';
    }
    return 'light';
  }

  return appIsDark ? 'dark' : 'light';
}

export function clampCanvasZoom(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.max(0.25, Math.min(4, Math.round(scale * 100) / 100));
}

export function resolveWidgetPalette(
  prismTheme: PrismThemeKey,
  effectiveSurface: WidgetSurfaceTheme,
): WidgetPalette {
  const host = PALETTE_BY_PRISM_THEME[prismTheme] ?? PALETTE_BY_PRISM_THEME.obsidian;
  if (host.surface === effectiveSurface) return host;
  return effectiveSurface === 'light'
    ? PALETTE_BY_PRISM_THEME.daylight
    : PALETTE_BY_PRISM_THEME.obsidian;
}

/**
 * Wraps an interactive HTML or SVG widget snippet into a self-contained `srcDoc`
 * with standardized theme variables, smart contrast-safe canvas fallback, offline CSP,
 * and a lightweight postMessage auto-resize script.
 */
export function buildInteractiveWidgetSrcDoc(
  language: string,
  code: string,
  widgetId: string,
  isDark: boolean,
  options?: {
    prismTheme?: PrismThemeKey;
    surfaceOverride?: WidgetSurfaceTheme | null;
  },
): string {
  const trimmed = code.trim();
  const lang = language.trim().toLowerCase();
  const prismTheme: PrismThemeKey = options?.prismTheme ?? (isDark ? 'obsidian' : 'daylight');
  const effectiveSurface: WidgetSurfaceTheme =
    options?.surfaceOverride ?? detectWidgetSurfaceTheme(language, trimmed, isDark);
  const palette = resolveWidgetPalette(prismTheme, effectiveSurface);

  const resizeScript = `<script>
(function(){
  var id=${JSON.stringify(widgetId)};
  var scale=1;
  function clamp(v){return Math.max(0.25,Math.min(4,Math.round(v*100)/100));}
  function report(){
    try{
      var h=Math.max(document.documentElement?document.documentElement.scrollHeight:0, document.body?document.body.scrollHeight:0);
      if(h>0){parent.postMessage({type:'theteam-widget-height',widgetId:id,height:Math.ceil(h*scale)},'*');}
    }catch(e){}
  }
  function applyZoom(next){
    scale=clamp(next);
    try{document.documentElement.style.zoom=String(scale);}catch(e){}
    try{parent.postMessage({type:'theteam-widget-zoom',widgetId:id,scale:scale},'*');}catch(e){}
    setTimeout(report,40);
  }
  window.addEventListener('wheel',function(e){
    if(!e.ctrlKey&&!e.metaKey)return;
    e.preventDefault();
    var factor=e.deltaY<0?1.12:1/1.12;
    applyZoom(scale*factor);
  },{passive:false,capture:true});
  window.addEventListener('keydown',function(e){
    if(!e.ctrlKey&&!e.metaKey)return;
    if(e.key==='0'){e.preventDefault();applyZoom(1);}
    else if(e.key==='='||e.key==='+'){e.preventDefault();applyZoom(scale*1.15);}
    else if(e.key==='-'){e.preventDefault();applyZoom(scale/1.15);}
  });
  window.addEventListener('message',function(e){
    var d=e.data;
    if(!d||d.type!=='theteam-widget-set-zoom'||d.widgetId!==id)return;
    if(typeof d.scale==='number'&&isFinite(d.scale))applyZoom(d.scale);
  });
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

  // Injected BEFORE author styles so widgets that specify their own background/colors keep full control,
  // while unstyled / transparent full HTML documents get a contrast-safe canvas + standardized CSS variables.
  const themeStyle = `<style id="theteam-widget-theme">
  :root {
    color-scheme: ${palette.surface};
    --tt-bg: ${palette.bg};
    --tt-surface: ${palette.surfaceBg};
    --tt-card: ${palette.surfaceBg};
    --tt-text: ${palette.text};
    --tt-muted: ${palette.muted};
    --tt-border: ${palette.border};
    --tt-accent: ${palette.accent};
  }
  html, body {
    background-color: ${palette.bg};
    color: ${palette.text};
  }
</style>`;

  const isFullHtml = /<!doctype\s+html|<html\b/i.test(trimmed);
  if (isFullHtml) {
    let html = trimmed;
    if (/<html\b(?![^>]*\bdata-theme=)[^>]*>/i.test(html)) {
      html = html.replace(/<html\b([^>]*)>/i, `<html$1 data-theme="${palette.surface}">`);
    }
    const headInjection = `${offlineCspMeta}\n${themeStyle}`;
    if (/<head\b[^>]*>/i.test(html)) {
      html = html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${headInjection}`);
    } else if (/<html\b[^>]*>/i.test(html)) {
      html = html.replace(/<html\b[^>]*>/i, (m) => `${m}\n<head>${headInjection}</head>`);
    } else {
      html = `${headInjection}\n${html}`;
    }
    if (/<\/body>/i.test(html)) {
      return html.replace(/<\/body>/i, `${resizeScript}\n</body>`);
    }
    return `${html}\n${resizeScript}`;
  }

  const bodyContent =
    lang === 'svg' || /^<svg\b/i.test(trimmed)
      ? `<div style="display:flex;justify-content:center;align-items:center;padding:12px;">${trimmed}</div>`
      : trimmed;

  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="${palette.surface}">
<head>
<meta charset="utf-8" />
${offlineCspMeta}
<meta name="viewport" content="width=device-width,initial-scale=1" />
${themeStyle}
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 12px;
    background: var(--tt-bg);
    color: var(--tt-text);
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
