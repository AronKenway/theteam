import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  Copy,
  ExternalLink,
  Files,
  FileSpreadsheet,
  FileText,
  Film,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  Minus,
  Plus,
  Presentation,
  RefreshCw,
} from 'lucide-react';
import type { ArtifactItem, WorkspaceConfig } from '@theteam/shared';
import { copyFileToClipboard, copyTextToClipboard, daemonApi, openExternalPath, revealInExplorer } from '../lib/api';
import { clampCanvasZoom } from '../lib/markdownHelpers';
import { ArtifactContextMenu, type ArtifactMenuState } from './ArtifactContextMenu';
import { ImageLightbox } from './ImageLightbox';
import { RichMarkdown } from './RichMarkdown';

interface ArtifactPreviewPaneProps {
  workspace: WorkspaceConfig;
  artifacts: ArtifactItem[];
  selectedArtifact: ArtifactItem | null;
  onSelectArtifact: (item: ArtifactItem) => void;
  onArtifactAdded: () => Promise<void>;
}

export const ArtifactPreviewPane: React.FC<ArtifactPreviewPaneProps> = ({
  workspace,
  artifacts,
  selectedArtifact,
  onSelectArtifact,
  onArtifactAdded,
}) => {
  const [rawUrl, setRawUrl] = useState<string>('');
  const [mdContent, setMdContent] = useState<string>('');
  const [customUrl, setCustomUrl] = useState<string>('');
  const [activeBrowserUrl, setActiveBrowserUrl] = useState<string>('');
  const [manualPath, setManualPath] = useState<string>('');
  const [frameKey, setFrameKey] = useState(0);
  const [addingError, setAddingError] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ArtifactMenuState | null>(null);
  const [copyToast, setCopyToast] = useState<string | null>(null);
  const [imageLightboxOpen, setImageLightboxOpen] = useState(false);
  const [htmlZoom, setHtmlZoom] = useState(1);
  const htmlIframeRef = useRef<HTMLIFrameElement>(null);

  const sendHtmlArtifactZoom = (nextScale: number) => {
    const clamped = clampCanvasZoom(nextScale);
    setHtmlZoom(clamped);
    try {
      htmlIframeRef.current?.contentWindow?.postMessage(
        { type: 'theteam-artifact-set-zoom', artifactId: selectedArtifact?.id, scale: clamped },
        '*',
      );
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    setHtmlZoom(1);
  }, [selectedArtifact?.id, frameKey]);

  useEffect(() => {
    const onMsg = (ev: MessageEvent) => {
      const data = ev.data as { type?: string; artifactId?: string; scale?: number } | null;
      if (!data || data.type !== 'theteam-artifact-zoom') return;
      if (data.artifactId && selectedArtifact && data.artifactId !== selectedArtifact.id) return;
      if (typeof data.scale === 'number' && Number.isFinite(data.scale)) {
        setHtmlZoom(clampCanvasZoom(data.scale));
      }
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, [selectedArtifact]);

  const showCopyToast = (msg: string) => {
    setCopyToast(msg);
    window.setTimeout(() => setCopyToast((cur) => (cur === msg ? null : cur)), 1800);
  };

  useEffect(() => {
    if (!selectedArtifact) {
      setRawUrl('');
      setMdContent('');
      return;
    }
    setActiveBrowserUrl('');
    let active = true;
    daemonApi.artifactRawUrl(workspace.id, selectedArtifact.id).then(async (url) => {
      if (!active) return;
      setRawUrl(url);
      if (selectedArtifact.kind === 'markdown') {
        const res = await fetch(url);
        if (active && res.ok) {
          setMdContent(await res.text());
        }
      }
    });
    return () => {
      active = false;
    };
  }, [selectedArtifact, workspace.id]);

  const handleOpenUrl = (e: React.FormEvent) => {
    e.preventDefault();
    const u = customUrl.trim();
    if (!u) return;
    setActiveBrowserUrl(/^https?:\/\//i.test(u) ? u : `http://${u}`);
    setFrameKey((k) => k + 1);
  };

  const handleRegisterFile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualPath.trim()) return;
    setAddingError(null);
    try {
      const { artifact } = await daemonApi.registerArtifact(workspace.id, manualPath.trim());
      setManualPath('');
      await onArtifactAdded();
      onSelectArtifact(artifact);
    } catch (err) {
      setAddingError(err instanceof Error ? err.message : String(err));
    }
  };

  const renderIcon = (kind: ArtifactItem['kind']) => {
    switch (kind) {
      case 'html':
        return <Globe className="h-3.5 w-3.5 text-[#5CC6FC]" />;
      case 'video':
        return <Film className="h-3.5 w-3.5 text-[#9B72CB]" />;
      case 'image':
        return <ImageIcon className="h-3.5 w-3.5 text-emerald-400" />;
      case 'pptx':
        return <Presentation className="h-3.5 w-3.5 text-amber-400" />;
      case 'docx':
        return <FileText className="h-3.5 w-3.5 text-[#3B82F6]" />;
      case 'xlsx':
        return <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-400" />;
      default:
        return <FileText className="h-3.5 w-3.5 text-[#E07A57]" />;
    }
  };

  return (
    <div
      data-drop-zone="artifacts"
      className="relative flex h-full flex-col bg-[var(--bg-sidebar)] text-[var(--text-primary)]"
    >
      {/* URL Bar + File Attach */}
      <div className="space-y-2 border-b border-[var(--border-subtle)] p-3">
        <form onSubmit={handleOpenUrl} className="flex items-center gap-1.5">
          <div className="flex flex-1 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 text-xs">
            <Globe className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
            <input
              value={customUrl}
              onChange={(e) => setCustomUrl(e.target.value)}
              placeholder="预览 URL（如 http://localhost:3000 或 HTML PPT）"
              className="w-full bg-transparent text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
            />
          </div>
          <button
            type="submit"
            className="rounded-lg bg-[var(--accent-solid)] px-2.5 py-1.5 text-xs font-medium text-white hover:opacity-90"
          >
            打开
          </button>
          <button
            type="button"
            onClick={() => setFrameKey((k) => k + 1)}
            title="刷新预览"
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
          {activeBrowserUrl && (
            <button
              type="button"
              onClick={() => void openExternalPath(activeBrowserUrl)}
              title="在系统默认浏览器中打开"
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              <ExternalLink className="h-3.5 w-3.5" />
            </button>
          )}
        </form>

        <form onSubmit={handleRegisterFile} className="flex items-center gap-1.5">
          <input
            value={manualPath}
            onChange={(e) => setManualPath(e.target.value)}
            placeholder="挂载本地产物（report.docx / report.pdf / deck.pptx / slides.html）"
            className="flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1 font-mono text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] focus:border-[var(--accent)]"
          />
          <button
            type="submit"
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            <Plus className="h-3 w-3" />
            添加
          </button>
        </form>
        {addingError && <p className="text-[11px] text-rose-400">{addingError}</p>}

        {artifacts.length > 0 && (
          <div className="flex gap-1.5 overflow-x-auto pb-0.5 pt-1">
            {artifacts.map((art) => {
              const active = !activeBrowserUrl && selectedArtifact?.id === art.id;
              return (
                <button
                  key={art.id}
                  type="button"
                  onClick={() => onSelectArtifact(art)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setContextMenu({ x: e.clientX, y: e.clientY, artifact: art });
                  }}
                  title={`${art.localPath}\n右键：复制文件 / 默认打开 / 打开所在文件夹 / 复制路径`}
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition ${
                    active
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)] font-medium text-[var(--text-primary)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-card)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]'
                  }`}
                >
                  {renderIcon(art.kind)}
                  <span className="max-w-[140px] truncate">{art.title}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Preview Stage */}
      <div className="relative flex-1 overflow-auto bg-[var(--bg-canvas)]">
        {activeBrowserUrl ? (
          <iframe
            key={frameKey}
            src={activeBrowserUrl}
            title="Built-in Preview Browser"
            className="h-full w-full border-0 bg-white"
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"
          />
        ) : !selectedArtifact ? (
          <div className="flex h-full flex-col items-center justify-center p-8 text-center text-xs text-[var(--text-muted)]">
            <Globe className="mb-3 h-8 w-8 opacity-45" />
            <p className="font-medium text-[var(--text-primary)]">Artifacts 光学预览台</p>
            <p className="mt-1 max-w-xs leading-relaxed">
              HTML 交互页、PDF/HTML 幻灯片、MP4/WebM 视频、图片与 Markdown 产物将自动在此处无损预览。
            </p>
          </div>
        ) : (
          <div className="flex h-full flex-col">
            <div
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setContextMenu({ x: e.clientX, y: e.clientY, artifact: selectedArtifact });
              }}
              className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-card)] px-3.5 py-2 text-xs"
            >
              <div className="flex min-w-0 items-center gap-2">
                {renderIcon(selectedArtifact.kind)}
                <span className="truncate font-medium" title={selectedArtifact.localPath}>
                  {selectedArtifact.title}
                </span>
                <span className="rounded bg-[var(--bg-hover)] px-1.5 py-0.5 font-mono text-[10px] uppercase text-[var(--text-muted)]">
                  {selectedArtifact.kind}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {selectedArtifact.kind === 'html' && (
                  <div
                    title="按住 Ctrl + 鼠标滚轮可自由缩放画布（25%~400%），点击百分比复位 100%"
                    className="mr-0.5 inline-flex items-center overflow-hidden rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]"
                  >
                    <button
                      type="button"
                      onClick={() => sendHtmlArtifactZoom(htmlZoom / 1.15)}
                      className="px-1.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <Minus className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => sendHtmlArtifactZoom(1)}
                      className="min-w-[42px] px-1 py-1 font-mono text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      {Math.round(htmlZoom * 100)}%
                    </button>
                    <button
                      type="button"
                      onClick={() => sendHtmlArtifactZoom(htmlZoom * 1.15)}
                      className="px-1.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <Plus className="h-3 w-3" />
                    </button>
                  </div>
                )}
                <button
                  type="button"
                  onClick={async () => {
                    const res = await copyFileToClipboard(selectedArtifact.localPath);
                    if (res.ok) {
                      showCopyToast(`已复制文件「${selectedArtifact.title}」，可直接 Ctrl+V 粘贴`);
                    } else {
                      showCopyToast(res.error || '复制文件失败');
                    }
                  }}
                  title="复制文件到剪贴板（可直接 Ctrl+V 粘贴到微信 / 桌面 / PPT / 文件夹）"
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-2 py-1 text-[11px] font-medium text-emerald-400 hover:bg-emerald-500/20"
                >
                  <Files className="h-3 w-3" />
                  复制文件
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    await copyTextToClipboard(selectedArtifact.localPath);
                    showCopyToast('已复制文件路径');
                  }}
                  title="复制文件路径"
                  className="inline-flex items-center justify-center rounded-md border border-[var(--border-subtle)] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <Copy className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => void revealInExplorer(selectedArtifact.localPath)}
                  title="打开所在文件夹"
                  className="inline-flex items-center justify-center rounded-md border border-[var(--border-subtle)] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <FolderOpen className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => void openExternalPath(selectedArtifact.localPath)}
                  title="用系统默认软件打开"
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <ExternalLink className="h-3 w-3" />
                  默认打开
                </button>
              </div>
            </div>

            <div
              onContextMenu={(e) => {
                if (window.getSelection()?.toString()) return;
                e.preventDefault();
                e.stopPropagation();
                setContextMenu({ x: e.clientX, y: e.clientY, artifact: selectedArtifact });
              }}
              className="flex-1 overflow-auto"
            >
              {(selectedArtifact.kind === 'html' || selectedArtifact.kind === 'pdf') && rawUrl && (
                <iframe
                  ref={selectedArtifact.kind === 'html' ? htmlIframeRef : undefined}
                  key={`${selectedArtifact.id}-${frameKey}`}
                  src={
                    selectedArtifact.kind === 'html'
                      ? `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}previewZoom=1`
                      : rawUrl
                  }
                  title={selectedArtifact.title}
                  className="h-full w-full border-0 bg-white"
                  sandbox={
                    selectedArtifact.kind === 'html'
                      ? 'allow-scripts allow-forms allow-popups'
                      : undefined
                  }
                />
              )}

              {selectedArtifact.kind === 'video' && rawUrl && (
                <div className="flex h-full items-center justify-center bg-black p-4">
                  <video key={rawUrl} src={rawUrl} controls className="max-h-full max-w-full rounded-lg shadow-lg" />
                </div>
              )}

              {selectedArtifact.kind === 'image' && rawUrl && (
                <div className="flex h-full items-center justify-center p-6">
                  <img
                    src={rawUrl}
                    alt={selectedArtifact.title}
                    onClick={() => setImageLightboxOpen(true)}
                    title="点击放大查看高清原图（支持滚轮缩放与拖拽）"
                    className="max-h-full max-w-full cursor-zoom-in rounded-xl border border-[var(--border-subtle)] object-contain shadow-lg transition hover:border-[var(--border-strong)]"
                  />
                  {imageLightboxOpen && (
                    <ImageLightbox
                      src={rawUrl}
                      alt={selectedArtifact.title}
                      onClose={() => setImageLightboxOpen(false)}
                    />
                  )}
                </div>
              )}

              {selectedArtifact.kind === 'markdown' && (
                <div className="mx-auto max-w-3xl p-6">
                  <RichMarkdown content={mdContent} workspaceId={workspace.id} />
                </div>
              )}

              {selectedArtifact.kind === 'pptx' && (
                <div className="flex h-full flex-col items-center justify-center p-8 text-center">
                  <div className="prism-card max-w-sm rounded-2xl p-6">
                    <Presentation className="mx-auto mb-3 h-10 w-10 text-amber-400" />
                    <h4 className="text-sm font-semibold">{selectedArtifact.title}</h4>
                    <p className="mt-1 break-all font-mono text-[11px] text-[var(--text-muted)]">
                      {selectedArtifact.localPath}
                    </p>
                    <p className="mt-3 text-xs leading-relaxed text-[var(--text-secondary)]">
                      可直接唤起本机 PowerPoint / WPS 演示，或让 Agent 导出为 PDF / HTML Slides 在此面板翻页预览。
                    </p>
                    <button
                      type="button"
                      onClick={() => void openExternalPath(selectedArtifact.localPath)}
                      className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-4 py-2 text-xs font-medium text-white hover:opacity-90"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      用本机 PowerPoint 打开
                    </button>
                  </div>
                </div>
              )}

              {selectedArtifact.kind === 'docx' && (
                <div className="flex h-full flex-col items-center justify-center p-8 text-center">
                  <div className="prism-card max-w-sm rounded-2xl p-6">
                    <FileText className="mx-auto mb-3 h-10 w-10 text-[#3B82F6]" />
                    <h4 className="text-sm font-semibold">{selectedArtifact.title}</h4>
                    <p className="mt-1 break-all font-mono text-[11px] text-[var(--text-muted)]">
                      {selectedArtifact.localPath}
                    </p>
                    <p className="mt-3 text-xs leading-relaxed text-[var(--text-secondary)]">
                      可直接唤起本机 Word / WPS 文字打开编辑，或让 Agent 同步导出 PDF 在此面板直接预览。
                    </p>
                    <button
                      type="button"
                      onClick={() => void openExternalPath(selectedArtifact.localPath)}
                      className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-4 py-2 text-xs font-medium text-white hover:opacity-90"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      用本机 Word / WPS 打开
                    </button>
                  </div>
                </div>
              )}

              {selectedArtifact.kind === 'xlsx' && (
                <div className="flex h-full flex-col items-center justify-center p-8 text-center">
                  <div className="prism-card max-w-sm rounded-2xl p-6">
                    <FileSpreadsheet className="mx-auto mb-3 h-10 w-10 text-emerald-400" />
                    <h4 className="text-sm font-semibold">{selectedArtifact.title}</h4>
                    <p className="mt-1 break-all font-mono text-[11px] text-[var(--text-muted)]">
                      {selectedArtifact.localPath}
                    </p>
                    <p className="mt-3 text-xs leading-relaxed text-[var(--text-secondary)]">
                      可直接唤起本机 Excel / WPS 表格查看数据与公式。
                    </p>
                    <button
                      type="button"
                      onClick={() => void openExternalPath(selectedArtifact.localPath)}
                      className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-4 py-2 text-xs font-medium text-white hover:opacity-90"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      用本机 Excel / WPS 打开
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
      <ArtifactContextMenu
        menu={contextMenu}
        onClose={() => setContextMenu(null)}
        onCopied={showCopyToast}
      />

      {copyToast &&
        createPortal(
          <div className="animate-prism-pop pointer-events-none fixed bottom-6 right-6 z-[9999] inline-flex items-center gap-1.5 rounded-full border border-emerald-500/40 bg-[var(--bg-popover)] px-3 py-1.5 text-xs font-medium text-emerald-400 shadow-lg backdrop-blur-md">
            <Check className="h-3.5 w-3.5" />
            <span>{copyToast}</span>
          </div>,
          document.body,
        )}
    </div>
  );
};
