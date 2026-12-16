import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './index.css';

interface ErrorBoundaryState {
  error: Error | null;
}

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[TheTeam UI Crash]', error, info.componentStack);
  }

  render(): React.ReactNode {
    if (this.state.error) {
      return (
        <div className="flex min-h-[100dvh] w-full items-center justify-center bg-[#0B0B0E] p-6 text-[#ECEEF2]">
          <div className="w-full max-w-lg rounded-2xl border border-rose-500/35 bg-[#14161E] p-6 shadow-2xl">
            <div className="text-sm font-semibold text-rose-300">界面渲染遇到异常</div>
            <p className="mt-2 text-xs leading-relaxed text-[#9BA3B4]">
              后台任务与对话数据不受影响，你可以直接重新加载界面恢复工作。
            </p>
            <pre className="mt-3 max-h-40 overflow-auto rounded-lg border border-white/10 bg-black/40 p-3 font-mono text-[11px] text-rose-200 whitespace-pre-wrap break-words">
              {this.state.error.message || String(this.state.error)}
            </pre>
            <div className="mt-4 flex items-center gap-2">
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="rounded-lg bg-sky-500 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-sky-400"
              >
                重新加载界面
              </button>
              <button
                type="button"
                onClick={() => this.setState({ error: null })}
                className="rounded-lg border border-white/15 px-3.5 py-1.5 text-xs text-[#C7CEDD] hover:bg-white/5"
              >
                尝试直接恢复
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

(window as unknown as { __TT_MARK_BOOTED?: () => void }).__TT_MARK_BOOTED?.();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </React.StrictMode>,
);
