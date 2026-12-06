import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type RFB from '@novnc/novnc';
import {
  CheckCircle2,
  ClipboardPaste,
  Globe,
  KeyRound,
  Loader2,
  Maximize2,
  Minimize2,
  Minus,
  RotateCw,
  Send,
  X,
} from 'lucide-react';
import type { VpsBrowserSessionInfo, VpsClaudeLoginState, VpsProfile } from '@theteam/shared';
import { daemonApi, getDaemonUrl } from '../lib/api';

interface VpsBrowserFloatProps {
  open: boolean;
  minimized: boolean;
  profile: VpsProfile | null;
  session: VpsBrowserSessionInfo | null;
  launching: boolean;
  launchError: string | null;
  loginState: VpsClaudeLoginState | null;
  onMinimize: () => void;
  onCloseAndTerminate: () => Promise<void>;
  onRestartSession: () => Promise<void>;
  onSubmitLoginCode?: (code: string) => Promise<void>;
  onCancelLogin?: () => Promise<void>;
  onClearLoginBanner?: () => void;
}

export const VpsBrowserFloat: React.FC<VpsBrowserFloatProps> = ({
  open,
  minimized,
  profile,
  session,
  launching,
  launchError,
  loginState,
  onMinimize,
  onCloseAndTerminate,
  onRestartSession,
  onSubmitLoginCode,
  onCancelLogin,
  onClearLoginBanner,
}) => {
  const screenRef = useRef<HTMLDivElement | null>(null);
  const rfbRef = useRef<RFB | null>(null);

  const [connState, setConnState] = useState<'idle' | 'connecting' | 'connected' | 'disconnected'>('idle');
  const [connDetail, setConnDetail] = useState('');
  const [urlInput, setUrlInput] = useState('https://claude.ai');
  const [clipboardNotice, setClipboardNotice] = useState<string | null>(null);
  const [codeInput, setCodeInput] = useState('');
  const [submittingCode, setSubmittingCode] = useState(false);

  // Floating window geometry (draggable + resizable)
  const [maximized, setMaximized] = useState(false);
  const [box, setBox] = useState(() => {
    const w = Math.min(1080, Math.max(760, Math.round(window.innerWidth * 0.74)));
    const h = Math.min(760, Math.max(540, Math.round(window.innerHeight * 0.78)));
    return {
      x: Math.max(24, Math.round((window.innerWidth - w) / 2)),
      y: Math.max(24, Math.round((window.innerHeight - h) / 2)),
      w,
      h,
    };
  });

  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const resizeRef = useRef<{ startX: number; startY: number; origW: number; origH: number } | null>(null);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (dragRef.current) {
        const dx = e.clientX - dragRef.current.startX;
        const dy = e.clientY - dragRef.current.startY;
        setBox((prev) => ({
          ...prev,
          x: Math.max(8, Math.min(window.innerWidth - 200, dragRef.current!.origX + dx)),
          y: Math.max(8, Math.min(window.innerHeight - 100, dragRef.current!.origY + dy)),
        }));
      } else if (resizeRef.current) {
        const dx = e.clientX - resizeRef.current.startX;
        const dy = e.clientY - resizeRef.current.startY;
        setBox((prev) => ({
          ...prev,
          w: Math.max(640, Math.min(window.innerWidth - prev.x - 12, resizeRef.current!.origW + dx)),
          h: Math.max(440, Math.min(window.innerHeight - prev.y - 12, resizeRef.current!.origH + dy)),
        }));
      }
    };
    const onUp = () => {
      dragRef.current = null;
      resizeRef.current = null;
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  // Connect noVNC RFB when session is ready
  useEffect(() => {
    if (!open || !session || session.status !== 'ready') {
      if (rfbRef.current) {
        try {
          rfbRef.current.disconnect();
        } catch {
          // ignore
        }
        rfbRef.current = null;
      }
      setConnState('idle');
      return;
    }

    let cancelled = false;
    setConnState('connecting');
    setConnDetail('');

    void (async () => {
      try {
        const [baseHttp, novncMod] = await Promise.all([getDaemonUrl(), import('@novnc/novnc')]);
        if (cancelled || !screenRef.current) return;
        const RfbCtor = novncMod.default;
        const wsBase = baseHttp.replace(/^http/i, 'ws');
        const wsUrl = `${wsBase}${session.wsPath}`;

        const rfb = new RfbCtor(screenRef.current, wsUrl, {
          credentials: session.vncPassword ? { password: session.vncPassword } : undefined,
          shared: true,
        });
        rfb.scaleViewport = true;
        rfb.resizeSession = true;
        rfb.clipViewport = false;
        rfb.focusOnClick = true;
        rfb.background = '#0d1017';
        rfb.qualityLevel = 7;
        rfb.compressionLevel = 2;

        rfb.addEventListener('connect', () => {
          if (cancelled) return;
          setConnState('connected');
          setConnDetail('');
        });

        rfb.addEventListener('disconnect', (ev) => {
          if (cancelled) return;
          setConnState('disconnected');
          const clean = Boolean(ev.detail?.clean);
          setConnDetail(clean ? '会话已断开' : '连接中断，可点击右上角重启会话');
        });

        rfb.addEventListener('credentialsrequired', () => {
          if (session.vncPassword) {
            rfb.sendCredentials({ password: session.vncPassword });
          }
        });

        // Auto-sync VPS browser clipboard -> local Windows clipboard
        rfb.addEventListener('clipboard', (ev) => {
          const text = typeof ev.detail?.text === 'string' ? ev.detail.text : '';
          if (text && navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(text).catch(() => {});
          }
        });

        rfbRef.current = rfb;
      } catch (err) {
        if (!cancelled) {
          setConnState('disconnected');
          setConnDetail(err instanceof Error ? err.message : String(err));
        }
      }
    })();

    return () => {
      cancelled = true;
      if (rfbRef.current) {
        try {
          rfbRef.current.disconnect();
        } catch {
          // ignore
        }
        rfbRef.current = null;
      }
    };
  }, [open, session?.sessionId, session?.status, session?.wsPath, session?.vncPassword]);

  const handleSyncClipboardToVps = useCallback(async () => {
    if (!rfbRef.current) return;
    try {
      const text = await navigator.clipboard.readText();
      if (!text) {
        setClipboardNotice('本机剪贴板为空');
      } else {
        rfbRef.current.clipboardPasteFrom(text);
        setClipboardNotice('已同步到 VPS，在网页内按 Ctrl+V 粘贴');
      }
    } catch {
      setClipboardNotice('无法读取本机剪贴板');
    }
    window.setTimeout(() => setClipboardNotice(null), 2600);
  }, []);

  const handleOpenUrl = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!session) return;
      let target = urlInput.trim();
      if (!target) return;
      if (!/^https?:\/\//i.test(target)) {
        target = `https://${target}`;
        setUrlInput(target);
      }
      await daemonApi.openVpsBrowserUrl(session.sessionId, target).catch(() => {});
    },
    [session, urlInput],
  );

  if (!open) return null;

  const panelStyle: React.CSSProperties = maximized
    ? { left: 16, top: 16, width: 'calc(100vw - 32px)', height: 'calc(100vh - 32px)' }
    : { left: box.x, top: box.y, width: box.w, height: box.h };

  return createPortal(
    <div
      style={{
        ...panelStyle,
        display: minimized ? 'none' : 'flex',
      }}
      className="fixed z-[80] flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] shadow-[0_24px_80px_-16px_rgba(0,0,0,0.75)] backdrop-blur-xl"
    >
      {/* Draggable Header Bar */}
      <div
        onMouseDown={(e) => {
          if (maximized) return;
          if ((e.target as HTMLElement).closest('button, input, form')) return;
          dragRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            origX: box.x,
            origY: box.y,
          };
        }}
        className="flex shrink-0 cursor-move select-none items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/90 px-3 py-2 text-xs"
      >
        <div className="flex min-w-0 items-center gap-2">
          <Globe className="h-4 w-4 shrink-0 text-[var(--accent)]" />
          <span className="truncate font-semibold text-[var(--text-primary)]">
            VPS 内置浏览器
          </span>
          {profile && (
            <span className="hidden truncate rounded-full border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-muted)] sm:inline-block">
              {profile.name} · {session?.runAsUser || profile.runAsUser || profile.username}
            </span>
          )}
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
              connState === 'connected'
                ? 'bg-emerald-500/15 text-emerald-400'
                : launching || connState === 'connecting'
                  ? 'bg-sky-500/15 text-sky-400'
                  : 'bg-amber-500/15 text-amber-400'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                connState === 'connected'
                  ? 'bg-emerald-400'
                  : launching || connState === 'connecting'
                    ? 'animate-pulse bg-sky-400'
                    : 'bg-amber-400'
              }`}
            />
            {launching
              ? '启动中...'
              : connState === 'connected'
                ? 'VPS 纯净 IP 已连接'
                : connState === 'connecting'
                  ? '连接画面中...'
                  : '未连接'}
          </span>
        </div>

        {/* URL & Clipboard Toolbar */}
        <div className="flex items-center gap-1.5">
          {session && connState === 'connected' && (
            <>
              <form onSubmit={handleOpenUrl} className="hidden items-center gap-1 md:flex">
                <input
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder="输入网址在新标签页打开..."
                  className="w-48 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
                <button
                  type="submit"
                  title="在 VPS 浏览器中打开网址"
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-hover)] p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  <Send className="h-3 w-3" />
                </button>
              </form>
              <button
                type="button"
                onClick={() => void handleSyncClipboardToVps()}
                title="把本机剪贴板文字发送到 VPS 浏览器，随后在网页里按 Ctrl+V 即可粘贴（支持中文与验证码）"
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                <ClipboardPaste className="h-3 w-3" />
                同步剪贴板
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => void onRestartSession()}
            disabled={launching}
            title="重启并清理 VPS 浏览器会话（不影响正在进行的 AI 对话）"
            className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            <RotateCw className={`h-3.5 w-3.5 ${launching ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={() => setMaximized((v) => !v)}
            title={maximized ? '还原窗口大小' : '最大化浮窗'}
            className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {maximized ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            onClick={onMinimize}
            title="最小化到顶部（后台保活页面，不释放内存）"
            className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Minus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void onCloseAndTerminate()}
            title="关闭并释放 VPS 浏览器进程与内存"
            className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-rose-500/20 hover:text-rose-400"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Optional Clipboard Toast */}
      {clipboardNotice && (
        <div className="shrink-0 border-b border-[var(--border-subtle)] bg-sky-500/15 px-3 py-1 text-center text-[11px] text-sky-300">
          {clipboardNotice}
        </div>
      )}

      {/* One-Click Claude OAuth Login Guide Banner */}
      {loginState && (
        <div
          className={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2 text-xs ${
            loginState.status === 'completed'
              ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-300'
              : loginState.status === 'error'
                ? 'border-rose-500/35 bg-rose-500/12 text-rose-300'
                : 'border-amber-500/35 bg-amber-500/10 text-amber-200'
          }`}
        >
          <div className="flex min-w-0 items-center gap-2">
            {loginState.status === 'completed' ? (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
            ) : loginState.status === 'starting' || loginState.status === 'awaiting_browser' ? (
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-amber-300" />
            ) : (
              <KeyRound className="h-4 w-4 shrink-0 text-rose-400" />
            )}
            <span className="truncate font-medium">{loginState.message}</span>
          </div>

          <div className="flex items-center gap-2">
            {loginState.status === 'awaiting_browser' && loginState.needsCodeInput && onSubmitLoginCode && (
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!codeInput.trim() || submittingCode) return;
                  setSubmittingCode(true);
                  try {
                    await onSubmitLoginCode(codeInput.trim());
                    setCodeInput('');
                  } finally {
                    setSubmittingCode(false);
                  }
                }}
                className="flex items-center gap-1.5"
              >
                <input
                  value={codeInput}
                  onChange={(e) => setCodeInput(e.target.value)}
                  placeholder="粘贴页面授权码..."
                  className="w-44 rounded-lg border border-amber-400/40 bg-[var(--bg-input)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] outline-none"
                />
                <button
                  type="submit"
                  disabled={submittingCode || !codeInput.trim()}
                  className="rounded-lg bg-amber-500/25 px-2.5 py-1 text-[11px] font-medium text-amber-200 hover:bg-amber-500/35 disabled:opacity-50"
                >
                  提交
                </button>
              </form>
            )}

            {loginState.status === 'completed' ? (
              <button
                type="button"
                onClick={() => void onCloseAndTerminate()}
                className="rounded-lg bg-emerald-500/25 px-2.5 py-1 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-500/35"
              >
                完成并关闭浏览器省内存
              </button>
            ) : loginState.status === 'starting' || loginState.status === 'awaiting_browser' ? (
              onCancelLogin && (
                <button
                  type="button"
                  onClick={() => void onCancelLogin()}
                  className="rounded-lg border border-white/15 px-2 py-0.5 text-[11px] hover:bg-white/10"
                >
                  取消登录
                </button>
              )
            ) : (
              onClearLoginBanner && (
                <button
                  type="button"
                  onClick={onClearLoginBanner}
                  className="rounded-lg border border-white/15 px-2 py-0.5 text-[11px] hover:bg-white/10"
                >
                  收起提示
                </button>
              )
            )}
          </div>
        </div>
      )}

      {/* VNC Viewport Stage */}
      <div className="relative min-h-0 flex-1 overflow-hidden bg-[#0d1017]">
        <div ref={screenRef} className="h-full w-full" />

        {(launching || launchError || (connState !== 'connected' && !launching)) && (
          <div className="pointer-events-auto absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[#0d1017]/90 p-6 text-center text-xs text-[var(--text-secondary)]">
            {launching || connState === 'connecting' ? (
              <>
                <Loader2 className="h-7 w-7 animate-spin text-[var(--accent)]" />
                <div className="font-medium text-[var(--text-primary)]">
                  {launching ? '正在通过 SSH 加密隧道拉起 VPS 浏览器...' : '正在建立安全 RFB 画面流...'}
                </div>
                <div className="max-w-md text-[11px] text-[var(--text-muted)]">
                  全程走本地 SSH 隧道（零公网端口），关闭浮窗后将自动释放 VPS 内存。
                </div>
              </>
            ) : (
              <>
                <div className="max-w-lg rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-rose-300">
                  {launchError || connDetail || 'VPS 浏览器连接已断开'}
                </div>
                <button
                  type="button"
                  onClick={() => void onRestartSession()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-1.5 font-medium text-white hover:opacity-90"
                >
                  <RotateCw className="h-3.5 w-3.5" />
                  重新启动 VPS 浏览器
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {/* Bottom-Right Resize Grip */}
      {!maximized && (
        <div
          onMouseDown={(e) => {
            e.preventDefault();
            resizeRef.current = {
              startX: e.clientX,
              startY: e.clientY,
              origW: box.w,
              origH: box.h,
            };
          }}
          title="拖拽缩放浮窗大小"
          className="absolute bottom-0 right-0 z-10 h-4 w-4 cursor-nwse-resize"
          style={{
            background:
              'linear-gradient(135deg, transparent 50%, rgba(148,163,184,0.45) 50%, rgba(148,163,184,0.45) 65%, transparent 65%, transparent 78%, rgba(148,163,184,0.45) 78%)',
          }}
        />
      )}
    </div>,
    document.body,
  );
};
