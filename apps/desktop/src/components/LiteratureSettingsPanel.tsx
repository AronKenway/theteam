import React, { useCallback, useEffect, useState } from 'react';
import {
  BookOpen,
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  KeyRound,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  XCircle,
} from 'lucide-react';
import type {
  LiteratureConfig,
  LiteratureCustomPortal,
  LiteraturePaperItem,
  LiteratureProviderId,
  LiteratureTestProviderStatus,
  SaveLiteratureConfigInput,
  WorkspaceConfig,
} from '@theteam/shared';
import { copyTextToClipboard, daemonApi, openExternalPath } from '../lib/api';

interface LiteratureSettingsPanelProps {
  activeWorkspace?: WorkspaceConfig | null;
  remoteMode?: 'local' | 'remote';
}

interface KeyFieldSpec {
  id: 'elsevier' | 'elsevierInst' | 'semanticScholar' | 'openAlex' | 'springer' | 'springerOa' | 'ieee';
  label: string;
  hasProp: keyof Pick<
    LiteratureConfig,
    | 'hasElsevierApiKey'
    | 'hasElsevierInstToken'
    | 'hasSemanticScholarApiKey'
    | 'hasOpenAlexApiKey'
    | 'hasSpringerApiKey'
    | 'hasSpringerOpenAccessApiKey'
    | 'hasIeeeApiKey'
  >;
  saveProp: keyof SaveLiteratureConfigInput;
  clearProp: keyof SaveLiteratureConfigInput;
  placeholder: string;
  applyUrl?: string;
  applyLabel?: string;
  hint: string;
}

const KEY_FIELDS: KeyFieldSpec[] = [
  {
    id: 'elsevier',
    label: 'Elsevier / ScienceDirect API Key',
    hasProp: 'hasElsevierApiKey',
    saveProp: 'elsevierApiKey',
    clearProp: 'clearElsevierApiKey',
    placeholder: '粘贴 Elsevier API Key（32 位十六进制）',
    applyUrl: 'https://dev.elsevier.com/',
    applyLabel: 'dev.elsevier.com 免费申请',
    hint: '高校师生免费即批；校园网 IP 下官方直调 ScienceDirect 检索与订阅期刊全文（Combustion & Flame、Fuel、Optics Comm. 等），零反爬零验证码。',
  },
  {
    id: 'elsevierInst',
    label: 'Elsevier Institutional Token（可选 · 校外全文用）',
    hasProp: 'hasElsevierInstToken',
    saveProp: 'elsevierInstToken',
    clearProp: 'clearElsevierInstToken',
    placeholder: '可选：学校图书馆或 Elsevier 支持发放的 InstToken',
    applyUrl: 'https://dev.elsevier.com/support.html',
    applyLabel: 'InstToken 申请说明',
    hint: '仅在非校园网 IP 下需要拉取 Elsevier 订阅全文时配置；在校内网直连可留空。',
  },
  {
    id: 'semanticScholar',
    label: 'Semantic Scholar API Key',
    hasProp: 'hasSemanticScholarApiKey',
    saveProp: 'semanticScholarApiKey',
    clearProp: 'clearSemanticScholarApiKey',
    placeholder: '粘贴 Semantic Scholar x-api-key',
    applyUrl: 'https://www.semanticscholar.org/product/api#api-key-form',
    applyLabel: '官方免费申请',
    hint: '免费个人专属通道（稳定不触发 429 限流），提供精准引文、摘要与 OA PDF 链接。',
  },
  {
    id: 'springer',
    label: 'Springer Nature Meta API Key',
    hasProp: 'hasSpringerApiKey',
    saveProp: 'springerApiKey',
    clearProp: 'clearSpringerApiKey',
    placeholder: '粘贴 Springer Nature Meta API Key',
    applyUrl: 'https://dev.springernature.com/',
    applyLabel: 'dev.springernature.com 免费申请',
    hint: '对应后台的 Meta API Key，覆盖 Nature / Springer / Experiments in Fluids / Applied Physics B 等期刊元数据检索。',
  },
  {
    id: 'springerOa',
    label: 'Springer Nature Open Access API Key（独立 Key · 拉全文用）',
    hasProp: 'hasSpringerOpenAccessApiKey',
    saveProp: 'springerOpenAccessApiKey',
    clearProp: 'clearSpringerOpenAccessApiKey',
    placeholder: '粘贴 Springer Nature Open Access API Key（与 Meta Key 不同）',
    applyUrl: 'https://dev.springernature.com/',
    applyLabel: '后台查看 OA Key',
    hint: 'Springer 官方将 Meta 与 Open Access 拆成了两把独立 Key；填入这把 Key 后可直接拉取 Nature / Scientific Reports / Springer OA 论文全文 XML。',
  },
  {
    id: 'ieee',
    label: 'IEEE Xplore API Key',
    hasProp: 'hasIeeeApiKey',
    saveProp: 'ieeeApiKey',
    clearProp: 'clearIeeeApiKey',
    placeholder: '粘贴 IEEE Xplore API Key',
    applyUrl: 'https://developer.ieee.org/',
    applyLabel: 'developer.ieee.org 免费申请',
    hint: '覆盖 IEEE TIM / JLT / TCI 等仪器测量与光学成像期刊元数据与摘要检索。',
  },
  {
    id: 'openAlex',
    label: 'OpenAlex API Key（可选提速）',
    hasProp: 'hasOpenAlexApiKey',
    saveProp: 'openAlexApiKey',
    clearProp: 'clearOpenAlexApiKey',
    placeholder: '可选：OpenAlex API Key（不填也可用免费礼貌池）',
    applyUrl: 'https://openalex.org/settings/api',
    applyLabel: 'openalex.org 获取',
    hint: '2.5 亿+ 跨出版商论文总库，默认零配置可用；填入 Key 可获得更高并发配额。',
  },
];

