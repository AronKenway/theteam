import React, { useCallback, useEffect, useState } from 'react';
import QRCode from 'qrcode';
import type { RemoteAccessStatus } from '@theteam/shared';
import {
  Check,
  Copy,
  Globe,
  KeyRound,
  Loader2,
  LogOut,
  QrCode,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Terminal,
  Trash2,
  Wifi,
} from 'lucide-react';
import { copyTextToClipboard, daemonApi } from '../lib/api';

interface RemoteAccessPanelProps {
  remoteMode: 'local' | 'remote';
  remoteDeviceLabel?: string;
  onLogoutRemote?: () => Promise<void>;
}

export const RemoteAccessPanel: React.FC<RemoteAccessPanelProps> = ({
  remoteMode,
  remoteDeviceLabel,
  onLogoutRemote,
}) => {
  const [status, setStatus] = useState<RemoteAccessStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedHost, setSelectedHost] = useState<string>('');
  const [portInput, setPortInput] = useState<string>('47822');
  const [publicUrlInput, setPublicUrlInput] = useState<string>('');
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [confirmRotate, setConfirmRotate] = useState(false);

  const loadStatus = useCallback(async (preferredHost?: string) => {
    if (remoteMode === 'remote') return;
    setLoading(true);
    setError(null);
    try {
      const res = await daemonApi.getRemoteAccessStatus(preferredHost || undefined);
      setStatus(res.status);
      setPortInput(String(res.status.port));
      setPublicUrlInput(res.status.customPublicUrl || '');
      setSelectedHost((prev) => {
        if (preferredHost) return preferredHost;
        if (prev && res.status.addresses.some((a) => a.address === prev)) return prev;
        return res.status.addresses[0]?.address || '';
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载远程访问状态失败');
    } finally {
      setLoading(false);
    }
  }, [remoteMode]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  // Generate offline QR code SVG/PNG data URL whenever pairingUrl updates
  useEffect(() => {
    const url = status?.pairingUrl;
    if (!url) {
      setQrDataUrl('');
      return;
    }
    let active = true;
    QRCode.toDataURL(url, {
      width: 220,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: { dark: '#0f172a', light: '#ffffff' },
    })
      .then((dataUrl) => {
        if (active) setQrDataUrl(dataUrl);
      })
      .catch(() => {
        if (active) setQrDataUrl('');
      });
    return () => {
      active = false;
    };
  }, [status?.pairingUrl]);

  const handleCopy = async (key: string, text: string) => {
    await copyTextToClipboard(text);
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
  };

  const handleToggleEnabled = async () => {
    if (!status) return;
    setSaving(true);
    setError(null);
    try {
      const res = await daemonApi.updateRemoteAccessConfig({ enabled: !status.enabled });
      setStatus(res.status);
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换远程访问状态失败');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveNetworkConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    const portNum = Number(portInput.trim());
    setSaving(true);
    setError(null);
    try {
      const res = await daemonApi.updateRemoteAccessConfig({
        port: portNum,
        customPublicUrl: publicUrlInput.trim(),
      });
      setStatus(res.status);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存配置失败');
    } finally {
      setSaving(false);
    }
  };

  const handleRefreshCode = async () => {
    setError(null);
    try {
      const res = await daemonApi.generateRemotePairingCode();
      setStatus(res.status);
    } catch (err) {
      setError(err instanceof Error ? err.message : '刷新配对码失败');
    }
  };

  const handleRotateSecret = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await daemonApi.rotateRemoteAccessSecret();
      setStatus(res.status);
      setConfirmRotate(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : '重置密钥失败');
    } finally {
      setSaving(false);
    }
  };

  const handleKickDevice = async (sessionId: string) => {
    setError(null);
    try {
      const res = await daemonApi.revokeRemoteDeviceSession(sessionId);
      setStatus(res.status);
    } catch (err) {
      setError(err instanceof Error ? err.message : '移除设备失败');
    }
  };

  // Remote browser view: cannot change host gateway config for security, only logout current device
  if (remoteMode === 'remote') {
    return (
      <div className="space-y-4">
        <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/8 p-4">
          <div className="flex items-center gap-2 text-sm font-semibold text-emerald-300">
            <ShieldCheck className="h-4 w-4" />
            <span>已通过个人安全网关连接至主力机</span>
          </div>
          <p className="mt-1.5 text-xs leading-relaxed text-[var(--text-secondary)]">
            当前设备：{remoteDeviceLabel || '已配对浏览器'}。为确保宿主机安全，网关开关、端口设置和配对密钥仅可在电脑桌面端修改。
          </p>
          {onLogoutRemote && (
            <button
              type="button"
              onClick={() => void onLogoutRemote()}
              className="mt-3 inline-flex items-center gap-1.5 rounded-xl border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-500/25"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>退出本机登录状态</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  const formattedCode = status?.pairingCode?.code
    ? `${status.pairingCode.code.slice(0, 3)} ${status.pairingCode.code.slice(3)}`
    : '';

  return (
    <div className="space-y-5">
      {error && (
        <div className="rounded-xl border border-rose-500/35 bg-rose-500/12 px-3.5 py-2.5 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* Master Toggle Card */}
      <div className="rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-card)]/80 p-4">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2">
              <Wifi className="h-4 w-4 text-[var(--accent)]" />
              <span className="text-sm font-semibold text-[var(--text-primary)]">
                局域网 / 手机多端远程控制台
              </span>
              {status?.running ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  运行中 :{status.port}
                </span>
              ) : (
                <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2 py-0.5 text-[10px] text-[var(--text-muted)]">
                  未开启
                </span>
              )}
            </div>
            <p className="text-xs leading-relaxed text-[var(--text-muted)]">
              开启后在独立认证端口提供个人网页工作台（与桌面端 47821 隔离，热开关不打断当前对话）。手机扫码即可与本机实时同步对话、审批权限、看算力进度与实验记录本。
            </p>
          </div>

          <button
            type="button"
            disabled={loading || saving || !status}
            onClick={() => void handleToggleEnabled()}
            className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full border transition ${
              status?.enabled
                ? 'border-emerald-400/60 bg-emerald-500/80'
                : 'border-[var(--border-strong)] bg-[var(--bg-hover)]'
            } disabled:opacity-50`}
          >
            <span
              className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition ${
                status?.enabled ? 'translate-x-6' : 'translate-x-1'
              }`}
            />
          </button>
        </div>

        {status?.lastError && (
          <div className="mt-3 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
            启动异常：{status.lastError}
          </div>
        )}

        {status && !status.webDistAvailable && (
          <div className="mt-3 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
            提示：未检测到静态前端包（开发模式下请先运行一次 <code className="font-mono">pnpm --filter @theteam/desktop build</code>）。
          </div>
        )}
      </div>

      {/* QR Code + 6-Digit Pairing Card (when running) */}
      {status?.running && (
        <div className="grid grid-cols-1 gap-4 rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-card)]/60 p-4 md:grid-cols-[220px_1fr]">
          {/* QR Box */}
          <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3">
            {qrDataUrl ? (
              <div className="rounded-xl bg-white p-2 shadow-lg">
                <img src={qrDataUrl} alt="手机扫码配对二维码" className="h-[180px] w-[180px]" />
              </div>
            ) : (
              <div className="flex h-[180px] w-[180px] items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] text-xs text-[var(--text-muted)]">
                <QrCode className="h-8 w-8 opacity-40" />
              </div>
            )}
            <span className="text-center text-[10.5px] text-[var(--text-muted)]">
              手机相机 / 微信扫码，免输密码秒连
            </span>
          </div>

          {/* URL, Interface Selector & 6-Digit Code */}
          <div className="flex min-w-0 flex-col justify-between space-y-3">
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--text-primary)]">本机局域网访问地址</span>
                <button
                  type="button"
                  onClick={() => void loadStatus(selectedHost)}
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
                  <span>刷新网卡与二维码</span>
                </button>
              </div>

              {status.addresses.length > 0 && !status.customPublicUrl && (
                <select
                  value={selectedHost}
                  onChange={(e) => {
                    const nextHost = e.target.value;
                    setSelectedHost(nextHost);
                    void loadStatus(nextHost);
                  }}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                >
                  {status.addresses.map((a) => (
                    <option key={a.address} value={a.address} className="bg-[#141923] text-slate-100">
                      {a.recommended ? '★ ' : ''}
                      {a.name} — {a.url}
                    </option>
                  ))}
                </select>
              )}

              {status.primaryUrl && (
                <div className="flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-2">
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-[var(--accent)]">
                    {status.primaryUrl}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopy('url', status.primaryUrl!)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--bg-hover)] px-2 py-1 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-active)]"
                  >
                    {copiedKey === 'url' ? (
                      <Check className="h-3 w-3 text-emerald-400" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    <span>{copiedKey === 'url' ? '已复制' : '复制网址'}</span>
                  </button>
                </div>
              )}
            </div>

            {/* 6-Digit Pairing Code */}
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-3.5 py-2.5">
              <div>
                <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                  <KeyRound className="h-3 w-3 text-amber-400" />
                  <span>一次性 6 位配对码（5 分钟有效）</span>
                </div>
                <div className="mt-0.5 font-mono text-xl font-bold tracking-[0.22em] text-[var(--text-primary)]">
                  {formattedCode || '------'}
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleRefreshCode()}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-hover)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent)]"
              >
                <RefreshCw className="h-3 w-3" />
                <span>换一个配对码</span>
              </button>
            </div>

            <div className="flex items-start gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 px-3 py-2 text-[11px] text-[var(--text-muted)]">
              <Smartphone className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
              <span>
                <strong className="text-[var(--text-secondary)]">变身手机 App：</strong>
                iPhone Safari 扫码后点底部「分享 → 添加到主屏幕」，安卓 Chrome 点「添加到主屏幕」，以后直接桌面全屏打开，30 天免重登。
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Port & Optional Public URL (Phase 2 ready) */}
      <form
        onSubmit={(e) => void handleSaveNetworkConfig(e)}
        className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/40 p-4"
      >
        <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
          <Globe className="h-3.5 w-3.5 text-[var(--accent)]" />
          <span>端口与公网映射预留（二期域名 / Cloudflare Tunnel / 校内 NAS 可直接填这里）</span>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[140px_1fr]">
          <label className="block space-y-1 text-xs">
            <span className="text-[var(--text-secondary)]">远程网关端口</span>
            <input
              type="number"
              min={1024}
              max={65535}
              value={portInput}
              onChange={(e) => setPortInput(e.target.value)}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-1.5 font-mono text-xs outline-none focus:border-[var(--accent)]"
            />
          </label>
          <label className="block space-y-1 text-xs">
            <span className="text-[var(--text-secondary)]">自定义访问地址（可选，留空默认局域网 IP）</span>
            <input
              type="text"
              value={publicUrlInput}
              onChange={(e) => setPublicUrlInput(e.target.value)}
              placeholder="例如 https://team.yourdomain.com 或 http://10.101.8.6:47822"
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-1.5 font-mono text-xs outline-none focus:border-[var(--accent)]"
            />
          </label>
        </div>

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-3.5 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
          >
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>保存并应用</span>
          </button>
        </div>
      </form>

      {/* Windows Firewall Helper */}
      {status && (
        <div className="space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/40 p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
              <Terminal className="h-3.5 w-3.5 text-sky-400" />
              <span>如果手机连不上：一行命令放行 Windows 局域网防火墙</span>
            </div>
            <button
              type="button"
              onClick={() => void handleCopy('fw', status.windowsFirewallCommand)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-hover)] px-2 py-1 text-[11px] hover:border-[var(--accent)]"
            >
              {copiedKey === 'fw' ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
              <span>{copiedKey === 'fw' ? '已复制命令' : '复制命令'}</span>
            </button>
          </div>
          <pre className="overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 font-mono text-[11px] text-[var(--text-secondary)]">
            {status.windowsFirewallCommand}
          </pre>
          <p className="text-[11px] text-[var(--text-muted)]">
            以管理员身份打开 PowerShell 粘贴运行一次即可（仅放行「专用网络 / Private」，不放行公共 Wi-Fi）。
          </p>
        </div>
      )}

      {/* Paired Devices & Revoke All */}
      {status && (
        <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/40 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
              <span>已配对的远程设备（{status.sessions.length}）</span>
            </div>

            {confirmRotate ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleRotateSecret()}
                  className="inline-flex items-center gap-1 rounded-lg border border-rose-500/50 bg-rose-500/20 px-2.5 py-1 text-[11px] font-medium text-rose-200 hover:bg-rose-500/30"
                >
                  确认重置并踢出全部设备
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmRotate(false)}
                  className="rounded-lg px-2 py-1 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                >
                  取消
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmRotate(true)}
                className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-300 hover:bg-rose-500/20"
              >
                <ShieldAlert className="h-3.5 w-3.5" />
                <span>重置密钥 · 踢出全部设备</span>
              </button>
            )}
          </div>

          {status.sessions.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border-subtle)] py-4 text-center text-xs text-[var(--text-muted)]">
              当前还没有已配对的手机或浏览器设备。
            </div>
          ) : (
            <div className="space-y-1.5">
              {status.sessions.map((s) => (
                <div
                  key={s.id}
                  className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-3 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium text-[var(--text-primary)]">{s.label}</div>
                    <div className="mt-0.5 flex items-center gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
                      <span>{s.ip}</span>
                      <span>·</span>
                      <span>
                        最近活跃{' '}
                        {new Date(s.lastSeenAt).toLocaleString('zh-CN', {
                          month: '2-digit',
                          day: '2-digit',
                          hour: '2-digit',
                          minute: '2-digit',
                          hour12: false,
                        })}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleKickDevice(s.id)}
                    title="移除该设备并立即断开连接"
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-muted)] hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-300"
                  >
                    <Trash2 className="h-3 w-3" />
                    <span>踢出</span>
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
