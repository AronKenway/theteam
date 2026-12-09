import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Download,
  Maximize2,
  RotateCcw,
  RotateCw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';

export interface ImageLightboxProps {
  src: string;
  alt?: string;
  onClose: () => void;
}

const MIN_SCALE = 0.25;
const MAX_SCALE = 8;

function clampScale(s: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));
}

export const ImageLightbox: React.FC<ImageLightboxProps> = ({ src, alt, onClose }) => {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);

  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [rotation, setRotation] = useState(0);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const scaleRef = useRef(scale);
  const offsetRef = useRef(offset);
  scaleRef.current = scale;
  offsetRef.current = offset;

  const dragRef = useRef<{
    active: boolean;
    moved: boolean;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  }>({ active: false, moved: false, startX: 0, startY: 0, origX: 0, origY: 0 });

  const pinchRef = useRef<{
    active: boolean;
    startDist: number;
    startScale: number;
    startOffsetX: number;
    startOffsetY: number;
    midX: number;
    midY: number;
  }>({
    active: false,
    startDist: 0,
    startScale: 1,
    startOffsetX: 0,
    startOffsetY: 0,
    midX: 0,
    midY: 0,
  });

  const resetView = useCallback(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
    setRotation(0);
  }, []);

  const zoomAtPoint = useCallback((nextScaleRaw: number, clientX?: number, clientY?: number) => {
    const prevScale = scaleRef.current;
    const nextScale = clampScale(nextScaleRaw);
    if (Math.abs(nextScale - prevScale) < 0.001) return;

    if (nextScale <= 1.001) {
      setScale(nextScale >= 0.999 ? 1 : nextScale);
      setOffset({ x: 0, y: 0 });
      return;
    }

    const stage = stageRef.current;
    if (stage && clientX !== undefined && clientY !== undefined) {
      const rect = stage.getBoundingClientRect();
      const cx = clientX - (rect.left + rect.width / 2);
      const cy = clientY - (rect.top + rect.height / 2);
      const ratio = nextScale / prevScale;
      const cur = offsetRef.current;
      setOffset({
        x: cx - (cx - cur.x) * ratio,
        y: cy - (cy - cur.y) * ratio,
      });
    } else {
      const ratio = nextScale / prevScale;
      const cur = offsetRef.current;
      setOffset({ x: cur.x * ratio, y: cur.y * ratio });
    }
    setScale(nextScale);
  }, []);

  const zoomIn = useCallback(() => {
    zoomAtPoint(scaleRef.current * 1.3);
  }, [zoomAtPoint]);

  const zoomOut = useCallback(() => {
    const next = scaleRef.current / 1.3;
    if (next < 1.05 && scaleRef.current > 1.05) {
      zoomAtPoint(1);
    } else {
      zoomAtPoint(next);
    }
  }, [zoomAtPoint]);

  const zoomNative1to1 = useCallback(() => {
    const img = imgRef.current;
    if (!img || !img.naturalWidth) {
      zoomAtPoint(2);
      return;
    }
    const baseWidth = img.clientWidth || img.naturalWidth;
    const nativeScale = clampScale(img.naturalWidth / Math.max(1, baseWidth));
    if (Math.abs(nativeScale - 1) < 0.08) {
      // Already near native size; toggle to 2x inspection zoom
      zoomAtPoint(scaleRef.current > 1.5 ? 1 : 2);
      return;
    }
    setScale(nativeScale);
    setOffset({ x: 0, y: 0 });
  }, [zoomAtPoint]);

  // Reset when image source changes
  useEffect(() => {
    resetView();
    setNaturalSize(null);
  }, [src, resetView]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === '+' || e.key === '=' || e.key === 'Add') {
        e.preventDefault();
        zoomIn();
      } else if (e.key === '-' || e.key === '_' || e.key === 'Subtract') {
        e.preventDefault();
        zoomOut();
      } else if (e.key === '0') {
        e.preventDefault();
        resetView();
      } else if (e.key === '1') {
        e.preventDefault();
        zoomNative1to1();
      } else if (e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        setRotation((prev) => (prev + 90) % 360);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, zoomIn, zoomOut, resetView, zoomNative1to1]);

  // Non-passive wheel listener for smooth cursor-anchored zooming without page scroll bleed
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      zoomAtPoint(scaleRef.current * factor, e.clientX, e.clientY);
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [zoomAtPoint]);

  const handleMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    dragRef.current = {
      active: true,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      origX: offsetRef.current.x,
      origY: offsetRef.current.y,
    };
    setIsDragging(true);
  };

  useEffect(() => {
    const onMouseMove = (e: MouseEvent) => {
      const d = dragRef.current;
      if (!d.active) return;
      const dx = e.clientX - d.startX;
      const dy = e.clientY - d.startY;
      if (Math.hypot(dx, dy) > 4) {
        d.moved = true;
      }
      if (scaleRef.current > 1.01 || d.moved) {
        setOffset({ x: d.origX + dx, y: d.origY + dy });
      }
    };
    const onMouseUp = () => {
      if (!dragRef.current.active) return;
      dragRef.current.active = false;
      setIsDragging(false);
    };
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, []);

  const handleTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length === 2) {
      const [t1, t2] = [e.touches[0], e.touches[1]];
      pinchRef.current = {
        active: true,
        startDist: Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY) || 1,
        startScale: scaleRef.current,
        startOffsetX: offsetRef.current.x,
        startOffsetY: offsetRef.current.y,
        midX: (t1.clientX + t2.clientX) / 2,
        midY: (t1.clientY + t2.clientY) / 2,
      };
      dragRef.current.active = false;
    } else if (e.touches.length === 1) {
      const t = e.touches[0];
      dragRef.current = {
        active: true,
        moved: false,
        startX: t.clientX,
        startY: t.clientY,
        origX: offsetRef.current.x,
        origY: offsetRef.current.y,
      };
    }
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (e.touches.length === 2 && pinchRef.current.active) {
      const [t1, t2] = [e.touches[0], e.touches[1]];
      const dist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY) || 1;
      const nextScale = clampScale(pinchRef.current.startScale * (dist / pinchRef.current.startDist));
      const midX = (t1.clientX + t2.clientX) / 2;
      const midY = (t1.clientY + t2.clientY) / 2;
      const stage = stageRef.current;
      if (stage) {
        const rect = stage.getBoundingClientRect();
        const cx = pinchRef.current.midX - (rect.left + rect.width / 2);
        const cy = pinchRef.current.midY - (rect.top + rect.height / 2);
        const ratio = nextScale / pinchRef.current.startScale;
        setOffset({
          x: cx - (cx - pinchRef.current.startOffsetX) * ratio + (midX - pinchRef.current.midX),
          y: cy - (cy - pinchRef.current.startOffsetY) * ratio + (midY - pinchRef.current.midY),
        });
      }
      setScale(nextScale);
    } else if (e.touches.length === 1 && dragRef.current.active && scaleRef.current > 1.02) {
      const t = e.touches[0];
      const dx = t.clientX - dragRef.current.startX;
      const dy = t.clientY - dragRef.current.startY;
      if (Math.hypot(dx, dy) > 4) dragRef.current.moved = true;
      setOffset({ x: dragRef.current.origX + dx, y: dragRef.current.origY + dy });
    }
  };

  const handleTouchEnd = () => {
    pinchRef.current.active = false;
    dragRef.current.active = false;
    if (scaleRef.current <= 1.01) {
      setScale(1);
      setOffset({ x: 0, y: 0 });
    }
  };

  const handleDoubleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (scaleRef.current > 1.15) {
      resetView();
    } else {
      zoomAtPoint(2.5, e.clientX, e.clientY);
    }
  };

  const handleBackdropClick = (e: React.MouseEvent) => {
    if (dragRef.current.moved) {
      dragRef.current.moved = false;
      return;
    }
    if (e.target === stageRef.current) {
      onClose();
    }
  };

  const handleDownload = () => {
    const a = document.createElement('a');
    a.href = src;
    a.download = alt ? `${alt.replace(/[\\/:*?"<>|]/g, '_')}` : 'image.png';
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const zoomPercent = Math.round(scale * 100);

  return createPortal(
    <div
      className="fixed inset-0 z-[120] flex flex-col bg-black/86 backdrop-blur-sm select-none"
      role="dialog"
      aria-modal="true"
      aria-label={alt || '图片查看器'}
    >
      {/* Top Bar: Title + Native Dimensions + Close */}
      <div className="pointer-events-none fixed inset-x-0 top-0 z-20 flex items-center justify-between gap-3 px-4 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))] sm:px-6 sm:pb-4 sm:pt-[max(1rem,env(safe-area-inset-top))]">
        <div className="pointer-events-auto flex min-w-0 items-center gap-2 rounded-full border border-white/12 bg-black/60 px-3.5 py-1.5 text-xs text-white/90 backdrop-blur-md">
          <span className="max-w-[55vw] truncate font-medium">{alt || '图片预览'}</span>
          {naturalSize && (
            <span className="hidden shrink-0 font-mono text-[10.5px] text-white/55 sm:inline">
              {naturalSize.w} × {naturalSize.h}
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={onClose}
          title="关闭 (Esc)"
          className="pointer-events-auto rounded-full border border-white/15 bg-black/65 p-2 text-white/85 shadow-lg backdrop-blur-md transition hover:bg-white/15 hover:text-white"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      {/* Interactive Zoom / Pan Stage */}
      <div
        ref={stageRef}
        onClick={handleBackdropClick}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        className={`relative flex flex-1 touch-none items-center justify-center overflow-hidden p-6 sm:p-10 ${
          scale > 1.02 ? (isDragging ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-zoom-in'
        }`}
      >
        <img
          ref={imgRef}
          src={src}
          alt={alt || '图片预览'}
          draggable={false}
          onLoad={(e) => {
            const el = e.currentTarget;
            if (el.naturalWidth && el.naturalHeight) {
              setNaturalSize({ w: el.naturalWidth, h: el.naturalHeight });
            }
          }}
          onMouseDown={handleMouseDown}
          onDoubleClick={handleDoubleClick}
          onClick={(e) => e.stopPropagation()}
          style={{
            transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale}) rotate(${rotation}deg)`,
            transition: isDragging || pinchRef.current.active ? 'none' : 'transform 120ms cubic-bezier(0.2, 0.8, 0.2, 1)',
            transformOrigin: 'center center',
          }}
          className="max-h-[84vh] max-w-[92vw] rounded-xl border border-white/15 object-contain shadow-2xl will-change-transform"
        />
      </div>

      {/* Bottom Floating Zoom Toolbar */}
      <div className="pointer-events-none fixed inset-x-0 bottom-[max(1rem,env(safe-area-inset-bottom))] z-20 flex flex-col items-center gap-1.5 px-3">
        <div
          onClick={(e) => e.stopPropagation()}
          className="pointer-events-auto flex items-center gap-1 rounded-full border border-white/15 bg-[#0f131b]/88 px-2.5 py-1.5 text-white/90 shadow-2xl backdrop-blur-md"
        >
          <button
            type="button"
            onClick={zoomOut}
            disabled={scale <= MIN_SCALE + 0.01}
            title="缩小 (-)"
            className="rounded-full p-1.5 transition hover:bg-white/15 disabled:opacity-35"
          >
            <ZoomOut className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={resetView}
            title="点击重置为适应屏幕 (0)"
            className="min-w-[54px] rounded-full px-2 py-1 text-center font-mono text-xs font-semibold tabular-nums transition hover:bg-white/12"
          >
            {zoomPercent}%
          </button>

          <button
            type="button"
            onClick={zoomIn}
            disabled={scale >= MAX_SCALE - 0.01}
            title="放大 (+)"
            className="rounded-full p-1.5 transition hover:bg-white/15 disabled:opacity-35"
          >
            <ZoomIn className="h-4 w-4" />
          </button>

          <span className="mx-1 h-4 w-px bg-white/15" />

          <button
            type="button"
            onClick={zoomNative1to1}
            title="查看 1:1 原始像素 (1)"
            className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-mono text-[11px] font-medium transition hover:bg-white/15"
          >
            <Maximize2 className="h-3.5 w-3.5" />
            <span>1:1</span>
          </button>

          <button
            type="button"
            onClick={resetView}
            title="适应屏幕 (0)"
            className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition hover:bg-white/15"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">适应</span>
          </button>

          <button
            type="button"
            onClick={() => setRotation((prev) => (prev + 90) % 360)}
            title="顺时针旋转 90° (R)"
            className="rounded-full p-1.5 transition hover:bg-white/15"
          >
            <RotateCw className="h-3.5 w-3.5" />
          </button>

          <span className="mx-1 h-4 w-px bg-white/15" />

          <button
            type="button"
            onClick={handleDownload}
            title="下载原图"
            className="rounded-full p-1.5 transition hover:bg-white/15"
          >
            <Download className="h-3.5 w-3.5" />
          </button>
        </div>

        <span className="hidden text-[10.5px] text-white/45 sm:block">
          滚轮缩放 · 拖拽平移 · 双击快速放大/还原 · 快捷键 + / - / 0 / 1 / R / Esc
        </span>
      </div>
    </div>,
    document.body,
  );
};
