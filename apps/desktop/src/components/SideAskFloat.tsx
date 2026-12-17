import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  BookOpen,
  Check,
  Loader2,
  MessageCircleQuestion,
  Pin,
  PinOff,
  Quote,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type { ProviderId, SideAskNoteRecord } from '@theteam/shared';
import { daemonApi } from '../lib/api';
import { GROUP_MEMBERS, type MemberConfig } from './MemberAvatars';
import { RichMarkdown } from './RichMarkdown';

export interface SideAskTarget {
  selectedText: string;
  sourceProvider?: ProviderId;
  sourceRunId?: string;
  /** Present when opening an already-pinned margin tip for viewing or follow-up. */
  note?: SideAskNoteRecord;
}

interface SideAskTurn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  provider?: ProviderId;
  error?: boolean;
  retryQuestion?: string;
}

interface SideAskFloatProps {
  workspaceId: string;
  taskId?: string;
  target: SideAskTarget | null;
  defaultProvider: ProviderId;
  memberConfigs: Record<ProviderId, MemberConfig>;
  includeCodex: boolean;
  onNoteSaved?: (note: SideAskNoteRecord) => void;
  onNoteDeleted?: (noteId: string) => void;
  onClose: () => void;
}

const QUICK_PROMPTS = ['通俗解释这段', '一步步推导/拆解', '结合前文说明原因', '有没有潜在漏洞或反例？'];

