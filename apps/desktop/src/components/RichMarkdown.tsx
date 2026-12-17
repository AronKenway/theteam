import React, { createContext, memo, useContext, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import {
  Check,
  Code2,
  Copy,
  Eye,
  ImageOff,
  Maximize2,
  Minus,
  Moon,
  Plus,
  RotateCw,
  Sparkles,
  Sun,
  X,
  ZoomIn,
} from 'lucide-react';
import type { ConnectorId, InteractiveQuestionResolution } from '@theteam/shared';
import { getCachedDaemonUrl, getDaemonUrl, openExternalPath } from '../lib/api';
import {
  buildInteractiveWidgetSrcDoc,
  clampCanvasZoom,
  detectWidgetSurfaceTheme,
  isInteractiveHtmlBlock,
  normalizeMathDelimiters,
  resolveMarkdownImageSrc,
  resolveWidgetPalette,
  type PrismThemeKey,
  type WidgetSurfaceTheme,
} from '../lib/markdownHelpers';
import { stripHandoffForDisplay } from '../lib/timelineMessage';
import { AskUserCard, parseAskUserJson, stripAskUserBlocks } from './AskUserCard';
import { ConnectorCard, parseConnectorCardJson } from './ConnectorCard';
import { ImageLightbox } from './ImageLightbox';

const WorkspaceMarkdownContext = createContext<string | undefined>(undefined);
const AskUserSubmitContext = createContext<
  ((resolution: InteractiveQuestionResolution) => Promise<void> | void) | undefined
>(undefined);
const ConnectorContinueContext = createContext<
  ((connectorId: ConnectorId, connectorName: string) => Promise<void> | void) | undefined
>(undefined);

function readPrismThemeKey(): PrismThemeKey {
  if (typeof document === 'undefined') return 'obsidian';
  const t = document.documentElement.getAttribute('data-prism-theme');
  if (t === 'warm-dark' || t === 'daylight' || t === 'alabaster' || t === 'obsidian') return t;
  return 'obsidian';
}

function isPrismDarkTheme(): boolean {
  const t = readPrismThemeKey();
  return t === 'obsidian' || t === 'warm-dark';
}

function MermaidBlock({ chart }: { chart: string }) {
  const id = useId().replace(/:/g, '');
  const [svg, setSvg] = useState<string>('');
  const [err, setErr] = useState<string | null>(null);
  const [scale, setScale] = useState<number>(1);
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [fsScale, setFsScale] = useState<number>(1);
  const [fsOffset, setFsOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [fsDragging, setFsDragging] = useState(false);

  const inlineStageRef = useRef<HTMLDivElement>(null);
  const fsStageRef = useRef<HTMLDivElement>(null);
  const dragStartRef = useRef<{ x: number; y: number; origX: number; origY: number } | null>(null);
  const fsDragStartRef = useRef<{ x: number; y: number; origX: number; origY: number } | null>(null);

  useEffect(() => {
    let active = true;
    const isDark = isPrismDarkTheme();
    import('mermaid')
      .then((mod) => {
        if (!active) return;
        const mermaid = mod.default;
        mermaid.initialize({
          startOnLoad: false,
          theme: isDark ? 'dark' : 'neutral',
          securityLevel: 'strict',
        });
        return mermaid.render(`mh-mermaid-${id}`, chart);
      })
      .then((res) => {
        if (active && res) {
          setSvg(res.svg);
          setErr(null);
        }
      })
      .catch((e) => {
        if (active) setErr(e instanceof Error ? e.message : String(e));
      });
    return () => {
      active = false;
    };
  }, [chart, id]);

  // Inline canvas: Ctrl/Meta + Mouse Wheel zooms smoothly without zooming the host app window
  useEffect(() => {
    const el = inlineStageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      setScale((prev) => clampCanvasZoom(prev * factor));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [svg]);

  // Fullscreen canvas: Mouse Wheel (with or without Ctrl) zooms smoothly + Esc closes
  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExpanded(false);
      else if ((e.ctrlKey || e.metaKey) && e.key === '0') {
        e.preventDefault();
        setFsScale(1);
        setFsOffset({ x: 0, y: 0 });
      }
    };
    const el = fsStageRef.current;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      setFsScale((prev) => clampCanvasZoom(prev * factor));
    };
    window.addEventListener('keydown', onKey);
    el?.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      window.removeEventListener('keydown', onKey);
      el?.removeEventListener('wheel', onWheel);
    };
  }, [expanded]);

  if (err) {
    return (
      <pre className="my-3 overflow-x-auto rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-300">
        {chart}
      </pre>
    );
  }

  const resetInline = () => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  };

  const resetFullscreen = () => {
    setFsScale(1);
    setFsOffset({ x: 0, y: 0 });
  };

  return (
    <>
      <div className="my-3 max-w-full overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/75 px-3 py-1.5 text-[11px]">
          <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
            <Sparkles className="h-3.5 w-3.5 text-[#5CC6FC]" />
            <span>流程图画布</span>
            <span className="hidden text-[10px] font-normal text-[var(--text-muted)] sm:inline">
              · Ctrl + 滚轮缩放
            </span>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setScale((s) => clampCanvasZoom(s / 1.18))}
              title="缩小 (Ctrl + 滚轮向下)"
              className="inline-flex h-5 w-5 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              <Minus className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={resetInline}
              title="点击复位 100%"
              className="min-w-[44px] rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              {Math.round(scale * 100)}%
            </button>
            <button
              type="button"
              onClick={() => setScale((s) => clampCanvasZoom(s * 1.18))}
              title="放大 (Ctrl + 滚轮向上)"
              className="inline-flex h-5 w-5 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              <Plus className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={() => {
                setFsScale(scale);
                setFsOffset({ x: 0, y: 0 });
                setExpanded(true);
              }}
              title="全屏放大查看（支持滚轮自由缩放与拖拽）"
              className="ml-1 inline-flex items-center gap-1 rounded-md border border-[#5CC6FC]/35 bg-[#5CC6FC]/12 px-2 py-0.5 text-[10px] font-medium text-[#5CC6FC] transition hover:bg-[#5CC6FC]/20"
            >
              <Maximize2 className="h-3 w-3" />
              <span>全屏</span>
            </button>
          </div>
        </div>

        <div
          ref={inlineStageRef}
          onDoubleClick={resetInline}
          onMouseDown={(e) => {
            if (e.button !== 0 || (scale === 1 && offset.x === 0 && offset.y === 0)) return;
            e.preventDefault();
            setDragging(true);
            dragStartRef.current = { x: e.clientX, y: e.clientY, origX: offset.x, origY: offset.y };
          }}
          onMouseMove={(e) => {
            if (!dragStartRef.current) return;
            setOffset({
              x: dragStartRef.current.origX + (e.clientX - dragStartRef.current.x),
              y: dragStartRef.current.origY + (e.clientY - dragStartRef.current.y),
            });
          }}
          onMouseUp={() => {
            dragStartRef.current = null;
            setDragging(false);
          }}
          onMouseLeave={() => {
            dragStartRef.current = null;
            setDragging(false);
          }}
          className={`flex max-h-[620px] min-h-[140px] justify-center overflow-auto p-4 select-none ${
            scale !== 1 ? (dragging ? 'cursor-grabbing' : 'cursor-grab') : ''
          }`}
        >
          <div
            style={{
              transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
              transformOrigin: 'top center',
            }}
            className="transition-transform duration-75 ease-out"
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        </div>
      </div>

      {expanded &&
        createPortal(
          <div
            onClick={() => setExpanded(false)}
            className="fixed inset-0 z-[100] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="flex h-[90vh] w-[94vw] max-w-7xl flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-sidebar)] shadow-2xl"
            >
              <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-2.5 text-xs">
                <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
                  <Sparkles className="h-4 w-4 text-[#5CC6FC]" />
                  <span>流程图画布 · 全屏视图</span>
                  <span className="text-[11px] font-normal text-[var(--text-muted)]">
                    滚轮缩放 · 按住左键拖拽 · 双击复位
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setFsScale((s) => clampCanvasZoom(s / 1.18))}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-lg border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <Minus className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={resetFullscreen}
                    className="min-w-[52px] rounded-lg border border-[var(--border-subtle)] px-2 py-1 font-mono text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    {Math.round(fsScale * 100)}%
                  </button>
                  <button
                    type="button"
                    onClick={() => setFsScale((s) => clampCanvasZoom(s * 1.18))}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-lg border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setExpanded(false)}
                    className="ml-2 rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>
              <div
                ref={fsStageRef}
                onDoubleClick={resetFullscreen}
                onMouseDown={(e) => {
                  if (e.button !== 0) return;
                  e.preventDefault();
                  setFsDragging(true);
                  fsDragStartRef.current = { x: e.clientX, y: e.clientY, origX: fsOffset.x, origY: fsOffset.y };
                }}
                onMouseMove={(e) => {
                  if (!fsDragStartRef.current) return;
                  setFsOffset({
                    x: fsDragStartRef.current.origX + (e.clientX - fsDragStartRef.current.x),
                    y: fsDragStartRef.current.origY + (e.clientY - fsDragStartRef.current.y),
                  });
                }}
                onMouseUp={() => {
                  fsDragStartRef.current = null;
                  setFsDragging(false);
                }}
                onMouseLeave={() => {
                  fsDragStartRef.current = null;
                  setFsDragging(false);
                }}
                className={`flex flex-1 items-center justify-center overflow-hidden bg-[var(--bg-card)] p-6 select-none ${
                  fsDragging ? 'cursor-grabbing' : 'cursor-grab'
                }`}
              >
                <div
                  style={{
                    transform: `translate3d(${fsOffset.x}px, ${fsOffset.y}px, 0) scale(${fsScale})`,
                    transformOrigin: 'center center',
                  }}
                  className="transition-transform duration-75 ease-out"
                  dangerouslySetInnerHTML={{ __html: svg }}
                />
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

