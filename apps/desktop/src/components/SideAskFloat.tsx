import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, MessageCircleQuestion, Quote, Send, Square, Sparkles, X } from 'lucide-react';
import type { ProviderId } from '@theteam/shared';
import { daemonApi } from '../lib/api';
import { GROUP_MEMBERS, type MemberConfig } from './MemberAvatars';
import { RichMarkdown } from './RichMarkdown';

export interface SideAskTarget {
  selectedText: string;
  sourceProvider?: ProviderId;
}

interface SideAskTurn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  provider?: ProviderId;
  error?: boolean;
}

interface SideAskFloatProps {
  workspaceId: string;
  taskId?: string;
  target: SideAskTarget | null;
  defaultProvider: ProviderId;
  memberConfigs: Record<ProviderId, MemberConfig>;
  includeCodex: boolean;
  onClose: () => void;
}

const QUICK_PROMPTS = ['通俗解释这段', '一步步推导/拆解', '有没有潜在漏洞或反例？'];

export const SideAskFloat: React.FC<SideAskFloatProps> = ({
  workspaceId,
  taskId,
  target,
  defaultProvider,
  memberConfigs,
  includeCodex,
  onClose,
}) => {
  const [provider, setProvider] = useState<ProviderId>(defaultProvider);
  const [turns, setTurns] = useState<SideAskTurn[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [liveStatus, setLiveStatus] = useState<string>('');
  const [quoteExpanded, setQuoteExpanded] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  // Draggable position (starts docked cleanly on the right)
  const [pos, setPos] = useState(() => ({
    x: Math.max(24, window.innerWidth - 460),
    y: Math.max(64, Math.round(window.innerHeight * 0.14)),
  }));
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!dragRef.current) return;
      const dx = e.clientX - dragRef.current.startX;
      const dy = e.clientY - dragRef.current.startY;
      setPos({
        x: Math.max(12, Math.min(window.innerWidth - 360, dragRef.current.origX + dx)),
        y: Math.max(12, Math.min(window.innerHeight - 160, dragRef.current.origY + dy)),
      });
    };
    const onUp = () => {
      dragRef.current = null;
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  // Reset micro-thread when a new text selection is opened
  useEffect(() => {
    if (!target) return;
    abortRef.current?.abort();
    setTurns([]);
    setInput('');
    setStreaming(false);
    setLiveStatus('');
    setQuoteExpanded(false);
    setProvider(defaultProvider);
    window.setTimeout(() => inputRef.current?.focus(), 60);
  }, [target, defaultProvider]);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [turns, streaming]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  if (!target) return null;

  const selectableProviders: ProviderId[] = includeCodex
    ? ['gemini-local', 'claude-vps', 'codex-local']
    : ['gemini-local', 'claude-vps'];

  const handleSend = async (questionOverride?: string) => {
    const q = (questionOverride ?? input).trim();
    if (!q || streaming) return;
    setInput('');
    const historySnapshot = turns
      .filter((t) => !t.error && t.content.trim())
      .map((t) => ({ role: t.role, content: t.content }));

    const userTurn: SideAskTurn = { id: `u-${Date.now()}`, role: 'user', content: q };
    const assistantId = `a-${Date.now() + 1}`;
    const assistantTurn: SideAskTurn = { id: assistantId, role: 'assistant', content: '', provider };

    setTurns((prev) => [...prev, userTurn, assistantTurn]);
    setStreaming(true);
    setLiveStatus(`正在无痕询问 ${GROUP_MEMBERS[provider].shortName}...`);

    const ac = new AbortController();
    abortRef.current = ac;
    const cfg = memberConfigs[provider];

    try {
      await daemonApi.streamSideAsk(
        {
          workspaceId,
          taskId,
          provider,
          model: cfg?.model?.trim() || undefined,
          effort: provider === 'codex-local' ? 'medium' : 'low',
          selectedText: target.selectedText,
          sourceProvider: target.sourceProvider,
          question: q,
          history: historySnapshot,
        },
        {
          signal: ac.signal,
          onStatus: (s) => setLiveStatus(s),
          onDelta: (delta) => {
            setTurns((prev) =>
              prev.map((t) => (t.id === assistantId ? { ...t, content: t.content + delta } : t)),
            );
          },
        },
      );
    } catch (err) {
      if (!ac.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        setTurns((prev) =>
          prev.map((t) =>
            t.id === assistantId ? { ...t, content: t.content || `调用失败：${msg}`, error: true } : t,
          ),
        );
      }
    } finally {
      abortRef.current = null;
      setStreaming(false);
      setLiveStatus('');
    }
  };

  return createPortal(
    <div
      style={{ left: pos.x, top: pos.y, width: 430, maxHeight: '72vh' }}
      className="fixed z-[75] flex flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] shadow-[0_22px_70px_-16px_rgba(0,0,0,0.72)] backdrop-blur-xl"
    >
      {/* Draggable Header */}
      <div
        onMouseDown={(e) => {
          if ((e.target as HTMLElement).closest('button')) return;
          dragRef.current = { startX: e.clientX, startY: e.clientY, origX: pos.x, origY: pos.y };
        }}
        className="flex shrink-0 cursor-move select-none items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/90 px-3.5 py-2.5 text-xs"
      >
        <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
          <MessageCircleQuestion className="h-4 w-4 text-[var(--accent)]" />
          <span>侧边问 · 无痕追问</span>
          <span className="rounded-full bg-[var(--bg-card)] px-1.5 py-0.2 font-mono text-[9px] text-[var(--text-muted)]">
            不污染主对话
          </span>
        </div>
        <button
          type="button"
          onClick={() => {
            abortRef.current?.abort();
            onClose();
          }}
          className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Model Picker Strip + Quoted Excerpt */}
      <div className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/45 px-3.5 py-2.5 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10px] text-[var(--text-muted)]">提问对象</span>
          <div className="flex items-center gap-1">
            {selectableProviders.map((pid) => {
              const m = GROUP_MEMBERS[pid];
              const active = provider === pid;
              return (
                <button
                  key={pid}
                  type="button"
                  onClick={() => setProvider(pid)}
                  className={`rounded-full border px-2 py-0.5 text-[10px] font-medium transition ${
                    active
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                      : 'border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {m.shortName}
                </button>
              );
            })}
          </div>
        </div>

        <button
          type="button"
          onClick={() => setQuoteExpanded((v) => !v)}
          className="flex w-full items-start gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/80 px-2.5 py-2 text-left text-[11px] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
        >
          <Quote className="mt-0.5 h-3 w-3 shrink-0 text-[var(--accent)]" />
          <span className={quoteExpanded ? 'whitespace-pre-wrap break-words' : 'line-clamp-3 break-words'}>
            {target.selectedText}
          </span>
        </button>
      </div>

      {/* Micro-Thread Conversation Body */}
      <div ref={scrollRef} className="min-h-[140px] flex-1 space-y-2.5 overflow-y-auto px-3.5 py-3 text-xs">
        {turns.length === 0 ? (
          <div className="space-y-2 py-2">
            <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
              <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
              <span>选中即问，不会打断正在跑的主线任务：</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {QUICK_PROMPTS.map((qp) => (
                <button
                  key={qp}
                  type="button"
                  onClick={() => void handleSend(qp)}
                  className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                >
                  {qp}
                </button>
              ))}
            </div>
          </div>
        ) : (
          turns.map((turn) => (
            <div
              key={turn.id}
              className={`rounded-xl px-3 py-2 ${
                turn.role === 'user'
                  ? 'ml-8 bg-[var(--accent-soft)] text-[var(--text-primary)]'
                  : turn.error
                    ? 'border border-rose-500/35 bg-rose-500/10 text-rose-300'
                    : 'border border-[var(--border-subtle)] bg-[var(--bg-card)] text-[var(--text-primary)]'
              }`}
            >
              {turn.role === 'assistant' && turn.provider && (
                <div className="mb-1 text-[10px] font-semibold" style={{ color: GROUP_MEMBERS[turn.provider].color }}>
                  {GROUP_MEMBERS[turn.provider].shortName}
                </div>
              )}
              {turn.role === 'user' ? (
                <div className="whitespace-pre-wrap text-[12px]">{turn.content}</div>
              ) : turn.content ? (
                <div className="text-[12.5px] leading-relaxed">
                  <RichMarkdown content={turn.content} workspaceId={workspaceId} />
                </div>
              ) : (
                <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                  <Loader2 className="h-3 w-3 animate-spin text-[var(--accent)]" />
                  <span>{liveStatus || '思考中...'}</span>
                </div>
              )}
            </div>
          ))
        )}
      </div>

      {/* Composer */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleSend();
        }}
        className="flex shrink-0 items-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)]/80 px-3 py-2.5"
      >
        <textarea
          ref={inputRef}
          rows={1}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void handleSend();
            }
          }}
          placeholder="顺手问一句（Enter 发送）..."
          className="max-h-24 flex-1 resize-none rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
        />
        {streaming ? (
          <button
            type="button"
            onClick={() => abortRef.current?.abort()}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-rose-500/40 bg-rose-500/15 text-rose-400 hover:bg-rose-500/25"
            title="停止生成"
          >
            <Square className="h-3.5 w-3.5 fill-current" />
          </button>
        ) : (
          <button
            type="submit"
            disabled={!input.trim()}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-solid)] text-white transition hover:opacity-90 disabled:opacity-40"
            title="发送"
          >
            <Send className="h-3.5 w-3.5" />
          </button>
        )}
      </form>
    </div>,
    document.body,
  );
};
