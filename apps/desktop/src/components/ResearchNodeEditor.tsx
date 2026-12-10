import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Save, Sparkles, Upload, X } from 'lucide-react';
import type {
  ProviderId,
  ResearchGraph,
  ResearchNode,
  UpdateResearchNodeInput,
} from '@theteam/shared';
import { daemonApi } from '../lib/api';

export type ResearchNodeEditorMode =
  | { type: 'create'; parentIds: string[]; stageId?: string | null }
  | { type: 'edit'; nodeId: string };

export interface ResearchNodeEditorProps {
  workspaceId: string;
  graph: ResearchGraph;
  mode: ResearchNodeEditorMode;
  provider?: ProviderId;
  onClose: () => void;
  onSaved?: (node: ResearchNode) => void;
  onGraphChanged?: () => Promise<void> | void;
}

type Field = 'title' | 'summary' | 'stageId' | 'cardMd' | 'metrics' | 'rejectReason' | 'rejectEvidence' | 'reconsiderWhen';

function parseMetrics(text: string): Record<string, string | number | boolean> {
  const metrics: Record<string, string | number | boolean> = {};
  for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line) continue;
    const separator = line.indexOf('=');
    if (separator <= 0) throw new Error(`第 ${index + 1} 行指标需要使用 key=value 格式`);
    const key = line.slice(0, separator).trim();
    const rawValue = line.slice(separator + 1).trim();
    if (!key || !rawValue) throw new Error(`第 ${index + 1} 行指标不能为空`);
    if (Object.prototype.hasOwnProperty.call(metrics, key)) throw new Error(`指标键重复：${key}`);
    if (rawValue === 'true' || rawValue === 'false') metrics[key] = rawValue === 'true';
    else if (/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(rawValue)) metrics[key] = Number(rawValue);
    else metrics[key] = rawValue;
  }
  return metrics;
}

function metricsText(metrics: ResearchNode['metrics']): string {
  return Object.keys(metrics)
    .sort()
    .map((key) => `${key}=${String(metrics[key])}`)
    .join('\n');
}

