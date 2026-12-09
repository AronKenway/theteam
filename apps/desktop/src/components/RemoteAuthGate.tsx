import React, { useEffect, useState } from 'react';
import { KeyRound, Loader2, ShieldCheck, Smartphone, Sparkles } from 'lucide-react';
import { daemonApi } from '../lib/api';

interface RemoteAuthGateProps {
  onAuthenticated: (deviceLabel?: string) => void;
}

/**
 * Full-screen mobile-friendly pairing screen rendered ONLY when The Team is opened
 * in a remote browser (phone / iPad / another PC) without an active paired session cookie.
 * Supports:
 * 1. Automatic one-click QR pairing (`/?pair=<token>` in URL — immediately stripped from history)
 * 2. Manual 6-digit pairing code displayed in PC Settings -> 手机 / 多端
 */
export const RemoteAuthGate: React.FC<RemoteAuthGateProps> = ({ onAuthenticated }) => {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [autoPairing, setAutoPairing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Auto-consume ?pair=<token> from QR code scan
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const pairToken = params.get('pair')?.trim();
    if (!pairToken) return;

    // Immediately scrub token from browser URL bar & history
    params.delete('pair');
    const cleanQuery = params.toString();
    const cleanUrl = `${window.location.pathname}${cleanQuery ? `?${cleanQuery}` : ''}${window.location.hash}`;
    window.history.replaceState({}, '', cleanUrl);

    setAutoPairing(true);
    setError(null);
    daemonApi
      .pairRemoteDevice({ pairToken })
      .then((res) => {
        onAuthenticated(res.session?.label);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : '二维码配对失败，请刷新二维码或输入 6 位配对码。');
      })
      .finally(() => {
        setAutoPairing(false);
      });
  }, [onAuthenticated]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = code.replace(/\D/g, '');
    if (cleaned.length !== 6) {
      setError('请输入电脑设置页显示的 6 位数字配对码');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await daemonApi.pairRemoteDevice({ code: cleaned });
      onAuthenticated(res.session?.label);
    } catch (err) {
      setError(err instanceof Error ? err.message : '配对失败，请确认配对码未过期');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-[100dvh] w-full flex-col items-center justify-center bg-[var(--bg-canvas)] px-5 py-8 text-[var(--text-primary)]">
      <div className="w-full max-w-sm space-y-6 rounded-3xl border border-[var(--border-strong)] bg-[var(--bg-popover)] p-6 shadow-2xl">
        <div className="flex flex-col items-center text-center">
          <div className="mb-3 flex h-14 w-14 items-center justify-center rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-card)] shadow-[0_0_24px_rgba(92,198,252,0.2)]">
            <Sparkles className="h-7 w-7 text-[var(--accent)]" />
          </div>
          <h1 className="text-lg font-semibold tracking-tight">奇迹小组 · 远程连接</h1>
          <p className="mt-1 text-xs leading-relaxed text-[var(--text-muted)]">
            私有安全网关已保护你的本机工作台，仅限你本人配对的设备访问
          </p>
        </div>

        {autoPairing ? (
          <div className="flex flex-col items-center gap-3 py-6">
            <Loader2 className="h-7 w-7 animate-spin text-[var(--accent)]" />
            <div className="text-xs text-[var(--text-secondary)]">正在验证扫码令牌并建立加密会话...</div>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            <label className="block space-y-2">
              <span className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
                <KeyRound className="h-3.5 w-3.5 text-[var(--accent)]" />
                <span>输入电脑端 6 位配对码</span>
              </span>
              <input
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="000000"
                className="w-full rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-input)] px-4 py-3.5 text-center font-mono text-2xl font-bold tracking-[0.4em] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              />
            </label>

            {error && (
              <div className="rounded-xl border border-rose-500/35 bg-rose-500/12 px-3 py-2 text-xs text-rose-200">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={busy || code.replace(/\D/g, '').length !== 6}
              className="flex w-full items-center justify-center gap-2 rounded-2xl bg-[var(--accent-solid)] py-3 text-sm font-semibold text-white shadow-sm transition hover:opacity-90 disabled:opacity-45"
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
              <span>{busy ? '正在配对...' : '安全配对并进入工作台'}</span>
            </button>
          </form>
        )}

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3.5 text-[11px] leading-relaxed text-[var(--text-muted)]">
          <div className="mb-1 flex items-center gap-1.5 font-medium text-[var(--text-secondary)]">
            <Smartphone className="h-3.5 w-3.5 text-emerald-400" />
            <span>如何获取二维码 / 配对码？</span>
          </div>
          在电脑端打开奇迹小组 → 左下角「设置」→「手机 / 多端」，用手机相机扫描二维码即可免输入秒登，或输入页面上的 6 位配对码。
        </div>
      </div>
    </div>
  );
};
