import { describe, expect, it } from 'vitest';
import {
  buildInteractiveWidgetSrcDoc,
  detectWidgetSurfaceTheme,
  isInteractiveHtmlBlock,
  normalizeMathDelimiters,
  resolveMarkdownImageSrc,
} from '../src/lib/markdownHelpers';

describe('markdownHelpers', () => {
  it('normalizes \\(...\\) and \\[...\\] math delimiters without touching fenced or inline code', () => {
    const input = [
      '拟合形式为 \\(a + b\\rho + c\\rho^2 / (1 - F\\rho)\\)，矩阵公式：',
      '\\[',
      'I(\\lambda) = \\int_0^L \\kappa_e I_b(T)\\,ds',
      '\\]',
      '行内代码 `\\(not_math\\)` 应保持原样：',
      '```python',
      'x = r"\\(also_not_math\\)"',
      '```',
    ].join('\n');

    const out = normalizeMathDelimiters(input);
    expect(out).toContain('$a + b\\rho + c\\rho^2 / (1 - F\\rho)$');
    expect(out).toContain('$$\nI(\\lambda) = \\int_0^L \\kappa_e I_b(T)\\,ds\n$$');
    expect(out).toContain('`\\(not_math\\)`');
    expect(out).toContain('x = r"\\(also_not_math\\)"');
  });

  it('detects interactive html-widget, svg, and runnable html blocks without hijacking short snippets', () => {
    expect(isInteractiveHtmlBlock('html-widget', '<div><input type="range" /></div>')).toBe(true);
    expect(isInteractiveHtmlBlock('svg', '<svg width="100" height="100"><circle cx="50" cy="50" r="40"/></svg>')).toBe(
      true,
    );
    expect(
      isInteractiveHtmlBlock(
        'html',
        '<div id="app"><canvas id="c" width="300" height="200"></canvas><script>console.log(1)</script></div>',
      ),
    ).toBe(true);
    expect(isInteractiveHtmlBlock('html', '<div class="tag">hello</div>')).toBe(false);
    expect(isInteractiveHtmlBlock('python', '<script>alert(1)</script>')).toBe(false);
  });

  it('resolves workspace-relative and /workspace image paths to daemon file-raw URLs', () => {
    const base = 'http://127.0.0.1:47821';
    expect(resolveMarkdownImageSrc('/workspace/output/sigshare.png', 'ws-1', base)).toEqual({
      url: 'http://127.0.0.1:47821/api/workspaces/ws-1/file-raw?path=%2Fworkspace%2Foutput%2Fsigshare.png',
      isWorkspaceFile: true,
    });
    expect(resolveMarkdownImageSrc('output/sigshare.png', 'ws-1', base)).toEqual({
      url: 'http://127.0.0.1:47821/api/workspaces/ws-1/file-raw?path=output%2Fsigshare.png',
      isWorkspaceFile: true,
    });
    expect(resolveMarkdownImageSrc('https://example.com/a.png', 'ws-1', base)).toEqual({
      url: 'https://example.com/a.png',
      isWorkspaceFile: false,
    });
  });

  it('wraps interactive widgets with auto-height postMessage script and offline CSP', () => {
    const frag = buildInteractiveWidgetSrcDoc('html-widget', '<button>Click</button>', 'w-1', true);
    expect(frag).toContain('<!DOCTYPE html>');
    expect(frag).toContain('theteam-widget-height');
    expect(frag).toContain("connect-src 'none'");
    expect(frag).toContain('<button>Click</button>');

    const fullDoc = buildInteractiveWidgetSrcDoc(
      'html',
      '<!DOCTYPE html><html><body><canvas></canvas></body></html>',
      'w-2',
      false,
    );
    expect(fullDoc).toContain('theteam-widget-height');
    expect(fullDoc).toContain("connect-src 'none'");
    expect(fullDoc).toContain('id="theteam-widget-theme"');
    expect(fullDoc).toContain('background-color: #ffffff');
    expect(fullDoc).toContain('<canvas></canvas>');
  });

  it('auto-selects legible light canvas for dark-ink widgets even in dark mode, while keeping adaptive & dark widgets dark', () => {
    // 1. Dark-ink Canvas/HTML chart without explicit body background (exact customer screenshot bug!)
    const darkInkChart = `<!DOCTYPE html><html><head><style>body { font-family: sans-serif; color: #222; }</style></head><body><canvas id="c"></canvas><script>ctx.fillStyle = '#333';</script></body></html>`;
    expect(detectWidgetSurfaceTheme('html-widget', darkInkChart, true)).toBe('light');
    const rendered = buildInteractiveWidgetSrcDoc('html-widget', darkInkChart, 'w-chart', true);
    expect(rendered).toContain('data-theme="light"');
    expect(rendered).toContain('background-color: #ffffff');

    // 2. Fragment with hardcoded dark ink in dark mode -> auto switches to light paper
    const darkInkFrag = `<div style="color:#1e293b"><canvas id="c"></canvas><script>ctx.strokeStyle='#111';</script></div>`;
    expect(detectWidgetSurfaceTheme('html-widget', darkInkFrag, true)).toBe('light');

    // 3. Explicit dark dashboard stays dark even in light app mode
    const darkDash = `<!DOCTYPE html><html><head><style>body { background: #0f172a; color: #e2e8f0; }</style></head><body>Hi</body></html>`;
    expect(detectWidgetSurfaceTheme('html-widget', darkDash, false)).toBe('dark');

    // 4. Theme-adaptive widget using var(--tt-*) follows host theme (dark or light)
    const adaptive = `<div style="background:var(--tt-surface);color:var(--tt-text)"><button>Go</button></div>`;
    expect(detectWidgetSurfaceTheme('html-widget', adaptive, true)).toBe('dark');
    expect(detectWidgetSurfaceTheme('html-widget', adaptive, false)).toBe('light');

    // 5. Standalone SVG defaults to light (SVG black ink) unless using currentColor
    expect(detectWidgetSurfaceTheme('svg', '<svg><text x="10" y="20">Hi</text></svg>', true)).toBe('light');
    expect(detectWidgetSurfaceTheme('svg', '<svg><path stroke="currentColor" d="M0 0L10 10"/></svg>', true)).toBe('dark');

    // 6. Manual user override always wins
    const forcedDark = buildInteractiveWidgetSrcDoc('html-widget', darkInkChart, 'w-ov', true, {
      prismTheme: 'warm-dark',
      surfaceOverride: 'dark',
    });
    expect(forcedDark).toContain('data-theme="dark"');
    expect(forcedDark).toContain('background-color: #171614');
  });
});
