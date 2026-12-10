import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

interface SmoothCaretTextareaProps {
  value: string;
  onChange: (value: string, cursorPos?: number) => void;
  onCursorChange?: (cursorPos: number) => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste?: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  placeholder?: string;
  rows?: number;
  smoothCaret?: boolean;
  accentColor?: string;
  className?: string;
  style?: React.CSSProperties;
  autoGrow?: {
    minHeight?: number;
    maxHeight?: number;
  };
}

/**
 * Full text-shaping & line-breaking properties copied from the real <textarea>
 * to the hidden measurement mirror so Chromium produces byte-identical line wraps
 * for mixed CJK/Latin text, custom fonts, and arbitrary line-heights.
 * Border widths are intentionally excluded (handled explicitly via subpixel offsets).
 */
const MIRROR_STYLE_PROPS: Array<keyof CSSStyleDeclaration> = [
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'fontVariant',
  'fontStretch',
  'fontKerning',
  'fontFeatureSettings',
  'fontOpticalSizing',
  'letterSpacing',
  'wordSpacing',
  'lineHeight',
  'textTransform',
  'textIndent',
  'textRendering',
  'textAlign',
  'direction',
  'unicodeBidi',
  'whiteSpace',
  'overflowWrap',
  'wordBreak',
  'lineBreak',
  'hyphens',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'tabSize',
];

/**
 * Obsidian Prism optical smooth-gliding caret textarea.
 * - Uses a subpixel-matched invisible mirror div (full before+after text around a
 *   non-breaking U+FEFF marker) and getBoundingClientRect() to track selectionStart
 *   with subpixel accuracy across CJK/Latin text, high-DPI scaling, and custom line-heights.
 * - Glides via damped spring interpolation and stops rAF immediately once settled (0fps idle).
 * - IME-safe: switches immediately to the native caret during CJK composition or range selection,
 *   then snaps cleanly upon compositionend + selectionchange.
 */
