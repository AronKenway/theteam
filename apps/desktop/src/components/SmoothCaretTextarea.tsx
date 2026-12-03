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

const MIRROR_STYLE_PROPS: Array<keyof CSSStyleDeclaration> = [
  'boxSizing',
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'fontVariant',
  'letterSpacing',
  'lineHeight',
  'textTransform',
  'textIndent',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'tabSize',
];

/**
 * Obsidian Prism optical smooth-gliding caret textarea.
 * - Uses a synced invisible mirror div to measure exact selectionStart coordinates.
 * - Glides via damped spring interpolation and stops rAF immediately once settled (0fps idle).
 * - IME-safe: falls back immediately to the native caret during CJK composition or range selection.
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
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mirrorRef = useRef<HTMLDivElement | null>(null);
  const caretRef = useRef<HTMLSpanElement | null>(null);

  const [focused, setFocused] = useState(false);
  const [isComposing, setIsComposing] = useState(false);
  const [hasSelection, setHasSelection] = useState(false);
  const [isTyping, setIsTyping] = useState(false);
  const [inView, setInView] = useState(true);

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

    s.x += dx * 0.38;
    s.y += dy * 0.38;
    s.h += dh * 0.38;
    applyCaretTransform(s.x, s.y, s.h);
    rafRef.current = requestAnimationFrame(stepAnim);
  }, [applyCaretTransform]);

  const measureCaret = useCallback(
    (snap = false) => {
      const ta = textareaRef.current;
      const mirror = mirrorRef.current;
      if (!ta || !mirror) return;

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
      mirror.style.width = `${ta.clientWidth}px`;

      const beforeText = ta.value.slice(0, start);
      mirror.textContent = beforeText;

      const marker = document.createElement('span');
      marker.textContent = '\u200b';
      mirror.appendChild(marker);

      const lineHeight = parseFloat(computed.lineHeight) || parseFloat(computed.fontSize) * 1.45 || 20;
      const caretHeight = Math.max(15, Math.min(lineHeight * 0.92, 24));
      const x = marker.offsetLeft - ta.scrollLeft;
      const y = marker.offsetTop - ta.scrollTop + (lineHeight - caretHeight) * 0.4;

      const visibleInViewport = y + caretHeight >= -2 && y <= ta.clientHeight + 2;
      setInView(visibleInViewport);

      const s = animRef.current;
      s.tx = Math.max(0, x);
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
      if (focused && !isComposing) measureCaret(true);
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
      if (focused && !isComposing) measureCaret(true);
    }
  }, [value, explicitHeight, autoGrowMin, autoGrowMax, focused, isComposing, measureCaret]);

  useLayoutEffect(() => {
    if (focused && !isComposing) {
      measureCaret(false);
    }
  }, [value, focused, isComposing, smoothCaret, measureCaret]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (focused && !isComposing) measureCaret(true);
    });
    ro.observe(ta);
    return () => ro.disconnect();
  }, [focused, isComposing, measureCaret]);

  useEffect(() => {
    return () => {
      stopAnim();
      if (typingTimerRef.current) window.clearTimeout(typingTimerRef.current);
    };
  }, [stopAnim]);

  const caretColor = accentColor || 'var(--accent)';

  return (
    <div className="relative w-full">
      {/* Hidden mirror used strictly for exact caret coordinate measurement */}
      <div
        ref={mirrorRef}
        aria-hidden="true"
        className="pointer-events-none invisible absolute left-0 top-0 -z-10 overflow-hidden whitespace-pre-wrap break-words"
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
          pulseTyping();
          requestAnimationFrame(() => measureCaret(false));
        }}
        onFocus={() => {
          setFocused(true);
          animRef.current.initialized = false;
          requestAnimationFrame(() => measureCaret(true));
        }}
        onBlur={() => {
          setFocused(false);
          stopAnim();
        }}
        onCompositionStart={() => {
          setIsComposing(true);
        }}
        onCompositionEnd={() => {
          setIsComposing(false);
          requestAnimationFrame(() => measureCaret(true));
        }}
        onSelect={(e) => {
          onCursorChange?.(e.currentTarget.selectionStart ?? 0);
          if (focused && !isComposing) measureCaret(false);
        }}
        onClick={(e) => {
          onCursorChange?.(e.currentTarget.selectionStart ?? 0);
          if (focused && !isComposing) measureCaret(false);
        }}
        onKeyUp={(e) => {
          onCursorChange?.(e.currentTarget.selectionStart ?? 0);
          if (focused && !isComposing) {
            pulseTyping();
            measureCaret(false);
          }
        }}
        onScroll={() => {
          if (focused && !isComposing) measureCaret(true);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || isComposing) return;
          onKeyDown?.(e);
        }}
        onPaste={onPaste}
        placeholder={placeholder}
        style={{
          ...style,
          caretColor: showOpticalCaret ? 'transparent' : style?.caretColor,
        }}
        className={className}
      />
    </div>
  );
};
