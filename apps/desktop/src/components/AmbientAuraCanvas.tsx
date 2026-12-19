import React, { memo, useEffect, useRef } from 'react';
import type { PrismThemeId } from './SettingsModal';

interface AmbientAuraCanvasProps {
  theme: PrismThemeId;
  isBusy: boolean;
  enabled: boolean;
}

const THEME_ORBS: Record<
  PrismThemeId,
  Array<{ r: number; g: number; b: number; alpha: number }>
> = {
  obsidian: [
    { r: 49, g: 134, b: 255, alpha: 0.24 },
    { r: 155, g: 114, b: 203, alpha: 0.2 },
    { r: 92, g: 198, b: 252, alpha: 0.16 },
    { r: 234, g: 67, b: 53, alpha: 0.08 },
  ],
  'warm-dark': [
    { r: 224, g: 122, b: 87, alpha: 0.2 },
    { r: 251, g: 188, b: 4, alpha: 0.12 },
    { r: 155, g: 114, b: 203, alpha: 0.13 },
    { r: 92, g: 198, b: 252, alpha: 0.08 },
  ],
  daylight: [
    { r: 56, g: 189, b: 248, alpha: 0.26 },
    { r: 124, g: 58, b: 237, alpha: 0.16 },
    { r: 37, g: 99, b: 235, alpha: 0.16 },
    { r: 251, g: 188, b: 4, alpha: 0.1 },
  ],
  alabaster: [
    { r: 201, g: 100, b: 66, alpha: 0.16 },
    { r: 251, g: 188, b: 4, alpha: 0.14 },
    { r: 155, g: 114, b: 203, alpha: 0.12 },
    { r: 56, g: 189, b: 248, alpha: 0.1 },
  ],
};

/**
 * Low-resolution upscaled fluid aurora canvas positioned behind the bottom half of the stage.
 * Automatically pauses at 0fps when the tab/window is hidden to keep CPU/GPU usage negligible.
 */
export const AmbientAuraCanvas: React.FC<AmbientAuraCanvasProps> = memo(({ theme, isBusy, enabled }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const shouldRender =
    enabled &&
    (typeof window === 'undefined' ||
      (window.innerWidth >= 768 && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches));

  useEffect(() => {
    if (!shouldRender) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = 160;
    const h = 90;
    canvas.width = w;
    canvas.height = h;

    let raf = 0;
    let phase = 0;
    let last = performance.now();

    const draw = (now: number) => {
      raf = requestAnimationFrame(draw);
      if (document.hidden) {
        last = now;
        return;
      }

      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      phase += dt * (isBusy ? 1.45 : 0.45);

      ctx.clearRect(0, 0, w, h);
      const orbs = THEME_ORBS[theme];
      const boost = isBusy ? 1.35 : 1.0;

      orbs.forEach((orb, idx) => {
        const cx =
          w * (0.2 + idx * 0.2) +
          Math.sin(phase * (0.7 + idx * 0.18) + idx * 2.1) * (w * 0.14);
        const cy =
          h * (0.78 + (idx % 2) * 0.12) +
          Math.cos(phase * (0.55 + idx * 0.15) + idx * 1.4) * (h * 0.1);
        const radius = w * (0.32 + (idx % 2) * 0.08) * (isBusy ? 1.12 : 1);

        const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
        const a = Math.min(0.42, orb.alpha * boost);
        grad.addColorStop(0, `rgba(${orb.r},${orb.g},${orb.b},${a})`);
        grad.addColorStop(0.55, `rgba(${orb.r},${orb.g},${orb.b},${a * 0.35})`);
        grad.addColorStop(1, `rgba(${orb.r},${orb.g},${orb.b},0)`);

        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, w, h);
      });
    };

    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [theme, isBusy, shouldRender]);

  if (!shouldRender) return null;

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pointer-events-none hidden sm:block absolute inset-x-0 bottom-0 z-0 h-[44%] w-full opacity-95 blur-2xl"
    />
  );
});
AmbientAuraCanvas.displayName = 'AmbientAuraCanvas';
