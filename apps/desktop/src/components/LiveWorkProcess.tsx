import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, CheckCircle2, ChevronDown, ChevronRight, HelpCircle, Loader2, Wrench } from 'lucide-react';
import type { InteractiveQuestionRequest, InteractiveQuestionResolution } from '@theteam/shared';
import { describeToolAction } from '../lib/liveActivity';
import type { ToolCallView } from './TimelinePanel';

interface LiveWorkProcessProps {
  thinking: string;
  tools: ToolCallView[];
  questions?: Array<{ request: InteractiveQuestionRequest; resolution?: InteractiveQuestionResolution }>;
  liveStatus?: string;
  isRunning: boolean;
  startedAt: string;
  finishedAt?: string;
  accentColor: string;
}

function formatDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m ${rem}s`;
}

const SUBAGENT_TOOL_NAMES = new Set([
  'agent',
  'task',
  'invoke_subagent',
  'define_subagent',
  'run_workflow',
  'spawn_agent',
  'send_input',
  'wait_agent',
  'collab_agent',
  'collab_agent_tool_call',
  'collabagenttoolcall',
  'subagent',
]);

function groupToolName(rawName: string): string {
  if (rawName.startsWith('workspace_')) return 'workspace';
  if (rawName.startsWith('literature_')) return 'literature';
  if (SUBAGENT_TOOL_NAMES.has(rawName.toLowerCase())) return 'subagent';
  if (rawName.startsWith('mcp__')) {
    const parts = rawName.split('__');
    return parts[1] || 'mcp';
  }
  return rawName;
}

function formatGroupLabel(groupKey: string, count: number): string {
  if (groupKey === 'workspace') return `Used workspace tools ${count} ${count === 1 ? 'time' : 'times'}`;
  if (groupKey === 'literature') return `Searched academic literature ${count} ${count === 1 ? 'time' : 'times'}`;
  if (groupKey === 'subagent') return `Ran internal subagents ${count} ${count === 1 ? 'time' : 'times'}`;
  if (groupKey === 'peer_consult') return `Consulted peer models ${count} ${count === 1 ? 'time' : 'times'}`;
  return `Used ${groupKey} ${count} ${count === 1 ? 'time' : 'times'}`;
}

/**
 * Dynamic "Thinking and working..." vertical-rail component modeled on Claude & Antigravity:
 * - Auto-expanded while streaming with a live 1s elapsed timer, scrolling thought stream,
 *   and grouped collapsible tool calls.
 * - Cleanly auto-collapses into a compact summary once the turn finishes.
 */
export const LiveWorkProcess: React.FC<LiveWorkProcessProps> = ({
  thinking,
  tools,
  questions = [],
  liveStatus,
  isRunning,
  startedAt,
  finishedAt,
  accentColor,
}) => {
  const [expanded, setExpanded] = useState<boolean>(isRunning);
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const [openToolId, setOpenToolId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const thoughtBoxRef = useRef<HTMLDivElement | null>(null);
  const prevRunningRef = useRef<boolean>(isRunning);

  // Auto-expand when entering running state; auto-collapse cleanly when turn finishes
  useEffect(() => {
    if (isRunning && !prevRunningRef.current) {
      setExpanded(true);
    } else if (!isRunning && prevRunningRef.current) {
      setExpanded(false);
    }
    prevRunningRef.current = isRunning;
  }, [isRunning]);

  // Live 1s elapsed timer ONLY while running (0 CPU when finished!)
  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isRunning]);

  // Auto-scroll live thought preview to newest line
  useEffect(() => {
    if (isRunning && expanded && thoughtBoxRef.current) {
      thoughtBoxRef.current.scrollTop = thoughtBoxRef.current.scrollHeight;
    }
  }, [thinking, isRunning, expanded]);

  const elapsedSec = useMemo(() => {
    const startMs = Date.parse(startedAt);
    if (!Number.isFinite(startMs)) return 0;
    const endMs = !isRunning && finishedAt ? Date.parse(finishedAt) : nowMs;
    if (!Number.isFinite(endMs)) return 0;
    return Math.max(0, Math.floor((endMs - startMs) / 1000));
  }, [startedAt, finishedAt, isRunning, nowMs]);

  // Group consecutive / same-category tool calls cleanly (e.g. "Used workspace tools 5 times")
  const toolGroups = useMemo(() => {
    const groups: Array<{ key: string; id: string; items: ToolCallView[] }> = [];
    for (const t of tools) {
      const key = groupToolName(t.toolName);
      const last = groups[groups.length - 1];
      if (last && last.key === key) {
        last.items.push(t);
      } else {
        groups.push({ key, id: `${key}-${groups.length}`, items: [t] });
      }
    }
    return groups;
  }, [tools]);

  const activeTool = tools.find((t) => !t.finished);
  const pendingQuestion = isRunning ? questions.find((q) => !q.resolution) : undefined;
  const answeredQuestions = useMemo(() => questions.filter((q) => Boolean(q.resolution)), [questions]);
  const hasContent = Boolean(
    thinking.trim() || tools.length > 0 || questions.length > 0 || liveStatus || isRunning,
  );
  if (!hasContent) return null;

  const liveActivityText = pendingQuestion
    ? `等待你拍板：${pendingQuestion.request.title || pendingQuestion.request.questions[0]?.question || '请在下方浮层确认'}`
    : activeTool
      ? describeToolAction(activeTool)
      : liveStatus
        ? liveStatus
        : thinking.trim()
          ? '深度思考中...'
          : '正在准备执行...';

  const finishedToolCount = tools.filter((t) => t.finished).length;
  const summaryParts: string[] = [];
  if (isRunning) {
    if (pendingQuestion) {
      summaryParts.push('思考暂停 · 等待你在下方选择');
    } else if (expanded) {
      summaryParts.push(
        tools.length > 0 ? `正在执行 · 工具调用 ${finishedToolCount}/${tools.length}` : '实时工作进程',
      );
    } else {
      summaryParts.push(liveActivityText);
    }
  } else {
    summaryParts.push(elapsedSec > 0 ? `Thought & worked for ${formatDuration(elapsedSec)}` : 'Completed work process');
    if (tools.length > 0) {
      summaryParts.push(`Used ${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}`);
    }
    if (answeredQuestions.length > 0) {
      summaryParts.push(`Confirmed ${answeredQuestions.length} ${answeredQuestions.length === 1 ? 'choice' : 'choices'}`);
    }
  }

  return (
    <div className="space-y-1.5 text-xs">
      {/* Collapsible Header Line */}
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="group flex w-full items-center justify-between gap-2 rounded-lg py-0.5 text-left text-[11px] text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
      >
          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          )}
          {isRunning ? (
            <span
              className="h-2 w-2 shrink-0 animate-pulse rounded-full"
              style={{
                background: pendingQuestion ? '#5CC6FC' : accentColor,
                boxShadow: `0 0 8px ${pendingQuestion ? '#5CC6FC' : accentColor}`,
              }}
            />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400/80" />
          )}
          <span className="truncate">{summaryParts.join(' · ')}</span>
        </span>
        {isRunning && (
          <span className="font-mono text-[10px] text-[var(--text-muted)]">
            {formatDuration(elapsedSec)}
          </span>
        )}
      </button>

      {/* Vertical Rail Process Details */}
      {expanded && (
        <div className="ml-1.5 space-y-2.5 border-l-2 border-[var(--border-strong)] pl-3.5 pt-0.5">
          {/* Grouped Tool Calls */}
          {toolGroups.map((grp) => {
            const grpOpen = Boolean(openGroups[grp.id]);
            const activeInGrp = isRunning ? grp.items.find((i) => !i.finished) : undefined;
            const runningInGrp = Boolean(activeInGrp);
            const allOk = grp.items.every((i) => i.finished && i.ok !== false);
            return (
              <div key={grp.id} className="space-y-1">
                <button
                  type="button"
                  onClick={() => setOpenGroups((prev) => ({ ...prev, [grp.id]: !grpOpen }))}
                  className="inline-flex max-w-full items-center gap-1.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  {grpOpen ? (
                    <ChevronDown className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                  ) : (
                    <ChevronRight className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                  )}
                  <Wrench className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                  <span className="shrink-0">{formatGroupLabel(grp.key, grp.items.length)}</span>
                  {activeInGrp && !grpOpen && (
                    <span className="truncate text-[10px] text-[var(--text-muted)]">
                      · {describeToolAction(activeInGrp)}
                    </span>
                  )}
                  {runningInGrp ? (
                    <Loader2 className="h-3 w-3 animate-spin text-[var(--accent)]" />
                  ) : allOk ? (
                    <span className="font-mono text-[9px] text-emerald-400/80">OK</span>
                  ) : !isRunning ? (
                    <span className="font-mono text-[9px] text-amber-400/80">INTERRUPTED</span>
                  ) : null}
                </button>

                {grpOpen && (
                  <div className="ml-3 space-y-1.5">
                    {grp.items.map((tool) => {
                      const detailOpen = openToolId === tool.callId;
                      return (
                        <div
                          key={tool.callId}
                          className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70"
                        >
                          <button
                            type="button"
                            onClick={() => setOpenToolId(detailOpen ? null : tool.callId)}
                            className="flex w-full items-center justify-between gap-2 px-2.5 py-1 text-left"
                          >
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="font-mono text-[10px] font-semibold text-[var(--text-primary)]">
                                {tool.toolName}
                              </span>
                              <span className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                                {tool.inputSummary}
                              </span>
                            </div>
                            <span className="shrink-0 font-mono text-[10px]">
                              {!tool.finished ? (
                                isRunning ? (
                                  <Loader2 className="h-3 w-3 animate-spin text-[var(--accent)]" />
                                ) : (
                                  <span className="text-amber-400">INT</span>
                                )
                              ) : (
                                <span className={tool.ok ? 'text-emerald-400' : 'text-rose-400'}>
                                  {tool.ok ? `${tool.durationMs ?? 0}ms` : 'ERR'}
                                </span>
                              )}
                            </span>
                          </button>
                          {detailOpen && (
                            <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-code)] p-2 font-mono text-[10px] text-[#D7DFEE]">
                              {tool.inputSummary && (
                                <pre className="overflow-x-auto whitespace-pre-wrap">{tool.inputSummary}</pre>
                              )}
                              {tool.outputSummary && (
                                <pre className="mt-1.5 max-h-36 overflow-auto whitespace-pre-wrap border-t border-white/10 pt-1.5 text-[#A5B4CC]">
                                  {tool.outputSummary}
                                </pre>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}

          {/* Stealth Mid-Turn Confirmed Choice Audit (quietly tucked inside work process rail, never cluttering main prose) */}
          {answeredQuestions.length > 0 && (
            <div className="space-y-1">
              {answeredQuestions.map(({ request, resolution }) => {
                if (!resolution) return null;
                const summary = resolution.cancelled
                  ? '已跳过'
                  : resolution.answers
                      .map((a) => {
                        const vals = [...a.selectedOptions, ...(a.otherText ? [`其他：${a.otherText}`] : [])];
                        return vals.join('；');
                      })
                      .filter(Boolean)
                      .join(' | ');
                return (
                  <div
                    key={request.questionId}
                    className="flex flex-wrap items-baseline gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/45 px-2.5 py-1.5 text-[11px]"
                  >
                    {resolution.cancelled ? (
                      <HelpCircle className="h-3 w-3 shrink-0 self-center text-[var(--text-muted)]" />
                    ) : (
                      <Check className="h-3 w-3 shrink-0 self-center text-emerald-400" />
                    )}
                    <span className="shrink-0 font-medium text-[var(--text-secondary)]">
                      {request.title || request.questions[0]?.question || '已确认选择'}：
                    </span>
                    <span className="min-w-0 text-[var(--text-primary)]">{summary || '已确认'}</span>
                  </div>
                );
              })}
            </div>
          )}

          {/* Streaming Thought / Reasoning Stream */}
          {thinking.trim() && (
            <div
              ref={thoughtBoxRef}
              className="max-h-56 overflow-y-auto rounded-lg bg-[var(--bg-canvas)]/45 px-2.5 py-2 text-[12px] leading-relaxed text-[var(--text-secondary)]"
            >
              <pre className="whitespace-pre-wrap font-sans opacity-90">{thinking}</pre>
            </div>
          )}

          {/* Bottom Live Activity Status Line with Ticking Timer */}
          {isRunning && (
            <div className="flex min-w-0 items-center gap-2 pt-0.5 text-[11px] text-[var(--text-secondary)]">
              <span
                className="h-2 w-2 shrink-0 animate-pulse rounded-full"
                style={{
                  background: pendingQuestion ? '#5CC6FC' : accentColor,
                  boxShadow: `0 0 8px ${pendingQuestion ? '#5CC6FC' : accentColor}`,
                }}
              />
              <span
                className={`min-w-0 truncate font-medium ${
                  pendingQuestion ? 'text-[#7AD3FF]' : 'text-[var(--text-primary)]'
                }`}
              >
                {liveActivityText}
              </span>
              <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                {formatDuration(elapsedSec)}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
