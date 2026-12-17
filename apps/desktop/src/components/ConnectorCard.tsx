import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  KeyRound,
  Loader2,
  Power,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import type { ConnectorId, ConnectorStatusItem } from '@theteam/shared';
import { daemonApi, openExternalPath } from '../lib/api';
export { parseConnectorCardJson, type ParsedConnectorCard } from '../lib/connectorCardParser';

export const CONNECTORS_CHANGED_EVENT = 'theteam-connectors-changed';

export function emitConnectorsChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(CONNECTORS_CHANGED_EVENT));
  }
}

export interface ConnectorBrandMeta {
  id: ConnectorId;
  name: string;
  tagline: string;
  accentBg: string;
  accentBorder: string;
  accentText: string;
  buttonBg: string;
  tokenUrl: string;
  tokenUrlLabel: string;
  tokenPlaceholder: string;
}

export const CONNECTOR_BRAND_META: Record<ConnectorId, ConnectorBrandMeta> = {
  github: {
    id: 'github',
    name: 'GitHub',
    tagline: '直连官方 GitHub MCP：仓库代码、Issues、PR、CI Actions 与 Releases',
    accentBg: 'bg-slate-500/12',
    accentBorder: 'border-slate-400/30',
    accentText: 'text-[var(--text-primary)]',
    buttonBg: 'bg-slate-800 hover:bg-slate-700 text-white border border-slate-600/60',
    tokenUrl: 'https://github.com/settings/tokens?type=beta',
    tokenUrlLabel: '前往 GitHub 生成 Fine-grained PAT',
    tokenPlaceholder: 'github_pat_... 或 ghp_...',
  },
  cloudflare: {
    id: 'cloudflare',
    name: 'Cloudflare',
    tagline: '直连官方 Cloudflare MCP：域名 DNS、Pages / Workers、Tunnel 隧道与 D1/R2',
    accentBg: 'bg-orange-500/12',
    accentBorder: 'border-orange-500/35',
    accentText: 'text-orange-400',
    buttonBg: 'bg-orange-500 hover:bg-orange-400 text-white',
    tokenUrl: 'https://dash.cloudflare.com/profile/api-tokens',
    tokenUrlLabel: '前往 Cloudflare 控制台创建 API Token',
    tokenPlaceholder: '粘贴 Cloudflare API Token...',
  },
};

