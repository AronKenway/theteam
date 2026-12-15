import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Copy, ExternalLink, Eye, Files, Folder, FolderOpen, Image as ImageIcon } from 'lucide-react';
import type { ArtifactItem } from '@theteam/shared';
import {
  copyArtifactImageToClipboard,
  copyFileToClipboard,
  copyTextToClipboard,
  openExternalPath,
  revealInExplorer,
} from '../lib/api';

export interface ArtifactMenuState {
  x: number;
  y: number;
  artifact: ArtifactItem;
}

interface ArtifactContextMenuProps {
  menu: ArtifactMenuState | null;
  onClose: () => void;
  onPreview?: (artifact: ArtifactItem) => void;
  onCopied?: (label: string) => void;
}

function getParentDir(localPath: string): string {
  const normalized = localPath.replace(/[\\/]+$/, '');
  const idx = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'));
  return idx > 0 ? normalized.slice(0, idx) : normalized;
}

export const ArtifactContextMenu: React.FC<ArtifactContextMenuProps> = ({
  menu,
  onClose,
  onPreview,
  onCopied,
}) => {
  useEffect(() => {
    if (!menu) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [menu, onClose]);

  if (!menu) return null;
  const { artifact, x, y } = menu;
  const isImage = artifact.kind === 'image';
  const menuW = 248;
  const menuH = (onPreview ? 278 : 242) + (isImage ? 36 : 0);
  const left = Math.max(8, Math.min(x, window.innerWidth - menuW - 12));
  const top = Math.max(8, Math.min(y, window.innerHeight - menuH - 12));

  return createPortal(
    <>
      <div
        className="fixed inset-0 z-[9998]"
        onMouseDown={(e) => {
          if (e.button === 0) onClose();
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          onClose();
        }}
      />
      <div
        style={{ left, top }}
        className="prism-popover animate-prism-pop fixed z-[9999] w-[248px] rounded-xl p-1.5 text-xs text-[var(--text-primary)]"
      >
        <div className="mb-1 border-b border-[var(--border-subtle)] px-2.5 py-1.5">
          <div className="truncate font-semibold text-[var(--text-primary)]" title={artifact.title}>
            {artifact.title}
          </div>
          <div className="truncate font-mono text-[10px] text-[var(--text-muted)]" title={artifact.localPath}>
            {artifact.localPath}
          </div>
        </div>

        <button
          type="button"
          onClick={async () => {
            onClose();
            const res = await copyFileToClipboard(artifact.localPath);
            if (res.ok) {
              onCopied?.(`已复制文件「${artifact.title}」，可直接 Ctrl+V 粘贴`);
            } else {
              onCopied?.(res.error || '复制文件失败');
            }
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left font-medium transition hover:bg-[var(--bg-hover)]"
        >
          <Files className="h-3.5 w-3.5 text-emerald-400" />
          <span>复制文件（直接粘贴出去）</span>
        </button>

        {isImage && (
          <button
            type="button"
            onClick={async () => {
              onClose();
              const res = await copyArtifactImageToClipboard(artifact.workspaceId, artifact.id);
              if (res.ok) {
                onCopied?.(`已复制图片画面「${artifact.title}」`);
              } else {
                onCopied?.(res.error || '复制图片失败');
              }
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
          >
            <ImageIcon className="h-3.5 w-3.5 text-[#5CC6FC]" />
            <span>复制图片画面</span>
          </button>
        )}

        <div className="my-1 border-t border-[var(--border-subtle)]" />

        {onPreview && (
          <button
            type="button"
            onClick={() => {
              onClose();
              onPreview(artifact);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
          >
            <Eye className="h-3.5 w-3.5 text-[var(--accent)]" />
            <span>在内置预览台打开</span>
          </button>
        )}

        <button
          type="button"
          onClick={() => {
            onClose();
            void openExternalPath(artifact.localPath);
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
        >
          <ExternalLink className="h-3.5 w-3.5 text-[#5CC6FC]" />
          <span>用默认软件打开</span>
        </button>

        <button
          type="button"
          onClick={() => {
            onClose();
            void revealInExplorer(artifact.localPath);
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
        >
          <FolderOpen className="h-3.5 w-3.5 text-amber-400" />
          <span>打开所在文件夹</span>
        </button>

        <div className="my-1 border-t border-[var(--border-subtle)]" />

        <button
          type="button"
          onClick={async () => {
            onClose();
            await copyTextToClipboard(artifact.localPath);
            onCopied?.('已复制文件路径');
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
        >
          <Copy className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          <span>复制文件路径</span>
        </button>

        <button
          type="button"
          onClick={async () => {
            onClose();
            await copyTextToClipboard(getParentDir(artifact.localPath));
            onCopied?.('已复制所在文件夹路径');
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
        >
          <Folder className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          <span>复制文件夹路径</span>
        </button>
      </div>
    </>,
    document.body,
  );
};