function InteractiveWidgetBlock({ language, code }: { language: string; code: string }) {
  const widgetId = useId();
  const [viewMode, setViewMode] = useState<'preview' | 'code'>('preview');
  const [frameKey, setFrameKey] = useState(0);
  const [height, setHeight] = useState(340);
  const [zoom, setZoom] = useState(1);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [debouncedCode, setDebouncedCode] = useState(code);
  const [prismTheme, setPrismTheme] = useState<PrismThemeKey>(() => readPrismThemeKey());
  const [surfaceOverride, setSurfaceOverride] = useState<WidgetSurfaceTheme | null>(null);
  const inlineIframeRef = useRef<HTMLIFrameElement>(null);
  const fsIframeRef = useRef<HTMLIFrameElement>(null);

  const sendWidgetZoom = (nextScale: number) => {
    const clamped = clampCanvasZoom(nextScale);
    setZoom(clamped);
    const payload = { type: 'theteam-widget-set-zoom', widgetId, scale: clamped };
    try {
      inlineIframeRef.current?.contentWindow?.postMessage(payload, '*');
    } catch {
      // ignore
    }
    try {
      fsIframeRef.current?.contentWindow?.postMessage(payload, '*');
    } catch {
      // ignore
    }
  };

  // Reactively follow host app theme switches (Obsidian / Warm Dark / Daylight / Alabaster).
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const el = document.documentElement;
    const observer = new MutationObserver(() => {
      setPrismTheme(readPrismThemeKey());
    });
    observer.observe(el, { attributes: true, attributeFilter: ['data-prism-theme'] });
    return () => observer.disconnect();
  }, []);

  // Debounce srcDoc updates slightly while streaming so the iframe doesn't thrash on every token.
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedCode(code), 240);
    return () => window.clearTimeout(timer);
  }, [code]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; widgetId?: string; height?: number; scale?: number } | null;
      if (!data || data.widgetId !== widgetId) return;
      if (data.type === 'theteam-widget-height' && typeof data.height === 'number' && Number.isFinite(data.height) && data.height > 0) {
        setHeight(Math.max(220, Math.min(640, Math.ceil(data.height) + 16)));
      } else if (data.type === 'theteam-widget-zoom' && typeof data.scale === 'number' && Number.isFinite(data.scale)) {
        setZoom(clampCanvasZoom(data.scale));
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [widgetId]);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [expanded]);

  const isSvg = language.trim().toLowerCase() === 'svg';
  const appIsDark = prismTheme === 'obsidian' || prismTheme === 'warm-dark';
  const effectiveSurface: WidgetSurfaceTheme =
    surfaceOverride ?? detectWidgetSurfaceTheme(language, debouncedCode, appIsDark);
  const palette = resolveWidgetPalette(prismTheme, effectiveSurface);
  const srcDoc = buildInteractiveWidgetSrcDoc(language, debouncedCode, widgetId, appIsDark, {
    prismTheme,
    surfaceOverride,
  });

  const handleToggleSurface = () => {
    setSurfaceOverride(effectiveSurface === 'light' ? 'dark' : 'light');
  };

  const handleCopy = async () => {
    await navigator.clipboard?.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <>
      <div className="my-3 max-w-full overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-card)] shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/80 px-3 py-1.5 text-[11px]">
          <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
            <Sparkles className="h-3.5 w-3.5 text-[#5CC6FC]" />
            <span>{isSvg ? '矢量图预览' : '交互式演示画布'}</span>
            <span className="rounded bg-[var(--bg-hover)] px-1.5 py-0.2 font-mono text-[10px] uppercase text-[var(--text-muted)]">
              {language || 'html'}
            </span>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setViewMode((m) => (m === 'preview' ? 'code' : 'preview'))}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
            >
              {viewMode === 'preview' ? <Code2 className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
              <span>{viewMode === 'preview' ? '源码' : '预览'}</span>
            </button>
            {viewMode === 'preview' && (
              <>
                <div
                  title="按住 Ctrl + 鼠标滚轮可自由缩放画布，点击百分比复位 100%"
                  className="inline-flex items-center overflow-hidden rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)]"
                >
                  <button
                    type="button"
                    onClick={() => sendWidgetZoom(zoom / 1.15)}
                    className="px-1 py-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <Minus className="h-2.5 w-2.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => sendWidgetZoom(1)}
                    className="px-1 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    {Math.round(zoom * 100)}%
                  </button>
                  <button
                    type="button"
                    onClick={() => sendWidgetZoom(zoom * 1.15)}
                    className="px-1 py-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <Plus className="h-2.5 w-2.5" />
                  </button>
                </div>
                <button
                  type="button"
                  onClick={handleToggleSurface}
                  title={effectiveSurface === 'light' ? '切换为深色画布背景' : '切换为浅色画布背景'}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
                >
                  {effectiveSurface === 'light' ? (
                    <Sun className="h-3 w-3 text-amber-400" />
                  ) : (
                    <Moon className="h-3 w-3 text-[#5CC6FC]" />
                  )}
                  <span>{effectiveSurface === 'light' ? '浅底' : '深底'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setZoom(1);
                    setFrameKey((k) => k + 1);
                  }}
                  title="重置并重新运行交互组件"
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
                >
                  <RotateCw className="h-3 w-3" />
                  <span>重跑</span>
                </button>
                <button
                  type="button"
                  onClick={() => setExpanded(true)}
                  title="放大全屏交互"
                  className="inline-flex items-center gap-1 rounded-md border border-[#5CC6FC]/35 bg-[#5CC6FC]/12 px-2 py-0.5 text-[10px] font-medium text-[#5CC6FC] transition hover:bg-[#5CC6FC]/20"
                >
                  <Maximize2 className="h-3 w-3" />
                  <span>全屏互动</span>
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
            >
              {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
              <span>{copied ? '已复制' : '复制'}</span>
            </button>
          </div>
        </div>

        {viewMode === 'preview' ? (
          <iframe
            ref={inlineIframeRef}
            key={`${frameKey}-${effectiveSurface}`}
            title="The Team Interactive Widget"
            srcDoc={srcDoc}
            sandbox="allow-scripts allow-forms allow-modals"
            style={{ height, backgroundColor: palette.bg }}
            className="block w-full border-0 transition-[height] duration-150"
          />
        ) : (
          <pre className="max-h-[420px] max-w-full overflow-auto bg-[var(--bg-code)] p-3.5 text-[12.5px] leading-relaxed text-[#E6EAF2]">
            <code>{code}</code>
          </pre>
        )}
      </div>

      {expanded &&
        createPortal(
          <div
            onClick={() => setExpanded(false)}
            className="fixed inset-0 z-[100] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="flex h-[88vh] w-[92vw] max-w-6xl flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-sidebar)] shadow-2xl"
            >
              <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-2.5 text-xs">
                <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
                  <Sparkles className="h-4 w-4 text-[#5CC6FC]" />
                  <span>交互式演示 · 全屏视图</span>
                  <span className="hidden text-[11px] font-normal text-[var(--text-muted)] sm:inline">
                    Ctrl + 滚轮自由缩放
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <div className="inline-flex items-center overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)]">
                    <button
                      type="button"
                      onClick={() => sendWidgetZoom(zoom / 1.15)}
                      className="px-1.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <Minus className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => sendWidgetZoom(1)}
                      className="px-2 py-1 font-mono text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      {Math.round(zoom * 100)}%
                    </button>
                    <button
                      type="button"
                      onClick={() => sendWidgetZoom(zoom * 1.15)}
                      className="px-1.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <Plus className="h-3 w-3" />
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={handleToggleSurface}
                    title={effectiveSurface === 'light' ? '切换为深色画布背景' : '切换为浅色画布背景'}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    {effectiveSurface === 'light' ? (
                      <Sun className="h-3 w-3 text-amber-400" />
                    ) : (
                      <Moon className="h-3 w-3 text-[#5CC6FC]" />
                    )}
                    <span>{effectiveSurface === 'light' ? '浅色画布' : '深色画布'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setZoom(1);
                      setFrameKey((k) => k + 1);
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <RotateCw className="h-3 w-3" />
                    <span>重置</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setExpanded(false)}
                    className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>
              <iframe
                ref={fsIframeRef}
                key={`fs-${frameKey}-${effectiveSurface}`}
                title="The Team Interactive Widget Fullscreen"
                srcDoc={srcDoc}
                sandbox="allow-scripts allow-forms allow-modals"
                style={{ backgroundColor: palette.bg }}
                className="h-full w-full flex-1 border-0"
              />
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

function WorkspaceImage({ src, alt }: { src?: string; alt?: string }) {
  const workspaceId = useContext(WorkspaceMarkdownContext);
  const [daemonBaseUrl, setDaemonBaseUrl] = useState<string>(() => getCachedDaemonUrl());
  const [failed, setFailed] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  useEffect(() => {
    let active = true;
    void getDaemonUrl().then((url) => {
      if (active && url) setDaemonBaseUrl(url);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    setFailed(false);
  }, [src, workspaceId, daemonBaseUrl]);

  const { url } = resolveMarkdownImageSrc(src, workspaceId, daemonBaseUrl);
  if (!url || failed) {
    return (
      <span className="my-2 inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1 text-xs text-[var(--text-muted)]">
        <ImageOff className="h-3.5 w-3.5 shrink-0 text-amber-400" />
        <span>{alt || src || '图片无法加载'}</span>
      </span>
    );
  }

  return (
    <>
      <figure className="group/img my-3.5 flex w-full flex-col items-center">
        <div
          onClick={() => setLightboxOpen(true)}
          title="点击放大查看高清原图（支持滚轮缩放与拖拽）"
          className="relative inline-block max-w-full cursor-zoom-in overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/80 shadow-sm transition hover:border-[var(--border-strong)]"
        >
          <img
            src={url}
            alt={alt || '图片'}
            loading="lazy"
            onError={() => setFailed(true)}
            className="mx-auto block max-h-[460px] max-w-full object-contain"
          />
          <span className="pointer-events-none absolute right-2 top-2 inline-flex items-center gap-1 rounded-full bg-black/65 px-2 py-0.5 text-[10px] font-medium text-white opacity-0 backdrop-blur-sm transition group-hover/img:opacity-100">
            <ZoomIn className="h-3 w-3" />
            <span>放大</span>
          </span>
        </div>
        {alt && (
          <figcaption className="mt-1.5 text-center text-[11px] text-[var(--text-muted)]">{alt}</figcaption>
        )}
      </figure>

      {lightboxOpen && <ImageLightbox src={url} alt={alt} onClose={() => setLightboxOpen(false)} />}
    </>
  );
}

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const onSubmitAskUser = useContext(AskUserSubmitContext);
  const onConnectorContinue = useContext(ConnectorContinueContext);

  if (language.toLowerCase() === 'connector-card') {
    const parsed = parseConnectorCardJson(code);
    if (!parsed) {
      return (
        <div className="my-2.5 flex items-center gap-2 rounded-xl border border-[#5CC6FC]/30 bg-[var(--bg-card)]/70 px-3.5 py-2.5 text-xs text-[var(--text-secondary)]">
          <Sparkles className="h-3.5 w-3.5 animate-pulse text-[#5CC6FC]" />
          <span>正在准备官方连接器卡片...</span>
        </div>
      );
    }
    return (
      <ConnectorCard
        id={parsed.id}
        reason={parsed.reason}
        onContinueAfterConnect={onConnectorContinue}
      />
    );
  }

  if (language.toLowerCase() === 'ask-user') {
    const parsed = parseAskUserJson(code);
    if (!parsed) {
      return (
        <div className="my-2.5 flex items-center gap-2 rounded-xl border border-[#5CC6FC]/30 bg-[var(--bg-card)]/70 px-3.5 py-2.5 text-xs text-[var(--text-secondary)]">
          <Sparkles className="h-3.5 w-3.5 animate-pulse text-[#5CC6FC]" />
          <span>正在生成交互式选择卡片...</span>
        </div>
      );
    }
    return (
      <AskUserCard
        title={parsed.title}
        questions={parsed.questions}
        onSubmit={onSubmitAskUser}
      />
    );
  }

  if (language === 'mermaid') {
    return <MermaidBlock chart={code} />;
  }

  if (isInteractiveHtmlBlock(language, code)) {
    return <InteractiveWidgetBlock language={language} code={code} />;
  }

  const handleCopy = async () => {
    await navigator.clipboard?.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="group my-3 max-w-full overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-code)] text-[#E6EAF2] shadow-sm">
      <div className="flex items-center justify-between border-b border-white/10 px-3.5 py-1.5 text-[11px] text-[#8E96A8]">
        <span className="font-mono uppercase tracking-wider">{language || 'text'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/5 px-2 py-0.5 text-[10px] text-[#D8DFEC] transition hover:bg-white/10"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="max-w-full overflow-x-auto p-3.5 text-[13px] leading-relaxed">
        <code>{code}</code>
      </pre>
    </div>
  );
}

const REMARK_PLUGINS = [remarkGfm, remarkMath];
const REHYPE_PLUGINS = [rehypeKatex];

// Keep component references module-stable so ReactMarkdown never unmounts/remounts
// <code>, <pre>, <a>, <img>, or <table> DOM nodes across re-renders (which would collapse user text selection).
const MARKDOWN_COMPONENTS: Components = {
  pre({ children }) {
    const child = React.Children.toArray(children)[0];
    if (React.isValidElement<{ className?: string; children?: React.ReactNode }>(child)) {
      const codeClass = child.props?.className || '';
      const match = /language-([\w-]+)/.exec(codeClass);
      const raw = child.props?.children;
      const text = (Array.isArray(raw) ? raw.join('') : String(raw ?? '')).replace(/\n$/, '');
      return <CodeBlock language={match?.[1] || ''} code={text} />;
    }
    return (
      <pre className="my-3 max-w-full overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3.5 text-[13px] leading-relaxed text-[#E6EAF2]">
        {children}
      </pre>
    );
  },
  code({ className: codeClass, children, ...props }) {
    return (
      <code className={codeClass} {...props}>
        {children}
      </code>
    );
  },
  p({ node, children, ...props }) {
    const hasImg = Boolean(
      node?.children?.some(
        (child) => child.type === 'element' && child.tagName === 'img',
      ),
    );
    if (hasImg) {
      return <div className="my-2">{children}</div>;
    }
    return <p {...props}>{children}</p>;
  },
  img({ src, alt }) {
    return <WorkspaceImage src={src} alt={alt} />;
  },
  a({ href, children, ...props }) {
    const isExternal = Boolean(href && /^(?:https?:|mailto:|file:)/i.test(href));
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => {
          if (isExternal && href) {
            e.preventDefault();
            void openExternalPath(href);
          }
        }}
        {...props}
      >
        {children}
      </a>
    );
  },
  table({ children, ...props }) {
    return (
      <div className="my-3 max-w-full overflow-x-auto rounded-lg">
        <table {...props}>{children}</table>
      </div>
    );
  },
};

export const RichMarkdown: React.FC<{
  content: string;
  className?: string;
  workspaceId?: string;
  onSubmitAskUser?: (resolution: InteractiveQuestionResolution) => Promise<void> | void;
  onConnectorContinue?: (connectorId: ConnectorId, connectorName: string) => Promise<void> | void;
  /** When true, strips ```ask-user blocks from the bubble body (they are hoisted to the docked sheet or already superseded). */
  suppressAskUserBlocks?: boolean;
}> = memo(
  ({
    content,
    className = '',
    workspaceId,
    onSubmitAskUser,
    onConnectorContinue,
    suppressAskUserBlocks = false,
  }) => {
    const baseText = stripHandoffForDisplay(content)
      .replace(/\[\[GRILL_ME_READY\]\]/g, '')
      .replace(/\[\[GOAL_COMPLETE\]\]/g, '')
      .replace(/\[\[GOAL_BLOCKED\]\]/g, '')
      .replace(/<!--\s*GOAL_STEPS_START\s*-->[\s\S]*?<!--\s*GOAL_STEPS_END\s*-->/g, '');
    const cleaned = normalizeMathDelimiters(
      suppressAskUserBlocks ? stripAskUserBlocks(baseText) : baseText,
    );

    return (
      <WorkspaceMarkdownContext.Provider value={workspaceId}>
        <AskUserSubmitContext.Provider value={onSubmitAskUser}>
          <ConnectorContinueContext.Provider value={onConnectorContinue}>
            <div className={`harness-prose min-w-0 max-w-full ${className}`}>
              <ReactMarkdown
                remarkPlugins={REMARK_PLUGINS}
                rehypePlugins={REHYPE_PLUGINS}
                components={MARKDOWN_COMPONENTS}
              >
                {cleaned}
              </ReactMarkdown>
            </div>
          </ConnectorContinueContext.Provider>
        </AskUserSubmitContext.Provider>
      </WorkspaceMarkdownContext.Provider>
    );
  },
);
RichMarkdown.displayName = 'RichMarkdown';