const SOURCE_BADGE: Record<LiteratureProviderId, string> = {
  openalex: 'OpenAlex',
  crossref: 'Crossref',
  'semantic-scholar': 'S2',
  arxiv: 'arXiv',
  unpaywall: 'Unpaywall',
  elsevier: 'Elsevier',
  springer: 'Springer',
  ieee: 'IEEE',
};

export const LiteratureSettingsPanel: React.FC<LiteratureSettingsPanelProps> = ({
  activeWorkspace,
  remoteMode = 'local',
}) => {
  const [config, setConfig] = useState<LiteratureConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Editable form state
  const [enabled, setEnabled] = useState(true);
  const [preferNonOa, setPreferNonOa] = useState(false);
  const [contactEmail, setContactEmail] = useState('');
  const [downloadSubdir, setDownloadSubdir] = useState('literature');
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [portals, setPortals] = useState<LiteratureCustomPortal[]>([]);
  const [newPortalName, setNewPortalName] = useState('');
  const [newPortalUrl, setNewPortalUrl] = useState('');
  const [newPortalNote, setNewPortalNote] = useState('');

  // Live probe state
  const [testing, setTesting] = useState(false);
  const [testResults, setTestResults] = useState<LiteratureTestProviderStatus[] | null>(null);

  // Built-in quick search & DOI test bench
  const [searchQuery, setSearchQuery] = useState('');
  const [searchYearFrom, setSearchYearFrom] = useState('');
  const [searchOaOnly, setSearchOaOnly] = useState(false);
  const [searchPreferNonOa, setSearchPreferNonOa] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchPapers, setSearchPapers] = useState<LiteraturePaperItem[]>([]);
  const [searchWarnings, setSearchWarnings] = useState<string[]>([]);
  const [searchBibtex, setSearchBibtex] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [fetchingId, setFetchingId] = useState<string | null>(null);
  const [fetchFeedback, setFetchFeedback] = useState<Record<string, { ok: boolean; text: string }>>({});

  const loadConfig = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await daemonApi.getLiteratureConfig();
      setConfig(res.config);
      setEnabled(res.config.enabled);
      setPreferNonOa(Boolean(res.config.preferNonOa));
      setSearchPreferNonOa(Boolean(res.config.preferNonOa));
      setContactEmail(res.config.contactEmail || '');
      setDownloadSubdir(res.config.downloadSubdir || 'literature');
      setPortals(res.config.customPortals || []);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const handleSave = async (extraPatch?: SaveLiteratureConfigInput) => {
    setSaving(true);
    setNotice(null);
    setErrorMsg(null);
    try {
      const payload: SaveLiteratureConfigInput = {
        enabled,
        preferNonOa,
        contactEmail: contactEmail.trim(),
        downloadSubdir: downloadSubdir.trim() || 'literature',
        customPortals: portals.map((p) => ({ id: p.id, name: p.name, url: p.url, note: p.note })),
      };
      for (const spec of KEY_FIELDS) {
        const draft = (keyDrafts[spec.id] ?? '').trim();
        if (draft) {
          (payload as Record<string, unknown>)[spec.saveProp] = draft;
        }
      }
      if (extraPatch) {
        Object.assign(payload, extraPatch);
      }
      const res = await daemonApi.saveLiteratureConfig(payload);
      setConfig(res.config);
      setEnabled(res.config.enabled);
      setPreferNonOa(Boolean(res.config.preferNonOa));
      setSearchPreferNonOa(Boolean(res.config.preferNonOa));
      setContactEmail(res.config.contactEmail || '');
      setDownloadSubdir(res.config.downloadSubdir || 'literature');
      setPortals(res.config.customPortals || []);
      setKeyDrafts({});
      setNotice('已加密保存！三家模型（Claude / Gemini / Codex）下一轮将自动启用最新文献检索配置。');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setErrorMsg(null);
    try {
      const res = await daemonApi.testLiteratureConnections();
      setTestResults(res.results);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  const handleAddPortal = () => {
    const name = newPortalName.trim();
    const url = newPortalUrl.trim();
    if (!name || !url) return;
    const fullUrl = /^https?:\/\//i.test(url) ? url : `https://${url}`;
    const next: LiteratureCustomPortal = {
      id: `portal-${Date.now().toString(36)}`,
      name,
      url: fullUrl,
      note: newPortalNote.trim() || undefined,
    };
    setPortals((prev) => [...prev, next]);
    setNewPortalName('');
    setNewPortalUrl('');
    setNewPortalNote('');
  };

  const handleQuickSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = searchQuery.trim();
    if (!q) return;
    setSearching(true);
    setErrorMsg(null);
    setSearchWarnings([]);
    setSearchBibtex(null);
    try {
      const looksLikeDoi = /^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)?10\.\d{4,9}\/\S+$/i.test(q);
      if (looksLikeDoi) {
        const res = await daemonApi.resolveLiteratureDoi(q);
        setSearchPapers(res.paper ? [res.paper] : []);
        setSearchBibtex(res.bibtex ?? null);
        if (res.warnings?.length) setSearchWarnings(res.warnings);
      } else {
        const yFrom = searchYearFrom.trim() ? Number.parseInt(searchYearFrom.trim(), 10) : undefined;
        const res = await daemonApi.searchLiterature({
          query: q,
          limit: 8,
          yearFrom: Number.isFinite(yFrom) ? yFrom : undefined,
          openAccessOnly: searchOaOnly,
          preferNonOa: searchOaOnly ? false : searchPreferNonOa,
        });
        setSearchPapers(res.papers);
        if (res.warnings?.length) setSearchWarnings(res.warnings);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSearching(false);
    }
  };

  const handleFetchPaper = async (paper: LiteraturePaperItem, key: string) => {
    if (!activeWorkspace) {
      setFetchFeedback((prev) => ({ ...prev, [key]: { ok: false, text: '请先在主界面选中一个本地项目工作区' } }));
      return;
    }
    if (!paper.doi && !paper.arxivId) {
      setFetchFeedback((prev) => ({ ...prev, [key]: { ok: false, text: '该条目缺少 DOI / arXiv ID，无法自动拉取' } }));
      return;
    }
    setFetchingId(key);
    try {
      const res = await daemonApi.fetchLiteratureFullText({
        workspaceId: activeWorkspace.id,
        doi: paper.doi,
        arxivId: paper.arxivId,
      });
      setFetchFeedback((prev) => ({ ...prev, [key]: { ok: res.ok, text: res.message } }));
    } catch (err) {
      setFetchFeedback((prev) => ({
        ...prev,
        [key]: { ok: false, text: err instanceof Error ? err.message : String(err) },
      }));
    } finally {
      setFetchingId(null);
    }
  };

  const handleCopyBibtexForPaper = async (paper: LiteraturePaperItem, key: string) => {
    if (paper.doi) {
      try {
        const resolved = await daemonApi.resolveLiteratureDoi(paper.doi);
        if (resolved.bibtex) {
          await copyTextToClipboard(resolved.bibtex);
          setCopiedKey(key);
          window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
          return;
        }
      } catch {
        // fallback to simple citation copy
      }
    }
    const fallback = `${paper.authors.join(', ')} (${paper.year ?? 'n.d.'}). ${paper.title}. ${paper.venue ?? ''} ${paper.doi ? `https://doi.org/${paper.doi}` : ''}`.trim();
    await copyTextToClipboard(fallback);
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16 text-xs text-[var(--text-muted)]">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        正在加载文献检索增强配置...
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Header & Global Toggle */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <BookOpen className="h-4 w-4 text-[var(--accent)]" />
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">文献检索增强（官方学术 API 聚合）</h3>
            </div>
            <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
              开箱即用 <span className="font-medium text-[var(--text-primary)]">OpenAlex + Crossref + arXiv + Unpaywall</span> 官方开放接口，杜绝 AI 编造 DOI；
              填入各出版商免费官方 API Key 后，三家模型（Claude / Gemini / Codex）与下方试搜台可直接检索与拉取合法开放获取或校园网订阅全文。
            </p>
          </div>
          <label className="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={enabled}
              disabled={remoteMode === 'remote'}
              onChange={(e) => setEnabled(e.target.checked)}
              className="accent-[#5CC6FC]"
            />
            <span>{enabled ? '已启用' : '已停用'}</span>
          </label>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
              联系邮箱（Polite Pool · 免费开启 Unpaywall OA 探测）
            </label>
            <input
              type="email"
              value={contactEmail}
              disabled={remoteMode === 'remote'}
              onChange={(e) => setContactEmail(e.target.value)}
              placeholder="例如 yourname@cjlu.edu.cn（无需注册，填邮箱即可提速）"
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] focus:border-[var(--accent)]"
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
              默认工作区下载目录（相对项目根路径）
            </label>
            <input
              type="text"
              value={downloadSubdir}
              disabled={remoteMode === 'remote'}
              onChange={(e) => setDownloadSubdir(e.target.value)}
              placeholder="literature"
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] focus:border-[var(--accent)]"
            />
          </div>
        </div>

        <label className="mt-3 flex cursor-pointer items-start justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-3.5 py-2.5 transition hover:border-[var(--border-strong)]">
          <div className="space-y-0.5">
            <div className="text-xs font-medium text-[var(--text-primary)]">
              非 OA 优先（传统订阅同行评审期刊优先）
            </div>
            <div className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
              开启后，检索排序会优先将 Elsevier / IEEE / Springer 等传统非 OA 订阅期刊置顶，并自动提示三家 AI 选刊引文时优先参考非 OA 期刊（仍保留高影响 OA/预印本，不会一刀切屏蔽）。
            </div>
          </div>
          <input
            type="checkbox"
            checked={preferNonOa}
            disabled={remoteMode === 'remote'}
            onChange={(e) => setPreferNonOa(e.target.checked)}
            className="mt-1 h-4 w-4 shrink-0 accent-[#5CC6FC]"
          />
        </label>
      </div>

      {/* Official API Keys */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-amber-400" />
            <h4 className="text-xs font-semibold text-[var(--text-primary)]">官方学术 / 出版商 API Key（本机 AES-256 加密存储）</h4>
          </div>
          <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] text-emerald-400">
            <ShieldCheck className="h-3 w-3" />
            仅存本机，绝不暴露给远端模型
          </span>
        </div>

        <div className="space-y-3">
          {KEY_FIELDS.map((spec) => {
            const isSet = Boolean(config?.[spec.hasProp]);
            return (
              <div
                key={spec.id}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-[var(--text-primary)]">{spec.label}</span>
                    {isSet && (
                      <span className="rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-400">
                        已加密配置
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    {spec.applyUrl && (
                      <button
                        type="button"
                        onClick={() => void openExternalPath(spec.applyUrl!)}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 text-[10px] text-[#5CC6FC] transition hover:border-[#5CC6FC]/50"
                      >
                        <ExternalLink className="h-3 w-3" />
                        <span>{spec.applyLabel || '官方申请'}</span>
                      </button>
                    )}
                    {isSet && remoteMode !== 'remote' && (
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => void handleSave({ [spec.clearProp]: true })}
                        className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 px-2 py-1 text-[10px] text-rose-400 hover:bg-rose-500/10"
                      >
                        <Trash2 className="h-3 w-3" />
                        清除
                      </button>
                    )}
                  </div>
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">{spec.hint}</p>
                <input
                  type="password"
                  value={keyDrafts[spec.id] ?? ''}
                  disabled={remoteMode === 'remote'}
                  onChange={(e) => setKeyDrafts((prev) => ({ ...prev, [spec.id]: e.target.value }))}
                  placeholder={isSet ? '••••••••（已安全保存；如需更换请输入新 Key 后点击保存）' : spec.placeholder}
                  className="mt-2 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] focus:border-[var(--accent)]"
                />
              </div>
            );
          })}
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={saving || remoteMode === 'remote'}
            onClick={() => void handleSave()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-4 py-2 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
          >
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
            保存文献检索配置
          </button>
          <button
            type="button"
            disabled={testing}
            onClick={() => void handleTest()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--accent)] disabled:opacity-50"
          >
            {testing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            一键测试所有引擎连通性
          </button>
        </div>

        {notice && (
          <div className="mt-3 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
            {notice}
          </div>
        )}
        {errorMsg && (
          <div className="mt-3 rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {errorMsg}
          </div>
        )}

        {testResults && (
          <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
            {testResults.map((item) => (
              <div
                key={item.provider}
                className="flex items-start gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[11px]"
              >
                {!item.configured ? (
                  <span className="mt-0.5 h-2.5 w-2.5 shrink-0 rounded-full bg-[var(--text-muted)]/40" />
                ) : item.ok ? (
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                ) : (
                  <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--text-primary)]">{item.name}</span>
                    {item.configured && (
                      <span className="font-mono text-[10px] text-[var(--text-muted)]">{item.latencyMs}ms</span>
                    )}
                  </div>
                  <p className="mt-0.5 break-words text-[10px] text-[var(--text-secondary)]">{item.detail}</p>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Built-in Quick Literature Search & Download Bench */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-[#5CC6FC]" />
            <h4 className="text-xs font-semibold text-[var(--text-primary)]">快捷学术试搜 & DOI 核查台</h4>
          </div>
          {activeWorkspace && (
            <span className="truncate font-mono text-[10px] text-[var(--text-muted)]">
              下载目标：{activeWorkspace.name}/{downloadSubdir || 'literature'}
            </span>
          )}
        </div>

        <form onSubmit={handleQuickSearch} className="flex flex-wrap items-center gap-2">
          <div className="flex min-w-[220px] flex-1 items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2">
            <Search className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="输入关键词（如 hydrogen flame tomography）或直接粘贴 DOI（10.1016/...）"
              className="w-full bg-transparent text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
            />
          </div>
          <input
            type="text"
            value={searchYearFrom}
            onChange={(e) => setSearchYearFrom(e.target.value.replace(/[^0-9]/g, '').slice(0, 4))}
            placeholder="起始年份"
            className="w-20 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2 text-center font-mono text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
          />
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--text-secondary)]">
            <input
              type="checkbox"
              checked={searchPreferNonOa && !searchOaOnly}
              onChange={(e) => {
                setSearchPreferNonOa(e.target.checked);
                if (e.target.checked) setSearchOaOnly(false);
              }}
              className="accent-[#5CC6FC]"
            />
            <span>非 OA 优先</span>
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--text-secondary)]">
            <input
              type="checkbox"
              checked={searchOaOnly}
              onChange={(e) => {
                setSearchOaOnly(e.target.checked);
                if (e.target.checked) setSearchPreferNonOa(false);
              }}
              className="accent-[#5CC6FC]"
            />
            <span>仅 OA</span>
          </label>
          <button
            type="submit"
            disabled={searching || !searchQuery.trim()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-3.5 py-2 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
          >
            {searching ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
            检索
          </button>
        </form>

        {searchWarnings.length > 0 && (
          <div className="mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-300">
            部分引擎提示：{searchWarnings.join(' · ')}
          </div>
        )}

        {searchBibtex && (
          <div className="mt-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5">
            <div className="mb-1 flex items-center justify-between text-[10px] text-[var(--text-muted)]">
              <span className="font-mono uppercase">BibTeX</span>
              <button
                type="button"
                onClick={async () => {
                  await copyTextToClipboard(searchBibtex);
                  setCopiedKey('bibtex-direct');
                  window.setTimeout(() => setCopiedKey((c) => (c === 'bibtex-direct' ? null : c)), 1800);
                }}
                className="inline-flex items-center gap-1 text-[#5CC6FC] hover:underline"
              >
                {copiedKey === 'bibtex-direct' ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                {copiedKey === 'bibtex-direct' ? '已复制' : '复制 BibTeX'}
              </button>
            </div>
            <pre className="overflow-x-auto font-mono text-[11px] text-[var(--text-primary)]">{searchBibtex}</pre>
          </div>
        )}

        {searchPapers.length > 0 && (
          <div className="mt-3 space-y-2.5">
            {searchPapers.map((paper, idx) => {
              const pKey = `${paper.doi || paper.arxivId || idx}`;
              const fb = fetchFeedback[pKey];
              return (
                <div
                  key={pKey}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 text-xs"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="font-semibold leading-snug text-[var(--text-primary)]">{paper.title}</div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[var(--text-secondary)]">
                        {paper.authors.length > 0 && (
                          <span>
                            {paper.authors.slice(0, 4).join(', ')}
                            {paper.authors.length > 4 ? ' et al.' : ''}
                          </span>
                        )}
                        {paper.year && <span className="font-mono text-[var(--text-primary)]">{paper.year}</span>}
                        {paper.venue && <span className="italic">{paper.venue}</span>}
                        {paper.citationCount !== undefined && <span>引用 {paper.citationCount}</span>}
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap gap-1">
                      {paper.sources.map((src) => (
                        <span
                          key={src}
                          className="rounded-md bg-[var(--bg-hover)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]"
                        >
                          {SOURCE_BADGE[src] || src}
                        </span>
                      ))}
                      {(paper.isOpenAccess || paper.openAccessPdfUrl) && (
                        <span className="rounded-md border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-400">
                          OA
                        </span>
                      )}
                    </div>
                  </div>

                  {paper.abstract && (
                    <p className="mt-1.5 line-clamp-3 text-[11px] leading-relaxed text-[var(--text-muted)]">
                      {paper.abstract}
                    </p>
                  )}

                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {paper.doi && (
                      <span className="rounded-md bg-[var(--bg-card)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                        DOI: {paper.doi}
                      </span>
                    )}
                    {(paper.landingUrl || paper.doi) && (
                      <button
                        type="button"
                        onClick={() => void openExternalPath(paper.landingUrl || `https://doi.org/${paper.doi}`)}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 text-[10px] text-[var(--text-primary)] hover:border-[var(--accent)]"
                      >
                        <ExternalLink className="h-3 w-3 text-[#5CC6FC]" />
                        打开原文页
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleCopyBibtexForPaper(paper, pKey)}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 text-[10px] text-[var(--text-primary)] hover:border-[var(--accent)]"
                    >
                      {copiedKey === pKey ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                      {copiedKey === pKey ? '已复制 BibTeX' : '复制 BibTeX'}
                    </button>
                    {(paper.doi || paper.arxivId) && (
                      <button
                        type="button"
                        disabled={fetchingId === pKey}
                        onClick={() => void handleFetchPaper(paper, pKey)}
                        className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2 py-1 text-[10px] font-medium text-emerald-400 hover:bg-emerald-500/20 disabled:opacity-50"
                      >
                        {fetchingId === pKey ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Download className="h-3 w-3" />
                        )}
                        下载全文到工作区
                      </button>
                    )}
                  </div>

                  {fb && (
                    <div
                      className={`mt-2 rounded-lg px-2.5 py-1.5 text-[11px] ${
                        fb.ok
                          ? 'border border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                          : 'border border-amber-500/30 bg-amber-500/10 text-amber-300'
                      }`}
                    >
                      {fb.text}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Custom Local Library / Subscription Portal Bookmarks */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="mb-2 flex items-center gap-2">
          <Link2 className="h-4 w-4 text-[var(--accent)]" />
          <h4 className="text-xs font-semibold text-[var(--text-primary)]">本机自定义文献入口（选填 · 纯本地私存）</h4>
        </div>
        <p className="mb-3 text-[11px] leading-relaxed text-[var(--text-muted)]">
          软件默认不内置任何第三方文献站点。你可以在这里保存学校图书馆、校园网 ScienceDirect 或个人常用入口，方便一键从本机默认浏览器直达。
        </p>

        {portals.length > 0 && (
          <div className="mb-3 space-y-1.5">
            {portals.map((p) => (
              <div
                key={p.id}
                className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-[var(--text-primary)]">{p.name}</div>
                  <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">{p.url}</div>
                  {p.note && <div className="mt-0.5 text-[10px] text-[var(--text-secondary)]">{p.note}</div>}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void openExternalPath(p.url)}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 text-[10px] text-[#5CC6FC] hover:border-[#5CC6FC]/50"
                  >
                    <ExternalLink className="h-3 w-3" />
                    打开
                  </button>
                  {remoteMode !== 'remote' && (
                    <button
                      type="button"
                      onClick={() => setPortals((prev) => prev.filter((item) => item.id !== p.id))}
                      className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {remoteMode !== 'remote' && (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
            <input
              type="text"
              value={newPortalName}
              onChange={(e) => setNewPortalName(e.target.value)}
              placeholder="入口名称（如 校图书馆 ScienceDirect）"
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] sm:col-span-4"
            />
            <input
              type="text"
              value={newPortalUrl}
              onChange={(e) => setNewPortalUrl(e.target.value)}
              placeholder="https://..."
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] sm:col-span-4"
            />
            <input
              type="text"
              value={newPortalNote}
              onChange={(e) => setNewPortalNote(e.target.value)}
              placeholder="备注（可选）"
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] sm:col-span-2"
            />
            <button
              type="button"
              onClick={handleAddPortal}
              disabled={!newPortalName.trim() || !newPortalUrl.trim()}
              className="inline-flex items-center justify-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-hover)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)] disabled:opacity-40 sm:col-span-2"
            >
              <Plus className="h-3.5 w-3.5" />
              添加
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