export const SideAskFloat: React.FC<SideAskFloatProps> = ({
  workspaceId,
  taskId,
  target,
  defaultProvider,
  memberConfigs,
  includeCodex,
  onNoteSaved,
  onNoteDeleted,
  onClose,
}) => {
  const [provider, setProvider] = useState<ProviderId>(defaultProvider);
  const [includeMainContext, setIncludeMainContext] = useState(true);
  const [turns, setTurns] = useState<SideAskTurn[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [streamingTurnId, setStreamingTurnId] = useState<string | null>(null);
  const [liveStatus, setLiveStatus] = useState<string>('');
  const [quoteExpanded, setQuoteExpanded] = useState(false);
  const [pinnedNoteId, setPinnedNoteId] = useState<string | null>(null);
  const [pinBusy, setPinBusy] = useState(false);
  const [pinNotice, setPinNotice] = useState<string | null>(null);
  const [viewport, setViewport] = useState(() => ({
    w: typeof window !== 'undefined' ? window.innerWidth : 1280,
    h: typeof window !== 'undefined' ? window.innerHeight : 800,
  }));

  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const prevTargetRef = useRef<SideAskTarget | null>(null);
  const prevTaskIdRef = useRef<string | undefined>(taskId);
  const pinnedNoteIdRef = useRef<string | null>(null);
  pinnedNoteIdRef.current = pinnedNoteId;
  const turnsRef = useRef<SideAskTurn[]>(turns);
  turnsRef.current = turns;

  // Draggable position (starts docked cleanly on the right)
  const [pos, setPos] = useState(() => ({
    x: Math.max(16, (typeof window !== 'undefined' ? window.innerWidth : 1280) - 460),
    y: Math.max(56, Math.round((typeof window !== 'undefined' ? window.innerHeight : 800) * 0.1)),
  }));
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

  useEffect(() => {
    const onResize = () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      setViewport({ w, h });
      setPos((cur) => ({
        x: Math.max(12, Math.min(w - Math.min(440, w - 24) - 12, cur.x)),
        y: Math.max(12, Math.min(Math.max(12, h - 300), cur.y)),
      }));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!dragRef.current) return;
      const dx = e.clientX - dragRef.current.startX;
      const dy = e.clientY - dragRef.current.startY;
      const cardW = Math.min(440, window.innerWidth - 24);
      setPos({
        x: Math.max(12, Math.min(window.innerWidth - cardW - 12, dragRef.current.origX + dx)),
        y: Math.max(12, Math.min(Math.max(12, window.innerHeight - 300), dragRef.current.origY + dy)),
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

  // Reset or hydrate micro-thread when freshly opened, switching pinned note, or switching main conversation;
  // selecting another snippet while an unpinned thread is already open updates the quote without wiping ongoing follow-ups.
  useEffect(() => {
    const prevTarget = prevTargetRef.current;
    const wasClosed = prevTarget === null;
    const taskChanged = prevTaskIdRef.current !== taskId;
    const incomingNote = target?.note ?? null;
    const prevNoteId = prevTarget?.note?.id ?? null;
    const switchedNote = incomingNote?.id !== prevNoteId;
    prevTargetRef.current = target;
    prevTaskIdRef.current = taskId;

    if (!target) {
      abortRef.current?.abort();
      setStreaming(false);
      setStreamingTurnId(null);
      setLiveStatus('');
      setPinnedNoteId(null);
      setPinNotice(null);
      return;
    }

    if (incomingNote) {
      abortRef.current?.abort();
      setTurns(
        incomingNote.turns.map((t) => ({
          id: t.id,
          role: t.role,
          content: t.content,
          provider: t.provider,
        })),
      );
      setInput('');
      setStreaming(false);
      setStreamingTurnId(null);
      setLiveStatus('');
      setQuoteExpanded(false);
      setProvider(incomingNote.provider || defaultProvider);
      setPinnedNoteId(incomingNote.id);
      setPinNotice(null);
    } else if (wasClosed || taskChanged || switchedNote) {
      abortRef.current?.abort();
      setTurns([]);
      setInput('');
      setStreaming(false);
      setStreamingTurnId(null);
      setLiveStatus('');
      setQuoteExpanded(false);
      setProvider(defaultProvider);
      setPinnedNoteId(null);
      setPinNotice(null);
    } else {
      setQuoteExpanded(false);
    }
    window.setTimeout(() => inputRef.current?.focus(), 60);
  }, [target, taskId, defaultProvider]);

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

  const persistPinnedNote = async (nextTurns: SideAskTurn[], explicitPin = false) => {
    if (!taskId || !target.sourceRunId) return;
    const cleanTurns = nextTurns
      .filter((t) => !t.error && t.content.trim())
      .map((t) => ({
        id: t.id,
        role: t.role,
        content: t.content,
        ...(t.provider ? { provider: t.provider } : {}),
      }));
    if (cleanTurns.length === 0) return;
    if (!explicitPin && !pinnedNoteIdRef.current) return;

    setPinBusy(true);
    try {
      const res = await daemonApi.saveSideAskNote({
        id: pinnedNoteIdRef.current ?? undefined,
        workspaceId,
        taskId,
        runId: target.sourceRunId,
        selectedText: target.selectedText,
        sourceProvider: target.sourceProvider,
        provider,
        turns: cleanTurns,
      });
      setPinnedNoteId(res.note.id);
      onNoteSaved?.(res.note);
      if (explicitPin) {
        setPinNotice('已钉为原文批注，后续追问将自动同步保存');
        window.setTimeout(() => setPinNotice((cur) => (cur?.startsWith('已钉为') ? null : cur)), 2600);
      }
    } catch (err) {
      if (explicitPin) {
        setPinNotice(`保存失败：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      setPinBusy(false);
    }
  };

  const handleUnpinNote = async () => {
    const idToDelete = pinnedNoteIdRef.current;
    if (!idToDelete) return;
    setPinBusy(true);
    try {
      await daemonApi.deleteSideAskNote(idToDelete);
      setPinnedNoteId(null);
      onNoteDeleted?.(idToDelete);
      setPinNotice('已取消钉选并从原文移除');
      window.setTimeout(() => setPinNotice((cur) => (cur?.startsWith('已取消') ? null : cur)), 2200);
    } finally {
      setPinBusy(false);
    }
  };

  const handleClearThread = () => {
    abortRef.current?.abort();
    setTurns([]);
    setStreaming(false);
    setStreamingTurnId(null);
    setLiveStatus('');
    window.setTimeout(() => inputRef.current?.focus(), 40);
  };

  const handleSend = async (questionOverride?: string, options?: { replaceErrorTurnId?: string }) => {
    const q = (questionOverride ?? input).trim();
    if (!q || streaming) return;
    if (!questionOverride) setInput('');

    const baseTurns = options?.replaceErrorTurnId
      ? turns.filter((t) => t.id !== options.replaceErrorTurnId)
      : turns;

    const historySnapshot = baseTurns
      .filter((t) => !t.error && t.content.trim())
      .map((t) => ({ role: t.role, content: t.content }));

    const assistantId = `a-${Date.now() + 1}`;
    const assistantTurn: SideAskTurn = {
      id: assistantId,
      role: 'assistant',
      content: '',
      provider,
      retryQuestion: q,
    };

    if (options?.replaceErrorTurnId) {
      setTurns([...baseTurns, assistantTurn]);
    } else {
      const userTurn: SideAskTurn = { id: `u-${Date.now()}`, role: 'user', content: q };
      setTurns([...baseTurns, userTurn, assistantTurn]);
    }

    setStreaming(true);
    setStreamingTurnId(assistantId);
    setLiveStatus(`正在无痕询问 ${GROUP_MEMBERS[provider].shortName}...`);

    const ac = new AbortController();
    abortRef.current = ac;
    const cfg = memberConfigs[provider];
    let receivedAny = false;

    try {
      const fullText = await daemonApi.streamSideAsk(
        {
          workspaceId,
          taskId,
          provider,
          model: cfg?.model?.trim() || undefined,
          effort: provider === 'codex-local' ? 'medium' : 'low',
          selectedText: target.selectedText,
          sourceProvider: target.sourceProvider,
          sourceRunId: target.sourceRunId,
          includeMainContext,
          question: q,
          history: historySnapshot,
        },
        {
          signal: ac.signal,
          onStatus: (s) => setLiveStatus(s),
          onDelta: (delta) => {
            receivedAny = true;
            setTurns((prev) =>
              prev.map((t) => (t.id === assistantId ? { ...t, content: t.content + delta } : t)),
            );
          },
        },
      );

      if (!receivedAny && fullText.trim()) {
        receivedAny = true;
        setTurns((prev) =>
          prev.map((t) => (t.id === assistantId ? { ...t, content: fullText.trim() } : t)),
        );
      }

      if (!receivedAny && !ac.signal.aborted) {
        setTurns((prev) =>
          prev.map((t) =>
            t.id === assistantId
              ? {
                  ...t,
                  content: `${GROUP_MEMBERS[provider].shortName} 未返回正文内容，可点击下方重试或切换其他成员。`,
                  error: true,
                  retryQuestion: q,
                }
              : t,
          ),
        );
      } else if (receivedAny && pinnedNoteIdRef.current) {
        // Already pinned to original message: seamlessly auto-save follow-up answers!
        const finalAnswerText =
          turnsRef.current.find((t) => t.id === assistantId)?.content || fullText.trim();
        const syncedTurns = turnsRef.current.map((t) =>
          t.id === assistantId ? { ...t, content: finalAnswerText } : t,
        );
        void persistPinnedNote(syncedTurns, false);
      }
    } catch (err) {
      if (!ac.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        setTurns((prev) =>
          prev.map((t) =>
            t.id === assistantId
              ? {
                  ...t,
                  content: t.content || `调用失败：${msg}`,
                  error: true,
                  retryQuestion: q,
                }
              : t,
          ),
        );
      } else {
        setTurns((prev) =>
          prev.map((t) =>
            t.id === assistantId && !t.content
              ? { ...t, content: '已停止生成', error: true, retryQuestion: q }
              : t,
          ),
        );
      }
    } finally {
      abortRef.current = null;
      setStreaming(false);
      setStreamingTurnId(null);
      setLiveStatus('');
      window.setTimeout(() => inputRef.current?.focus(), 40);
    }
  };

  const cardWidth = Math.min(440, Math.max(300, viewport.w - 24));
  const safeTop = Math.max(12, Math.min(pos.y, Math.max(12, viewport.h - 300)));
  const safeMaxHeight = Math.max(260, Math.min(Math.round(viewport.h * 0.78), viewport.h - safeTop - 16));

  return createPortal(
    <div
      style={{ left: pos.x, top: safeTop, width: cardWidth, maxHeight: safeMaxHeight }}
      className="fixed z-[75] flex flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] shadow-[0_22px_70px_-16px_rgba(0,0,0,0.72)] backdrop-blur-xl"
    >
      {/* Draggable Header */}
      <div
        onMouseDown={(e) => {
          if ((e.target as HTMLElement).closest('button')) return;
          dragRef.current = { startX: e.clientX, startY: e.clientY, origX: pos.x, origY: safeTop };
        }}
        className="flex shrink-0 cursor-move select-none items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/90 px-3.5 py-2.5 text-xs"
      >
        <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
          <MessageCircleQuestion className="h-4 w-4 text-[var(--accent)]" />
          <span>{pinnedNoteId ? '原文批注 · 侧边问' : '侧边问 · 无痕追问'}</span>
          {pinnedNoteId ? (
            <span className="inline-flex items-center gap-0.5 rounded-full border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.2 font-mono text-[9px] text-amber-400">
              <Pin className="h-2.5 w-2.5" />
              已钉在原文
            </span>
          ) : (
            <span className="rounded-full bg-[var(--bg-card)] px-1.5 py-0.2 font-mono text-[9px] text-[var(--text-muted)]">
              不污染主对话
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          {taskId && target.sourceRunId && turns.some((t) => t.role === 'assistant' && !t.error && t.content.trim()) && (
            pinnedNoteId ? (
              <button
                type="button"
                disabled={pinBusy || streaming}
                onClick={() => void handleUnpinNote()}
                title="取消钉选并从原文批注中移除"
                className="inline-flex items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/12 px-2 py-1 text-[10px] font-medium text-amber-300 transition hover:border-rose-500/40 hover:bg-rose-500/15 hover:text-rose-300 disabled:opacity-50"
              >
                <PinOff className="h-3 w-3" />
                <span>取消钉选</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={pinBusy || streaming}
                onClick={() => void persistPinnedNote(turns, true)}
                title="把这条侧边问钉成原文常驻批注（关闭不丢失，左侧导航可快跳）"
                className="inline-flex items-center gap-1 rounded-lg border border-amber-500/45 bg-amber-500/15 px-2 py-1 text-[10px] font-semibold text-amber-300 transition hover:bg-amber-500/25 disabled:opacity-50"
              >
                {pinBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Pin className="h-3 w-3" />}
                <span>钉为原文批注</span>
              </button>
            )
          )}
          {turns.length > 0 && !pinnedNoteId && (
            <button
              type="button"
              onClick={handleClearThread}
              title="清空当前侧边问记录"
              className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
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
      </div>

      {/* Model Picker + Context Toggle + Quoted Excerpt */}
      <div className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/45 px-3.5 py-2.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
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
          {taskId && (
            <button
              type="button"
              onClick={() => setIncludeMainContext((v) => !v)}
              title="开启后，侧边问会只读携带主对话最近几轮、原回复上下文与 Spec/Memory（不写入主对话、不破坏主线缓存）"
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] transition ${
                includeMainContext
                  ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-300'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-card)] text-[var(--text-muted)]'
              }`}
            >
              <BookOpen className="h-2.5 w-2.5" />
              <span>{includeMainContext ? '主对话上下文 ON' : '仅划词片段'}</span>
            </button>
          )}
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

        {pinNotice && (
          <div className="flex items-center gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 text-[10.5px] text-amber-300">
            <Check className="h-3 w-3 shrink-0" />
            <span>{pinNotice}</span>
          </div>
        )}
      </div>

      {/* Micro-Thread Conversation Body */}
      <div ref={scrollRef} className="min-h-[120px] flex-1 space-y-2.5 overflow-y-auto px-3.5 py-3 text-xs">
        {turns.length === 0 ? (
          <div className="space-y-2 py-2">
            <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
              <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
              <span>选中即问，已自动理解主对话上下文，支持连续追问：</span>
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
          turns.map((turn) => {
            const isActivelyStreaming = streaming && streamingTurnId === turn.id;
            return (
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
                  <div className="space-y-2">
                    <div className="text-[12.5px] leading-relaxed">
                      <RichMarkdown content={turn.content} workspaceId={workspaceId} />
                    </div>
                    {turn.error && turn.retryQuestion && !streaming && (
                      <div className="flex items-center gap-2 pt-0.5">
                        <button
                          type="button"
                          onClick={() =>
                            void handleSend(turn.retryQuestion, { replaceErrorTurnId: turn.id })
                          }
                          className="inline-flex items-center gap-1 rounded-lg border border-rose-400/40 bg-rose-500/15 px-2 py-0.5 text-[10px] font-medium text-rose-200 hover:bg-rose-500/25"
                        >
                          <RotateCcw className="h-3 w-3" />
                          <span>用 {GROUP_MEMBERS[provider].shortName} 重试</span>
                        </button>
                      </div>
                    )}
                  </div>
                ) : isActivelyStreaming ? (
                  <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                    <Loader2 className="h-3 w-3 animate-spin text-[var(--accent)]" />
                    <span>{liveStatus || '思考中...'}</span>
                  </div>
                ) : (
                  <div className="text-[11px] text-[var(--text-muted)]">未收到回复</div>
                )}
              </div>
            );
          })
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
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void handleSend();
            }
          }}
          placeholder={
            turns.length > 0
              ? '继续追问（保留上文与主对话上下文，Enter 发送）...'
              : '顺手问一句（Enter 发送，Shift+Enter 换行）...'
          }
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