export const ResearchNodeEditor: React.FC<ResearchNodeEditorProps> = ({
  workspaceId,
  graph,
  mode,
  provider = 'codex-local',
  onClose,
  onSaved,
  onGraphChanged,
}) => {
  const sourceNode = mode.type === 'edit' ? graph.nodes.find((node) => node.id === mode.nodeId) : undefined;
  const [title, setTitle] = useState(sourceNode?.title ?? '');
  const [summary, setSummary] = useState(sourceNode?.summary ?? '');
  const [stageId, setStageId] = useState<string | null>(sourceNode?.stageId ?? (mode.type === 'create' ? mode.stageId ?? null : null));
  const [cardMd, setCardMd] = useState(sourceNode?.cardMd ?? '');
  const [metrics, setMetrics] = useState(metricsText(sourceNode?.metrics ?? {}));
  const [rejectReason, setRejectReason] = useState(sourceNode?.rejectReason ?? '');
  const [rejectEvidence, setRejectEvidence] = useState(sourceNode?.rejectEvidence ?? '');
  const [reconsiderWhen, setReconsiderWhen] = useState(sourceNode?.reconsiderWhen ?? '');
  const [tombstoneConfirmed, setTombstoneConfirmed] = useState(sourceNode?.tombstoneConfirmed ?? false);
  const [dirty, setDirty] = useState<Set<Field>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const savedSnapshot = useRef<ResearchNode | null>(null);
  const sourceIdentity = useRef(sourceNode);

  useEffect(() => {
    if (!sourceNode) return;
    if (savedSnapshot.current) {
      if (sourceNode.updatedAt !== savedSnapshot.current.updatedAt || sourceNode !== sourceIdentity.current) savedSnapshot.current = null;
      else return;
    }
    sourceIdentity.current = sourceNode;
    if (!dirty.has('title')) setTitle(sourceNode.title);
    if (!dirty.has('summary')) setSummary(sourceNode.summary ?? '');
    if (!dirty.has('stageId')) setStageId(sourceNode.stageId ?? null);
    if (!dirty.has('cardMd')) setCardMd(sourceNode.cardMd);
    if (!dirty.has('metrics')) setMetrics(metricsText(sourceNode.metrics));
    if (!dirty.has('rejectReason')) setRejectReason(sourceNode.rejectReason);
    if (!dirty.has('rejectEvidence')) setRejectEvidence(sourceNode.rejectEvidence);
    if (!dirty.has('reconsiderWhen')) setReconsiderWhen(sourceNode.reconsiderWhen);
    if (!dirty.has('rejectReason') && !dirty.has('reconsiderWhen')) setTombstoneConfirmed(sourceNode.tombstoneConfirmed);
  }, [sourceNode, dirty]);

  const markDirty = (field: Field) => setDirty((previous) => new Set(previous).add(field));
  const currentStatus = sourceNode?.status;
  const cardPublication = useMemo(() => {
    if (!sourceNode || !sourceNode.publishedCardMd.trim()) return '未发布';
    return cardMd === sourceNode.publishedCardMd ? '与已发布版本一致' : '有未发布修改';
  }, [cardMd, sourceNode]);

  const save = async (): Promise<ResearchNode | undefined> => {
    setError('');
    if (!title.trim()) {
      setError('请填写节点标题');
      return undefined;
    }
    let parsedMetrics: Record<string, string | number | boolean>;
    try {
      parsedMetrics = parseMetrics(metrics);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '指标格式无效');
      return undefined;
    }
    setBusy(true);
    try {
      if (mode.type === 'create') {
        const created = await daemonApi.createResearchNode(workspaceId, {
          title: title.trim(),
          summary: summary.trim(),
          stageId,
          parentIds: mode.parentIds,
          cardMd,
        });
        let saved = created.node;
        if (Object.keys(parsedMetrics).length) {
          saved = (await daemonApi.updateResearchNode(saved.id, { metrics: parsedMetrics })).node;
        }
        onSaved?.(saved);
        return saved;
      }
      const patch: UpdateResearchNodeInput = {
        title: title.trim(),
        summary: summary.trim(),
        stageId,
        cardMd,
        metrics: parsedMetrics,
        rejectReason,
        rejectEvidence,
        reconsiderWhen,
      };
      const saved = (await daemonApi.updateResearchNode(mode.nodeId, patch)).node;
      savedSnapshot.current = saved;
      setTitle(saved.title);
      setSummary(saved.summary ?? '');
      setStageId(saved.stageId ?? null);
      setCardMd(saved.cardMd);
      setMetrics(metricsText(saved.metrics));
      setRejectReason(saved.rejectReason);
      setRejectEvidence(saved.rejectEvidence);
      setReconsiderWhen(saved.reconsiderWhen);
      setTombstoneConfirmed(saved.tombstoneConfirmed);
      setDirty(new Set());
      onSaved?.(saved);
      return saved;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存节点失败');
      return undefined;
    } finally {
      setBusy(false);
    }
  };

  const publish = async () => {
    const saved = await save();
    if (!saved) return;
    setBusy(true);
    try {
      const published = (await daemonApi.publishResearchCard(saved.id)).node;
      onSaved?.(published);
      await onGraphChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '发布卡片失败');
    } finally {
      setBusy(false);
    }
  };

  const draft = async (kind: 'card' | 'tombstone') => {
    if (!sourceNode) return;
    setBusy(true);
    setError('');
    try {
      await daemonApi.draftResearchNode(sourceNode.id, kind, provider);
      await onGraphChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'AI 起草失败');
    } finally {
      setBusy(false);
    }
  };

  const confirmTombstone = async () => {
    if (!rejectReason.trim() || !reconsiderWhen.trim() || mode.type !== 'edit') return;
    setError('');
    setBusy(true);
    try {
      const saved = (await daemonApi.updateResearchNode(mode.nodeId, {
        rejectReason,
        rejectEvidence,
        reconsiderWhen,
        tombstoneConfirmed: true,
        status: 'rejected',
      })).node;
      savedSnapshot.current = saved;
      setTombstoneConfirmed(true);
      setDirty(new Set());
      onSaved?.(saved);
      await onGraphChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '确认墓碑失败');
    } finally {
      setBusy(false);
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && mode.type === 'create') {
      event.preventDefault();
      void save();
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4" onKeyDown={(event) => {
      if (event.key === 'Escape') onClose();
    }}>
      <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl border border-[var(--border-color)] bg-[var(--bg-panel)] p-5 text-[var(--text-primary)] shadow-[var(--glass-shadow)]" role="dialog" aria-modal="true" aria-label="研究节点编辑器">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold">{mode.type === 'create' ? '新建研究节点' : '编辑研究节点'}</h2>
          <button type="button" className="rounded p-1 opacity-70 hover:opacity-100" onClick={onClose} aria-label="关闭"><X className="h-5 w-5" /></button>
        </div>
        {error && <div className="mb-3 rounded-lg border border-red-400/40 bg-red-500/10 px-3 py-2 text-sm text-red-300">{error}</div>}
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="sm:col-span-2 text-sm">人话短标题 <span className="text-xs text-[var(--text-muted)]">（建议 4～10 字，扫一眼知道在干嘛）</span>
            <input autoFocus value={title} onChange={(event) => { setTitle(event.target.value); markDirty('title'); }} onKeyDown={handleKeyDown} placeholder="如：居中窗口选型、双色测温方案、三工况验收" className="mt-1 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-input)] px-3 py-2" />
          </label>
          <label className="sm:col-span-2 text-sm">一句话进展 / 结论 <span className="text-xs text-[var(--text-muted)]">（≤ 28 字，直接显示在流程图卡片上）</span>
            <input value={summary} onChange={(event) => { setSummary(event.target.value); markDirty('summary'); }} placeholder="如：先定视域再解盲区，SSIM 提升至 0.66" className="mt-1 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-input)] px-3 py-2" />
          </label>
          <label className="text-sm">阶段
            <select value={stageId ?? ''} onChange={(event) => { setStageId(event.target.value || null); markDirty('stageId'); }} className="mt-1 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-input)] px-3 py-2">
              <option value="">未分阶段</option>
              {[...graph.stages].sort((a, b) => a.orderIndex - b.orderIndex).map((stage) => <option key={stage.id} value={stage.id}>{stage.title}</option>)}
            </select>
          </label>
        </div>

        <label className="mt-4 block text-sm">结论卡片
          <textarea value={cardMd} onChange={(event) => { setCardMd(event.target.value); markDirty('cardMd'); }} rows={6} className="mt-1 w-full resize-y rounded-lg border border-[var(--border-color)] bg-[var(--bg-input)] px-3 py-2 font-mono text-sm" />
        </label>
        {mode.type === 'edit' && <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
          <button type="button" disabled={busy} onClick={() => void draft('card')} className="inline-flex items-center gap-1 rounded-md border border-[var(--border-color)] px-2 py-1 hover:bg-white/10"><Sparkles className="h-3.5 w-3.5" />{provider} 提炼</button>
          <button type="button" disabled={busy} onClick={() => void publish()} className="inline-flex items-center gap-1 rounded-md border border-[var(--border-color)] px-2 py-1 hover:bg-white/10"><Upload className="h-3.5 w-3.5" />发布 v{(sourceNode?.cardVersion ?? 0) + 1}</button>
          <span className="opacity-70">发布状态：{cardPublication}</span>
        </div>}

        <label className="mt-4 block text-sm">指标（每行一个 key=value）
          <textarea value={metrics} onChange={(event) => { setMetrics(event.target.value); markDirty('metrics'); }} rows={4} className="mt-1 w-full resize-y rounded-lg border border-[var(--border-color)] bg-[var(--bg-input)] px-3 py-2 font-mono text-sm" placeholder={'rmse=0.03\nconverged=true'} />
        </label>

        {mode.type === 'edit' && currentStatus === 'rejected' && <section className="mt-5 rounded-xl border border-[var(--border-color)] p-3">
          <div className="mb-2 flex items-center justify-between"><h3 className="font-medium">墓碑</h3><span className="rounded-full border border-[var(--border-color)] px-2 py-0.5 text-xs">{tombstoneConfirmed ? '已确认·完整注入' : '待确认·只注入一行'}</span></div>
          <label className="block text-sm">淘汰原因<textarea value={rejectReason} onChange={(event) => { setRejectReason(event.target.value); markDirty('rejectReason'); }} rows={3} className="mt-1 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-input)] px-3 py-2" /></label>
          <label className="mt-2 block text-sm">关键证据<textarea value={rejectEvidence} onChange={(event) => { setRejectEvidence(event.target.value); markDirty('rejectEvidence'); }} rows={2} className="mt-1 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-input)] px-3 py-2" /></label>
          <label className="mt-2 block text-sm">重新考虑条件<textarea value={reconsiderWhen} onChange={(event) => { setReconsiderWhen(event.target.value); markDirty('reconsiderWhen'); }} rows={2} className="mt-1 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-input)] px-3 py-2" /></label>
          <div className="mt-2 flex flex-wrap gap-2"><button type="button" disabled={busy || !rejectReason.trim() || !reconsiderWhen.trim()} onClick={() => void confirmTombstone()} className="rounded-md bg-[var(--accent-solid)] px-3 py-1.5 text-sm text-white disabled:opacity-50">确认墓碑</button><button type="button" disabled={busy} onClick={() => void draft('tombstone')} className="inline-flex items-center gap-1 rounded-md border border-[var(--border-color)] px-3 py-1.5 text-sm hover:bg-white/10"><Sparkles className="h-3.5 w-3.5" />重新起草</button></div>
        </section>}

        <div className="mt-5 flex justify-end gap-2"><button type="button" onClick={onClose} className="rounded-lg border border-[var(--border-color)] px-3 py-2 text-sm">取消</button><button type="button" disabled={busy} onClick={() => void save()} className="inline-flex items-center gap-2 rounded-lg bg-[var(--accent-solid)] px-4 py-2 text-sm text-white disabled:opacity-50">{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}保存</button></div>
      </div>
    </div>
  );
};

export default ResearchNodeEditor;