export const SmoothCaretTextarea: React.FC<SmoothCaretTextareaProps> = ({
  value,
  onChange,
  onCursorChange,
  onKeyDown,
  onPaste,
  placeholder,
  rows = 2,
  smoothCaret = true,
  accentColor,
  className = '',
  style,
  autoGrow,
}) => {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mirrorRef = useRef<HTMLDivElement | null>(null);
  const caretRef = useRef<HTMLSpanElement | null>(null);

  const [focused, setFocused] = useState(false);
  const [isComposing, setIsComposing] = useState(false);
  const [hasSelection, setHasSelection] = useState(false);
  const [isTyping, setIsTyping] = useState(false);
  const [inView, setInView] = useState(true);

  const focusedRef = useRef(false);
  const isComposingRef = useRef(false);
  const typingTimerRef = useRef<number | null>(null);
  const rafRef = useRef<number>(0);
  const animRef = useRef({
    x: 0,
    y: 0,
    h: 18,
    tx: 0,
    ty: 0,
    th: 18,
    initialized: false,
  });

  const showOpticalCaret = smoothCaret && focused && !isComposing && !hasSelection && inView;

  const applyCaretTransform = useCallback((x: number, y: number, h: number) => {
    const el = caretRef.current;
    if (!el) return;
    el.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)`;
    el.style.height = `${Math.max(14, h).toFixed(1)}px`;
  }, []);

  const stopAnim = useCallback(() => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
  }, []);

  const stepAnim = useCallback(() => {
    const s = animRef.current;
    const dx = s.tx - s.x;
    const dy = s.ty - s.y;
    const dh = s.th - s.h;

    if (Math.abs(dx) < 0.25 && Math.abs(dy) < 0.25 && Math.abs(dh) < 0.25) {
      s.x = s.tx;
      s.y = s.ty;
      s.h = s.th;
      applyCaretTransform(s.x, s.y, s.h);
      rafRef.current = 0;
      return;
    }

    s.x += dx * 0.42;
    s.y += dy * 0.42;
    s.h += dh * 0.42;
    applyCaretTransform(s.x, s.y, s.h);
    rafRef.current = requestAnimationFrame(stepAnim);
  }, [applyCaretTransform]);

  const measureCaret = useCallback(
    (snap = false) => {
      const wrapper = wrapperRef.current;
      const ta = textareaRef.current;
      const mirror = mirrorRef.current;
      if (!wrapper || !ta || !mirror) return;
      if (isComposingRef.current) return;

      const start = ta.selectionStart ?? 0;
      const end = ta.selectionEnd ?? start;
      const rangeSelected = start !== end;
      setHasSelection(rangeSelected);

      if (!smoothCaret || rangeSelected) return;

      const computed = window.getComputedStyle(ta);
      for (const prop of MIRROR_STYLE_PROPS) {
        const val = computed[prop];
        if (typeof val === 'string') {
          (mirror.style as unknown as Record<string, string>)[prop as string] = val;
        }
      }
      mirror.style.boxSizing = 'border-box';
      mirror.style.borderWidth = '0px';

      const wrapperRect = wrapper.getBoundingClientRect();
      const taRect = ta.getBoundingClientRect();
      const borderLeft = parseFloat(computed.borderLeftWidth) || 0;
      const borderRight = parseFloat(computed.borderRightWidth) || 0;
      const borderTop = parseFloat(computed.borderTopWidth) || 0;
      const borderBottom = parseFloat(computed.borderBottomWidth) || 0;

      // Preserve exact subpixel inner width at 125%/150%/200% Windows DPI while subtracting
      // the active vertical scrollbar width when present (compare offsetWidth vs clientWidth
      // to avoid ±1px rounding artifacts between getBoundingClientRect() and clientWidth).
      const innerWidthWithScrollbar = Math.max(0, taRect.width - borderLeft - borderRight);
      const rawScrollbarDiff = ta.offsetWidth - Math.round(borderLeft + borderRight) - ta.clientWidth;
      const scrollbarW = rawScrollbarDiff >= 3 ? rawScrollbarDiff : 0;
      const mirrorWidth = Math.max(0, innerWidthWithScrollbar - scrollbarW);
      mirror.style.width = `${mirrorWidth}px`;
      if (!mirror.style.whiteSpace || mirror.style.whiteSpace === 'normal') {
        mirror.style.whiteSpace = 'pre-wrap';
      }

      // Render BOTH beforeText and afterText around a non-breaking zero-width marker (U+FEFF)
      // so words, CJK punctuation, and soft wraps match the real <textarea> identically.
      const fullText = ta.value;
      const clampedStart = Math.max(0, Math.min(start, fullText.length));
      const beforeText = fullText.slice(0, clampedStart);
      const afterText = fullText.slice(clampedStart);

      const marker = document.createElement('span');
      marker.style.display = 'inline';
      marker.style.padding = '0';
      marker.style.margin = '0';
      marker.style.border = '0';
      marker.textContent = '\ufeff';

      if (afterText.length > 0) {
        mirror.replaceChildren(
          document.createTextNode(beforeText),
          marker,
          document.createTextNode(afterText),
        );
      } else {
        mirror.replaceChildren(document.createTextNode(beforeText), marker);
      }

      const mirrorRect = mirror.getBoundingClientRect();
      const markerRect = marker.getBoundingClientRect();

      const fontSize = parseFloat(computed.fontSize) || 15;
      const lineHeight = parseFloat(computed.lineHeight) || fontSize * 1.45;
      const caretHeight = Math.max(14, Math.min(fontSize * 1.28, lineHeight * 0.88));

      const taOffsetLeft = taRect.left - wrapperRect.left;
      const taOffsetTop = taRect.top - wrapperRect.top;

      // Marker bounding box is the actual inline glyph box on that line; center caret on it
      // so varying line-heights (1.45x .. 2.2x) never push the caret below the glyphs.
      const rawX = taOffsetLeft + borderLeft + (markerRect.left - mirrorRect.left) - ta.scrollLeft;
      const markerCenterY = markerRect.top - mirrorRect.top + markerRect.height / 2;
      const rawY = taOffsetTop + borderTop + markerCenterY - caretHeight / 2 - ta.scrollTop;

      const minX = taOffsetLeft + borderLeft;
      const maxX = Math.max(minX, taOffsetLeft + borderLeft + mirrorWidth - 2);
      const x = Math.max(minX, Math.min(rawX, maxX));
      const y = rawY;

      const visibleTop = taOffsetTop + borderTop;
      const visibleBottom = taOffsetTop + taRect.height - borderBottom;
      const visibleInViewport = y + caretHeight >= visibleTop - 2 && y <= visibleBottom + 2;
      setInView(visibleInViewport);

      const s = animRef.current;
      s.tx = x;
      s.ty = y;
      s.th = caretHeight;

      if (snap || !s.initialized) {
        s.x = s.tx;
        s.y = s.ty;
        s.h = s.th;
        s.initialized = true;
        stopAnim();
        applyCaretTransform(s.x, s.y, s.h);
      } else if (!rafRef.current) {
        rafRef.current = requestAnimationFrame(stepAnim);
      }
    },
    [applyCaretTransform, smoothCaret, stepAnim, stopAnim],
  );

  const pulseTyping = useCallback(() => {
    setIsTyping(true);
    if (typingTimerRef.current) {
      window.clearTimeout(typingTimerRef.current);
    }
    typingTimerRef.current = window.setTimeout(() => {
      setIsTyping(false);
    }, 420);
  }, []);

  const explicitHeight = style?.height;
  const autoGrowMin = autoGrow?.minHeight;
  const autoGrowMax = autoGrow?.maxHeight;

  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;

    if (explicitHeight !== undefined) {
      ta.style.height = typeof explicitHeight === 'number' ? `${explicitHeight}px` : explicitHeight;
      if (focusedRef.current && !isComposingRef.current) measureCaret(true);
      return;
    }

    if (autoGrowMin !== undefined || autoGrowMax !== undefined) {
      const minH = autoGrowMin ?? 68;
      const maxH = autoGrowMax ?? 280;
      const prevScrollTop = ta.scrollTop;
      ta.style.height = '0px';
      const next = Math.max(minH, Math.min(ta.scrollHeight, maxH));
      ta.style.height = `${next}px`;
      ta.scrollTop = prevScrollTop;
      if (focusedRef.current && !isComposingRef.current) measureCaret(true);
    }
  }, [value, explicitHeight, autoGrowMin, autoGrowMax, focused, isComposing, measureCaret]);

  useLayoutEffect(() => {
    if (focused && !isComposing) {
      measureCaret(false);
    }
  }, [value, focused, isComposing, smoothCaret, measureCaret]);

  // Keep caret locked during keyboard shortcuts, IME commits, font loads, and programmatic moves
  useEffect(() => {
    if (!focused || !smoothCaret) return;
    const handleSelectionChange = () => {
      const ta = textareaRef.current;
      if (!ta || document.activeElement !== ta || isComposingRef.current) return;
      measureCaret(false);
    };
    document.addEventListener('selectionchange', handleSelectionChange);

    let cancelled = false;
    if (typeof document.fonts !== 'undefined' && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (!cancelled && focusedRef.current && !isComposingRef.current) {
          measureCaret(true);
        }
      });
    }

    return () => {
      cancelled = true;
      document.removeEventListener('selectionchange', handleSelectionChange);
    };
  }, [focused, smoothCaret, measureCaret]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (focusedRef.current && !isComposingRef.current) measureCaret(true);
    });
    ro.observe(ta);
    return () => ro.disconnect();
  }, [measureCaret]);

  useEffect(() => {
    return () => {
      stopAnim();
      if (typingTimerRef.current) window.clearTimeout(typingTimerRef.current);
    };
  }, [stopAnim]);

  const caretColor = accentColor || 'var(--accent)';

  return (
    <div ref={wrapperRef} className="relative w-full">
      {/* Hidden mirror used strictly for exact subpixel caret coordinate measurement */}
      <div
        ref={mirrorRef}
        aria-hidden="true"
        className="pointer-events-none invisible absolute left-0 top-0 -z-10 overflow-hidden"
      />

      {/* Optical Gliding Caret */}
      <span
        ref={caretRef}
        aria-hidden="true"
        className={`pointer-events-none absolute left-0 top-0 z-10 w-[2px] rounded-full transition-opacity duration-100 ${
          showOpticalCaret ? (isTyping ? 'opacity-100' : 'animate-prism-caret opacity-100') : 'opacity-0'
        }`}
        style={{
          background: caretColor,
          boxShadow: `0 0 10px ${caretColor}, 0 0 2px #ffffff`,
          willChange: 'transform',
        }}
      />

      <textarea
        ref={textareaRef}
        rows={rows}
        value={value}
        onChange={(e) => {
          onChange(e.target.value, e.target.selectionStart ?? e.target.value.length);
          if (e.nativeEvent instanceof InputEvent && e.nativeEvent.isComposing) {
            isComposingRef.current = true;
            setIsComposing(true);
            return;
          }
          pulseTyping();
          requestAnimationFrame(() => measureCaret(false));
        }}
        onFocus={() => {
          focusedRef.current = true;
          setFocused(true);
          animRef.current.initialized = false;
          requestAnimationFrame(() => measureCaret(true));
        }}
        onBlur={() => {
          focusedRef.current = false;
          isComposingRef.current = false;
          setFocused(false);
          setIsComposing(false);
          stopAnim();
        }}
        onCompositionStart={() => {
          isComposingRef.current = true;
          setIsComposing(true);
          stopAnim();
        }}
        onCompositionEnd={(e) => {
          isComposingRef.current = false;
          setIsComposing(false);
          onCursorChange?.(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
          // Snap immediately after microtask + next paint so Windows CJK IME commits
          // and autoGrow height/scroll adjustments never leave the caret lagging behind.
          queueMicrotask(() => measureCaret(true));
          requestAnimationFrame(() => measureCaret(true));
        }}
        onSelect={(e) => {
          onCursorChange?.(e.currentTarget.selectionStart ?? 0);
          if (focusedRef.current && !isComposingRef.current) measureCaret(false);
        }}
        onClick={(e) => {
          onCursorChange?.(e.currentTarget.selectionStart ?? 0);
          if (focusedRef.current && !isComposingRef.current) measureCaret(false);
        }}
        onKeyUp={(e) => {
          onCursorChange?.(e.currentTarget.selectionStart ?? 0);
          if (focusedRef.current && !isComposingRef.current && !e.nativeEvent.isComposing) {
            pulseTyping();
            measureCaret(false);
          }
        }}
        onScroll={() => {
          if (focusedRef.current && !isComposingRef.current) measureCaret(true);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || isComposingRef.current) return;
          onKeyDown?.(e);
        }}
        onPaste={onPaste}
        placeholder={placeholder}
        style={{
          ...style,
          caretColor: showOpticalCaret ? 'transparent' : style?.caretColor,
        }}
        className={`block ${className}`}
      />
    </div>
  );
};