export const ConnectorBrandIcon: React.FC<{ id: ConnectorId; className?: string }> = ({
  id,
  className = 'h-5 w-5',
}) => {
  if (id === 'github') {
    return (
      <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
        <path
          fillRule="evenodd"
          clipRule="evenodd"
          d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z"
        />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <path d="M16.51 17.5h-9.9a3.11 3.11 0 01-.47-6.19 4.97 4.97 0 019.56-1.29 3.63 3.63 0 014.37 3.55 3.6 3.6 0 01-3.56 3.93zm3.66-2.92a.52.52 0 00-.44-.17l-1.95.07c-.21.01-.39-.14-.42-.35a.41.41 0 01.38-.46l2.14-.14a2.49 2.49 0 00-1.69-2.25.5.5 0 01-.31-.36 3.97 3.97 0 00-7.74.38.5.5 0 01-.45.4 2.11 2.11 0 00.28 4.2h9.54a2.59 2.59 0 00.66-1.32z" />
    </svg>
  );
};

export interface ConnectorCardProps {
  id: ConnectorId;
  reason?: string;
  onContinueAfterConnect?: (connectorId: ConnectorId, connectorName: string) => Promise<void> | void;
}

export const ConnectorCard: React.FC<ConnectorCardProps> = ({
  id,
  reason,
  onContinueAfterConnect,
}) => {
  const brand = CONNECTOR_BRAND_META[id];
  const [status, setStatus] = useState<ConnectorStatusItem | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [oauthUrl, setOauthUrl] = useState<string | null>(null);
  const [waitingOAuth, setWaitingOAuth] = useState(false);
  const [showTokenForm, setShowTokenForm] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [continued, setContinued] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopPolling = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  const fetchStatus = useCallback(
    async (probeCli = false) => {
      try {
        const res = await daemonApi.listConnectors({ probeCli });
        const found = res.connectors.find((c) => c.id === id) ?? null;
        setStatus(found);
        if (found?.connected) {
          setWaitingOAuth(false);
          setOauthUrl(null);
          stopPolling();
        }
        return found;
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
        return null;
      } finally {
        setLoading(false);
      }
    },
    [id, stopPolling],
  );

  useEffect(() => {
    void fetchStatus(id === 'github');
    const onExternalChange = () => {
      void fetchStatus(false);
    };
    window.addEventListener(CONNECTORS_CHANGED_EVENT, onExternalChange);
    return () => {
      window.removeEventListener(CONNECTORS_CHANGED_EVENT, onExternalChange);
      stopPolling();
    };
  }, [fetchStatus, id, stopPolling]);

  const handleConnectCli = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await daemonApi.connectConnectorCli(id);
      if (res.connector) setStatus(res.connector);
      if (!res.result.ok) {
        setErrorMsg(res.result.error || '未能复用本机 gh 登录，请改用 Personal Access Token。');
        setShowTokenForm(true);
      } else {
        emitConnectorsChanged();
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStartOAuth = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const started = await daemonApi.startConnectorOAuth(id);
      if (!started.ok || !started.authUrl) {
        setErrorMsg(started.error || '未能初始化浏览器 OAuth 授权，请检查网络或改用 API Token。');
        setWaitingOAuth(false);
        return;
      }
      setOauthUrl(started.authUrl);
      setWaitingOAuth(true);
      await openExternalPath(started.authUrl);

      stopPolling();
      const startedAt = Date.now();
      pollRef.current = setInterval(() => {
        if (Date.now() - startedAt > 5 * 60_000) {
          stopPolling();
          setWaitingOAuth(false);
          setErrorMsg('等待浏览器授权超时，请重新点击「一键浏览器授权」。');
          return;
        }
        void fetchStatus(false).then((latest) => {
          if (latest?.connected) {
            emitConnectorsChanged();
          } else if (latest && !latest.oauthPending && latest.lastError) {
            stopPolling();
            setWaitingOAuth(false);
            setErrorMsg(latest.lastError);
          }
        });
      }, 1200);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setWaitingOAuth(false);
    } finally {
      setBusy(false);
    }
  };

  const handleCancelOAuth = async () => {
    stopPolling();
    setWaitingOAuth(false);
    setOauthUrl(null);
    try {
      await daemonApi.cancelConnectorOAuth(id);
    } catch {
      // ignore
    }
  };

  const handleConnectToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tokenInput.trim()) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await daemonApi.connectConnectorToken(id, tokenInput.trim());
      if (res.connector) setStatus(res.connector);
      if (!res.result.ok) {
        setErrorMsg(res.result.error || 'Token 校验失败，请检查权限范围后重试。');
      } else {
        setTokenInput('');
        setShowTokenForm(false);
        emitConnectorsChanged();
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleEnable = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await daemonApi.setConnectorEnabled(id, true);
      if (res.connector) setStatus(res.connector);
      emitConnectorsChanged();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleContinue = async () => {
    if (!onContinueAfterConnect || continued || continuing) return;
    setContinuing(true);
    try {
      await onContinueAfterConnect(id, brand.name);
      setContinued(true);
    } finally {
      setContinuing(false);
    }
  };

  const isConnectedAndEnabled = Boolean(status?.connected && status?.enabled);
  const isConnectedPaused = Boolean(status?.connected && !status?.enabled);

  return (
    <div
      className={`my-3 max-w-xl overflow-hidden rounded-2xl border p-3.5 text-xs shadow-sm transition ${
        isConnectedAndEnabled
          ? 'border-emerald-500/40 bg-emerald-500/[0.07]'
          : 'border-[var(--border-strong)] bg-[var(--bg-card)]/95'
      }`}
    >
      {/* Header Row */}
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <div
            className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border ${brand.accentBg} ${brand.accentBorder} ${brand.accentText}`}
          >
            <ConnectorBrandIcon id={id} className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                {brand.name}
              </span>
              <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
                官方连接器
              </span>
              {loading ? (
                <Loader2 className="h-3 w-3 animate-spin text-[var(--text-muted)]" />
              ) : isConnectedAndEnabled ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-400">
                  <CheckCircle2 className="h-3 w-3" />
                  已连接 · 三模型共享
                </span>
              ) : isConnectedPaused ? (
                <span className="rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-400">
                  已连接 · 已暂停
                </span>
              ) : waitingOAuth ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-[#5CC6FC]/40 bg-[#5CC6FC]/15 px-2 py-0.5 text-[10px] font-semibold text-[#5CC6FC]">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  等待浏览器授权...
                </span>
              ) : (
                <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2 py-0.5 text-[10px] text-[var(--text-muted)]">
                  未连接
                </span>
              )}
            </div>
            <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
              {reason || brand.tagline}
            </p>
          </div>
        </div>
      </div>

      {/* Connected & Enabled State */}
      {isConnectedAndEnabled && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-emerald-500/20 pt-2.5">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-secondary)]">
            {status?.accountLabel && (
              <span className="font-mono font-medium text-[var(--text-primary)]">
                {status.accountLabel}
              </span>
            )}
            {typeof status?.toolsCount === 'number' && status.toolsCount > 0 && (
              <span className="rounded-md bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-400">
                {status.toolsCount} 工具就绪
              </span>
            )}
          </div>
          {onContinueAfterConnect && (
            <button
              type="button"
              disabled={continued || continuing}
              onClick={() => void handleContinue()}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[11px] font-semibold transition ${
                continued
                  ? 'border border-emerald-500/35 bg-emerald-500/12 text-emerald-400'
                  : 'bg-emerald-500 text-white hover:bg-emerald-400'
              }`}
            >
              {continuing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : continued ? (
                <CheckCircle2 className="h-3.5 w-3.5" />
              ) : (
                <ArrowRight className="h-3.5 w-3.5" />
              )}
              <span>{continued ? '已通知 AI 继续' : '已连接，让 AI 继续 →'}</span>
            </button>
          )}
        </div>
      )}

      {/* Connected but Paused */}
      {isConnectedPaused && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2.5">
          <span className="text-[11px] text-[var(--text-muted)]">
            令牌已保存（{status?.accountLabel || brand.name}），开启后三家模型立即可用
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleEnable()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-[11px] font-semibold text-white transition hover:bg-emerald-400 disabled:opacity-60"
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Power className="h-3.5 w-3.5" />}
            <span>立即启用</span>
          </button>
        </div>
      )}

      {/* Unconnected Actions */}
      {!loading && !status?.connected && (
        <div className="mt-3 space-y-2.5 border-t border-[var(--border-subtle)] pt-2.5">
          {id === 'cloudflare' ? (
            waitingOAuth ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#5CC6FC]/30 bg-[#5CC6FC]/10 px-3 py-2 text-[11px]">
                <div className="flex items-center gap-2 text-[var(--text-primary)]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-[#5CC6FC]" />
                  <span>请在弹出的浏览器页面完成 Cloudflare 授权，成功后卡片会自动刷新</span>
                </div>
                <div className="flex items-center gap-1.5">
                  {oauthUrl && (
                    <button
                      type="button"
                      onClick={() => void openExternalPath(oauthUrl)}
                      className="inline-flex items-center gap-1 rounded-md border border-[#5CC6FC]/40 bg-[var(--bg-card)] px-2 py-1 text-[10px] font-medium text-[#5CC6FC] hover:bg-[#5CC6FC]/15"
                    >
                      <ExternalLink className="h-3 w-3" />
                      <span>重开页面</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleCancelOAuth()}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2 py-1 text-[10px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3 w-3" />
                    <span>取消</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleStartOAuth()}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-[11.5px] font-semibold shadow-sm transition disabled:opacity-60 ${brand.buttonBg}`}
                >
                  {busy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5" />
                  )}
                  <span>一键浏览器授权连接 Cloudflare</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowTokenForm((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                >
                  <KeyRound className="h-3 w-3" />
                  <span>API Token 绑定</span>
                  {showTokenForm ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                </button>
              </div>
            )
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {status?.localCliAvailable && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleConnectCli()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3.5 py-1.5 text-[11.5px] font-semibold text-white shadow-sm transition hover:opacity-90 disabled:opacity-60"
                >
                  {busy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Terminal className="h-3.5 w-3.5" />
                  )}
                  <span>
                    一键复用本机 gh 登录
                    {status.localCliAccount ? ` (${status.localCliAccount})` : ''}
                  </span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowTokenForm((v) => !v)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[11px] font-medium transition ${
                  status?.localCliAvailable
                    ? 'border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                    : 'bg-[var(--accent-solid)] font-semibold text-white hover:opacity-90'
                }`}
              >
                <KeyRound className="h-3.5 w-3.5" />
                <span>使用 GitHub PAT 连接</span>
                {showTokenForm ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
              </button>
            </div>
          )}

          {/* Optional Token Fallback Form */}
          {(showTokenForm || (id === 'github' && !status?.localCliAvailable && !loading)) && !waitingOAuth && (
            <form
              onSubmit={(e) => void handleConnectToken(e)}
              className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 p-2.5"
            >
              <div className="flex items-center justify-between gap-2 text-[10.5px] text-[var(--text-muted)]">
                <span>令牌将加密保存在你本机，不会上传到 VPS</span>
                <button
                  type="button"
                  onClick={() => void openExternalPath(brand.tokenUrl)}
                  className="inline-flex items-center gap-1 text-[var(--accent)] hover:underline"
                >
                  <ExternalLink className="h-3 w-3" />
                  <span>{brand.tokenUrlLabel}</span>
                </button>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="password"
                  value={tokenInput}
                  onChange={(e) => setTokenInput(e.target.value)}
                  placeholder={brand.tokenPlaceholder}
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
                <button
                  type="submit"
                  disabled={busy || !tokenInput.trim()}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-[11px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                >
                  {busy && <Loader2 className="h-3 w-3 animate-spin" />}
                  <span>验证并连接</span>
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {/* Error Notice */}
      {errorMsg && (
        <div className="mt-2.5 flex items-start gap-1.5 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-400">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="break-all leading-relaxed">{errorMsg}</span>
        </div>
      )}
    </div>
  );
};
