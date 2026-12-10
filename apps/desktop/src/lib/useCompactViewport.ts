import { useEffect, useState } from 'react';

export interface CompactViewportState {
  /** True on portrait phones (<768px) AND short landscape phones (height < 520px & width < 1024px). */
  isCompact: boolean;
  /** True on short landscape phones where vertical space is tight (height < 520px & width >= 540px). */
  isShortLandscape: boolean;
}

function readViewportState(): CompactViewportState {
  if (typeof window === 'undefined') {
    return { isCompact: false, isShortLandscape: false };
  }
  const w = window.visualViewport?.width ?? window.innerWidth;
  const h = window.visualViewport?.height ?? window.innerHeight;
  const isShortLandscape = h < 520 && w >= 540 && w < 1024;
  const isCompact = w < 768 || isShortLandscape;
  return { isCompact, isShortLandscape };
}

/**
 * Tracks mobile/compact viewport across both portrait and landscape phone rotations.
 * Listens to resize, orientationchange (with iOS Safari delayed resync), and visualViewport.
 */
export function useCompactViewport(): CompactViewportState {
  const [state, setState] = useState<CompactViewportState>(readViewportState);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let delayedTimer: number | null = null;

    const sync = () => {
      const next = readViewportState();
      setState((prev) =>
        prev.isCompact === next.isCompact && prev.isShortLandscape === next.isShortLandscape
          ? prev
          : next,
      );
    };

    const onOrientationChange = () => {
      sync();
      if (delayedTimer !== null) window.clearTimeout(delayedTimer);
      // iOS Safari updates visualViewport / innerWidth asynchronously after orientationchange
      delayedTimer = window.setTimeout(sync, 180);
    };

    sync();
    window.addEventListener('resize', sync);
    window.addEventListener('orientationchange', onOrientationChange);
    window.visualViewport?.addEventListener('resize', sync);

    return () => {
      if (delayedTimer !== null) window.clearTimeout(delayedTimer);
      window.removeEventListener('resize', sync);
      window.removeEventListener('orientationchange', onOrientationChange);
      window.visualViewport?.removeEventListener('resize', sync);
    };
  }, []);

  return state;
}
