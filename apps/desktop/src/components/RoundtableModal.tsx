import React, { useEffect, useState } from 'react';
import { CheckSquare, MessagesSquare, Square, X } from 'lucide-react';
import type { ProviderHealth, ProviderId } from '@theteam/shared';

interface RoundtableModalProps {
  open: boolean;
  initialTopic: string;
  health: ProviderHealth[];
  onClose: () => void;
  onStart: (params: {
    topic: string;
    participants: ProviderId[];
    moderator: ProviderId;
    debateRounds: number;
    includeGitDiff: boolean;
  }) => Promise<void>;
}

const ALL_PROVIDERS: Array<{ id: ProviderId; label: string; desc: string }> = [
  { id: 'claude-vps', label: 'Claude · VPS', desc: '深度架构与编码主力' },
  { id: 'gemini-local', label: 'Antigravity · 本地', desc: '全局视野与方案评审' },
  { id: 'codex-local', label: 'Codex · 本地', desc: '代码实现与边界挑刺' },
];

export const RoundtableModal: React.FC<RoundtableModalProps> = ({
  open,
  initialTopic,
  health,
  onClose,
  onStart,
}) => {
  const [topic, setTopic] = useState(initialTopic);
  const [participants, setParticipants] = useState<ProviderId[]>(['claude-vps', 'gemini-local']);
  const [moderator, setModerator] = useState<ProviderId>('claude-vps');
  const [debateRounds, setDebateRounds] = useState<number>(2);
  const [includeGitDiff, setIncludeGitDiff] = useState<boolean>(true);
  const [launching, setLaunching] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTopic(initialTopic);
    const available = ALL_PROVIDERS.map((p) => p.id).filter(
      (id) => health.find((h) => h.provider === id)?.available,
    );
    if (available.length >= 2) {
      setParticipants(available);
      setModerator(available.includes('claude-vps') ? 'claude-vps' : available[0]);
    }
  }, [open, initialTopic, health]);

  if (!open) return null;

  const toggleParticipant = (id: ProviderId) => {
    setParticipants((prev) => {
      const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
      if (next.length > 0 && !next.includes(moderator)) {
        setModerator(next[0]);
      }
      return next;
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!topic.trim() || participants.length === 0 || launching) return;
    setLaunching(true);
    try {
      await onStart({
        topic: topic.trim(),
        participants,
        moderator,
        debateRounds,
        includeGitDiff,
      });
      onClose();
    } finally {
      setLaunching(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs">
      <form
        onSubmit={handleSubmit}
        className="prism-popover animate-prism-pop w-full max-w-xl overflow-hidden rounded-2xl text-[var(--text-primary)]"
      >
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <MessagesSquare className="h-5 w-5 text-[#9B72CB]" />
            <div>
              <h2 className="text-sm font-semibold">发起多模型圆桌协商（Roundtable）</h2>
              <p className="text-[11px] text-[var(--text-secondary)]">
                背靠背独立提案 → 交叉质询反驳 → 主持人收敛共识并归档至 Handoff
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-5 text-xs">
          <label className="block">
            <span className="mb-1.5 block font-semibold">讨论议题 / 决策问题</span>
            <textarea
              rows={3}
              required
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              placeholder="例如：帮我评审当前模块的架构设计与并发边界..."
              className="w-full resize-none rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] p-3 leading-relaxed outline-none focus:border-[var(--accent)]"
            />
          </label>

          <div>
            <span className="mb-1.5 block font-semibold">参与圆桌的模型</span>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {ALL_PROVIDERS.map((p) => {
                const selected = participants.includes(p.id);
                const avail = health.find((h) => h.provider === p.id)?.available;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => toggleParticipant(p.id)}
                    className={`flex flex-col items-start rounded-xl border p-3 text-left transition ${
                      selected
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-card)] hover:border-[var(--border-strong)]'
                    }`}
                  >
                    <div className="flex w-full items-center justify-between">
                      <span className="font-semibold">{p.label}</span>
                      {selected ? (
                        <CheckSquare className="h-4 w-4 text-[var(--accent)]" />
                      ) : (
                        <Square className="h-4 w-4 text-[var(--text-muted)]" />
                      )}
                    </div>
                    <span className="mt-1 text-[10px] text-[var(--text-secondary)]">{p.desc}</span>
                    <span className="mt-1.5 inline-flex items-center gap-1 text-[10px] text-[var(--text-muted)]">
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${avail ? 'bg-emerald-400' : 'bg-amber-400'}`}
                      />
                      {avail ? '在线可用' : '待检查'}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className="mb-1 block font-semibold">协商轮数</span>
              <select
                value={debateRounds}
                onChange={(e) => setDebateRounds(Number(e.target.value))}
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-2 outline-none focus:border-[var(--accent)]"
              >
                <option value={1}>1 轮（背靠背提案 → 综合拍板）</option>
                <option value={2}>2 轮（独立提案 → 互相质询 → 综合拍板）</option>
                <option value={3}>3 轮（独立提案 → 两轮深度辩论 → 拍板）</option>
              </select>
            </label>

            <label className="block">
              <span className="mb-1 block font-semibold">最终收敛主持人</span>
              <select
                value={moderator}
                onChange={(e) => setModerator(e.target.value as ProviderId)}
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-2 outline-none focus:border-[var(--accent)]"
              >
                {ALL_PROVIDERS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-[var(--text-secondary)]">
            <input
              type="checkbox"
              checked={includeGitDiff}
              onChange={(e) => setIncludeGitDiff(e.target.checked)}
              className="accent-[#9B72CB]"
            />
            <span>自动附带当前工作区 Working Tree Git Diff</span>
          </label>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-card)] px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-[var(--border-subtle)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={!topic.trim() || participants.length === 0 || launching}
            className="inline-flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-[#4285F4] to-[#9B72CB] px-4 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-40"
          >
            <MessagesSquare className="h-3.5 w-3.5" />
            {launching ? '正在启动圆桌...' : '开始圆桌协商'}
          </button>
        </div>
      </form>
    </div>
  );
};
