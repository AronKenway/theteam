import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  KeyRound,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  Terminal,
  Unplug,
  Wrench,
  X,
} from 'lucide-react';
import type { ConnectorId, ConnectorStatusItem, ConnectorToolSummary } from '@theteam/shared';
import { daemonApi, openExternalPath } from '../lib/api';
import {
  CONNECTOR_BRAND_META,
  CONNECTORS_CHANGED_EVENT,
  ConnectorBrandIcon,
  emitConnectorsChanged,
} from './ConnectorCard';

export const ConnectorsSettingsPanel: React.FC = () => {
  const [connectors, setConnectors] = useState<ConnectorStatusItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<ConnectorId | null>(null);
  const [tokenOpenId, setTokenOpenId] = useState<ConnectorId | null>(null);
  const [tokenInputs, setTokenInputs] = useState<Record<string, string>>({});
  const [oauthWaitingId, setOauthWaitingId] = useState<ConnectorId | null>(null);
  const [oauthUrls, setOauthUrls] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [toolsDrawerId, setToolsDrawerId] = useState<ConnectorId | null>(null);
  const [toolsLoading, setToolsLoading] = useState(false);
  const [toolsList, setToolsList] = useState<ConnectorToolSummary[]>([]);
  const [toolsFilter, setToolsFilter] = useState('');
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopPolling = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  const loadConnectors = useCallback(async (probeCli = true) => {
    try {
      const res = await daemonApi.listConnectors({ probeCli });
      setConnectors(res.connectors);
      return res.connectors;
    } catch {
      return [];
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadConnectors(true);
    const onExternal = () => {
      void loadConnectors(false);
    };
    window.addEventListener(CONNECTORS_CHANGED_EVENT, onExternal);
    return () => {
      window.removeEventListener(CONNECTORS_CHANGED_EVENT, onExternal);
      stopPolling();
    };
  }, [loadConnectors, stopPolling]);

  const setCardFeedback = (id: ConnectorId, ok: boolean, text: string) => {
    setFeedback((prev) => ({ ...prev, [id]: { ok, text } }));
  };

  const handleConnectCli = async (id: ConnectorId) => {
    setBusyId(id);
    try {
      const res = await daemonApi.connectConnectorCli(id);
      setConnectors(res.connectors);
      if (res.result.ok) {
        const count = res.result.tools.length;
        setCardFeedback(
          id,
          true,
          `已复用本机 gh 登录成功${count ? ` · 发现 ${count} 个官方工具` : ''} (${res.result.latencyMs}ms)`,
        );
        emitConnectorsChanged();
      } else {
        setCardFeedback(id, false, res.result.error || '未能自动读取 gh 登录态，请改用 PAT');
        setTokenOpenId(id);
      }
    } catch (err) {
      setCardFeedback(id, false, err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleConnectToken = async (id: ConnectorId, e: React.FormEvent) => {
    e.preventDefault();
    const raw = (tokenInputs[id] ?? '').trim();
    if (!raw) return;
    setBusyId(id);
    try {
      const res = await daemonApi.connectConnectorToken(id, raw);
      setConnectors(res.connectors);
      if (res.result.ok) {
        const count = res.result.tools.length;
        setTokenInputs((prev) => ({ ...prev, [id]: '' }));
        setTokenOpenId(null);
        setCardFeedback(
          id,
          true,
          `连接成功${count ? ` · 发现 ${count} 个官方工具` : ''} (${res.result.latencyMs}ms)`,
        );
        emitConnectorsChanged();
      } else {
        setCardFeedback(id, false, res.result.error || 'Token 校验失败');
      }
    } catch (err) {
      setCardFeedback(id, false, err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleStartOAuth = async (id: ConnectorId) => {
    setBusyId(id);
    try {
      const started = await daemonApi.startConnectorOAuth(id);
      if (!started.ok || !started.authUrl) {
        setCardFeedback(id, false, started.error || '未能初始化 OAuth 授权，请检查网络或改用 API Token');
        return;
      }
      const authUrl = started.authUrl;
      setOauthWaitingId(id);
      setOauthUrls((prev) => ({ ...prev, [id]: authUrl }));
      setCardFeedback(id, true, '已打开浏览器授权页，请在浏览器中点击允许...');
      await openExternalPath(authUrl);

      stopPolling();
      const startedAt = Date.now();
      pollRef.current = setInterval(() => {
        if (Date.now() - startedAt > 5 * 60_000) {
          stopPolling();
          setOauthWaitingId(null);
          setCardFeedback(id, false, '浏览器授权等待超时，请重试。');
          return;
        }
        void loadConnectors(false).then((list) => {
          const item = list.find((c) => c.id === id);
          if (item?.connected) {
            stopPolling();
            setOauthWaitingId(null);
            setCardFeedback(
              id,
              true,
              `OAuth 授权完成${item.toolsCount ? ` · 已加载 ${item.toolsCount} 个官方工具` : ''}，三家模型即刻可用`,
            );
            emitConnectorsChanged();
          } else if (item && !item.oauthPending && item.lastError) {
            stopPolling();
            setOauthWaitingId(null);
            setCardFeedback(id, false, item.lastError);
          }
        });
      }, 1200);
    } catch (err) {
      setCardFeedback(id, false, err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleCancelOAuth = async (id: ConnectorId) => {
    stopPolling();
    setOauthWaitingId(null);
    try {
      await daemonApi.cancelConnectorOAuth(id);
    } catch {
      // ignore
    }
  };

  const handleToggleEnabled = async (item: ConnectorStatusItem) => {
    setBusyId(item.id);
    try {
      const res = await daemonApi.setConnectorEnabled(item.id, !item.enabled);
      setConnectors(res.connectors);
      emitConnectorsChanged();
    } catch (err) {
      setCardFeedback(item.id, false, err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleTest = async (id: ConnectorId) => {
    setBusyId(id);
    try {
      const res = await daemonApi.testConnector(id);
      setConnectors(res.connectors);
      if (res.result.ok) {
        setCardFeedback(
          id,
          true,
          `连通正常 · ${res.result.tools.length} 个官方工具可用 (${res.result.latencyMs}ms)`,
        );
        emitConnectorsChanged();
      } else {
        setCardFeedback(id, false, res.result.error || '连通性测试失败');
      }
    } catch (err) {
      setCardFeedback(id, false, err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDisconnect = async (id: ConnectorId) => {
    setBusyId(id);
    try {
      const res = await daemonApi.disconnectConnector(id);
      setConnectors(res.connectors);
      if (toolsDrawerId === id) setToolsDrawerId(null);
      setCardFeedback(id, true, '已解除授权并清除本机加密令牌。');
      emitConnectorsChanged();
    } catch (err) {
      setCardFeedback(id, false, err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleToolsDrawer = async (id: ConnectorId) => {
    if (toolsDrawerId === id) {
      setToolsDrawerId(null);
      return;
    }
    setToolsDrawerId(id);
    setToolsFilter('');
    setToolsLoading(true);
    try {
      const res = await daemonApi.listConnectorTools(id);
      setToolsList(res.tools);
    } catch (err) {
      setToolsList([]);
      setCardFeedback(id, false, err instanceof Error ? err.message : String(err));
    } finally {
      setToolsLoading(false);
    }
  };

  const filteredTools = toolsFilter.trim()
    ? toolsList.filter(
        (t) =>
          t.name.toLowerCase().includes(toolsFilter.trim().toLowerCase()) ||
          (t.description?.toLowerCase().includes(toolsFilter.trim().toLowerCase()) ?? false),
      )
    : toolsList;

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-primary)]">
              官方连接器商店（一键免配置）
            </h3>
            <span className="rounded-full border border-[#5CC6FC]/35 bg-[#5CC6FC]/12 px-2 py-0.5 text-[10px] font-medium text-[#5CC6FC]">
              三模型共享 · 令牌仅留本机
            </span>
          </div>
          <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
            绑定后 <strong className="text-[var(--text-primary)]">Claude (VPS) / Gemini / Codex</strong> 全部自动可用，无需写 JSON 配置；未连接时零工具开销，对话需要时 AI 也会在聊天里弹出连接卡片。
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadConnectors(true)}
          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
        >
          <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
          <span>刷新状态</span>
        </button>
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {connectors.map((item) => {
          const brand = CONNECTOR_BRAND_META[item.id];
          const isBusy = busyId === item.id;
          const isWaiting = oauthWaitingId === item.id || item.oauthPending;
          const fb = feedback[item.id];
          const showToken = tokenOpenId === item.id;

          return (
            <div
              key={item.id}
              className={`flex flex-col justify-between rounded-xl border p-3.5 text-xs transition ${
                item.connected && item.enabled
                  ? 'border-emerald-500/35 bg-emerald-500/[0.06]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-card)]'
              }`}
            >
              <div>
                {/* Top Row */}
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2.5">
                    <div
                      className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border ${brand.accentBg} ${brand.accentBorder} ${brand.accentText}`}
                    >
                      <ConnectorBrandIcon id={item.id} className="h-5 w-5" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                          {item.name}
                        </span>
                        {item.connected ? (
                          item.enabled ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-400">
                              <CheckCircle2 className="h-3 w-3" />
                              已启用
                            </span>
                          ) : (
                            <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-400">
                              已暂停
                            </span>
                          )
                        ) : (
                          <span className="rounded-full bg-[var(--bg-hover)] px-2 py-0.5 text-[10px] text-[var(--text-muted)]">
                            未连接
                          </span>
                        )}
                      </div>
                      <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                        {item.tagline}
                      </p>
                    </div>
                  </div>

                  {item.connected && (
                    <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-[10.5px] text-[var(--text-secondary)]">
                      <input
                        type="checkbox"
                        checked={item.enabled}
                        disabled={isBusy}
                        onChange={() => void handleToggleEnabled(item)}
                        className="h-3.5 w-3.5 accent-emerald-400"
                      />
                      <span>启用</span>
                    </label>
                  )}
                </div>

                {/* Connected Metadata */}
                {item.connected && (
                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
                    {item.accountLabel && (
                      <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[var(--text-primary)]">
                        {item.accountLabel}
                      </span>
                    )}
                    {item.authMode && (
                      <span className="rounded-md bg-[var(--bg-hover)] px-1.5 py-0.5 font-mono uppercase">
                        {item.authMode === 'oauth2'
                          ? 'OAuth 2.1'
                          : item.authMode === 'local-cli'
                            ? 'gh CLI'
                            : 'API Token'}
                      </span>
                    )}
                    {typeof item.toolsCount === 'number' && (
                      <span className="rounded-md bg-emerald-500/12 px-1.5 py-0.5 font-mono text-emerald-400">
                        {item.toolsCount} 工具
                      </span>
                    )}
                  </div>
                )}

                {/* Feedback or lastError */}
                {(fb || (!item.connected && item.lastError)) && (
                  <div
                    className={`mt-2.5 flex items-start gap-1.5 rounded-lg border px-2.5 py-1.5 text-[10.5px] leading-relaxed ${
                      fb?.ok
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                        : 'border-rose-500/30 bg-rose-500/10 text-rose-400'
                    }`}
                  >
                    {fb?.ok ? (
                      <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    ) : (
                      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    )}
                    <span className="break-all">{fb ? fb.text : item.lastError}</span>
                  </div>
                )}
              </div>

              {/* Actions Footer */}
              <div className="mt-3 space-y-2 border-t border-[var(--border-subtle)] pt-2.5">
                {item.connected ? (
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleTest(item.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:border-[var(--accent)] disabled:opacity-60"
                      >
                        {isBusy ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <RefreshCw className="h-3 w-3 text-[#5CC6FC]" />
                        )}
                        <span>测试连通</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleToggleToolsDrawer(item.id)}
                        className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                          toolsDrawerId === item.id
                            ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <Wrench className="h-3 w-3" />
                        <span>查看工具</span>
                      </button>
                    </div>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleDisconnect(item.id)}
                      className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/8 px-2 py-1 text-[10.5px] text-rose-400 transition hover:bg-rose-500/15 disabled:opacity-60"
                    >
                      <Unplug className="h-3 w-3" />
                      <span>断开</span>
                    </button>
                  </div>
                ) : item.id === 'cloudflare' ? (
                  isWaiting ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#5CC6FC]/30 bg-[#5CC6FC]/10 px-2.5 py-1.5 text-[11px]">
                      <span className="inline-flex items-center gap-1.5 text-[#5CC6FC]">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        等待浏览器授权回调...
                      </span>
                      <div className="flex items-center gap-1.5">
                        {oauthUrls[item.id] && (
                          <button
                            type="button"
                            onClick={() => void openExternalPath(oauthUrls[item.id])}
                            className="inline-flex items-center gap-1 text-[10.5px] text-[#5CC6FC] hover:underline"
                          >
                            <ExternalLink className="h-3 w-3" />
                            重开
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleCancelOAuth(item.id)}
                          className="inline-flex items-center gap-0.5 text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        >
                          <X className="h-3 w-3" />
                          取消
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleStartOAuth(item.id)}
                        className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[11px] font-semibold transition disabled:opacity-60 ${brand.buttonBg}`}
                      >
                        {isBusy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Sparkles className="h-3.5 w-3.5" />
                        )}
                        <span>一键 OAuth 浏览器授权</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setTokenOpenId(showToken ? null : item.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        <KeyRound className="h-3 w-3" />
                        <span>API Token</span>
                        {showToken ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                      </button>
                    </div>
                  )
                ) : (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {item.localCliAvailable && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleConnectCli(item.id)}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-[11px] font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
                      >
                        {isBusy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Terminal className="h-3.5 w-3.5" />
                        )}
                        <span>
                          复用本机 gh 登录{item.localCliAccount ? ` (${item.localCliAccount})` : ''}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setTokenOpenId(showToken ? null : item.id)}
                      className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition ${
                        item.localCliAvailable
                          ? 'border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                          : 'bg-[var(--accent-solid)] font-semibold text-white hover:opacity-90'
                      }`}
                    >
                      <KeyRound className="h-3 w-3" />
                      <span>PAT Token 连接</span>
                      {showToken ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                    </button>
                  </div>
                )}

                {/* Collapsible Token Input */}
                {!item.connected && showToken && !isWaiting && (
                  <form
                    onSubmit={(e) => void handleConnectToken(item.id, e)}
                    className="space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 p-2"
                  >
                    <div className="flex items-center justify-between gap-2 text-[10px]">
                      <span className="text-[var(--text-muted)]">仅加密存储在你本机</span>
                      <button
                        type="button"
                        onClick={() => void openExternalPath(brand.tokenUrl)}
                        className="inline-flex items-center gap-0.5 text-[var(--accent)] hover:underline"
                      >
                        <ExternalLink className="h-2.5 w-2.5" />
                        <span>去创建</span>
                      </button>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="password"
                        value={tokenInputs[item.id] ?? ''}
                        onChange={(e) =>
                          setTokenInputs((prev) => ({ ...prev, [item.id]: e.target.value }))
                        }
                        placeholder={brand.tokenPlaceholder}
                        className="min-w-0 flex-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                      <button
                        type="submit"
                        disabled={isBusy || !(tokenInputs[item.id] ?? '').trim()}
                        className="rounded-md bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                      >
                        连接
                      </button>
                    </div>
                  </form>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Expandable Tool Inspector Drawer */}
      {toolsDrawerId && (
        <div className="rounded-xl border border-[var(--border-strong)] bg-[var(--bg-card)] p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
            <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
              <ConnectorBrandIcon id={toolsDrawerId} className="h-4 w-4" />
              <span>
                {CONNECTOR_BRAND_META[toolsDrawerId].name} 官方工具清单（{filteredTools.length}/{toolsList.length}）
              </span>
            </div>
            <div className="flex items-center gap-2">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  type="text"
                  value={toolsFilter}
                  onChange={(e) => setToolsFilter(e.target.value)}
                  placeholder="过滤工具名或描述..."
                  className="w-44 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] py-1 pl-6 pr-2 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
              </div>
              <button
                type="button"
                onClick={() => setToolsDrawerId(null)}
                className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {toolsLoading ? (
            <div className="flex items-center justify-center gap-2 py-6 text-[11px] text-[var(--text-muted)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>正在拉取官方 MCP 工具清单...</span>
            </div>
          ) : filteredTools.length === 0 ? (
            <div className="py-5 text-center text-[11px] text-[var(--text-muted)]">
              未匹配到工具
            </div>
          ) : (
            <div className="mt-2 max-h-56 space-y-1.5 overflow-y-auto pr-1">
              {filteredTools.map((tool) => (
                <div
                  key={tool.name}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2.5 py-1.5"
                >
                  <div className="font-mono text-[11px] font-semibold text-[var(--text-primary)]">
                    {tool.name}
                  </div>
                  {tool.description && (
                    <div className="mt-0.5 line-clamp-2 text-[10.5px] leading-relaxed text-[var(--text-muted)]">
                      {tool.description}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
};
