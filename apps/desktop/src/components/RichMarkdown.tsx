import React, { memo, useEffect, useId, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import mermaid from 'mermaid';
import { Check, Copy } from 'lucide-react';
import { HANDOFF_END_MARKER, HANDOFF_START_MARKER } from '@theteam/shared';
import { openExternalPath } from '../lib/api';

function MermaidBlock({ chart }: { chart: string }) {
  const id = useId().replace(/:/g, '');
  const [svg, setSvg] = useState<string>('');
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const isDark =
      document.documentElement.getAttribute('data-prism-theme') === 'obsidian' ||
      document.documentElement.getAttribute('data-prism-theme') === 'warm-dark';
    mermaid.initialize({
      startOnLoad: false,
      theme: isDark ? 'dark' : 'neutral',
      securityLevel: 'strict',
    });
    mermaid
      .render(`mh-mermaid-${id}`, chart)
      .then((res) => {
        if (active) {
          setSvg(res.svg);
          setErr(null);
        }
      })
      .catch((e) => {
        if (active) setErr(e instanceof Error ? e.message : String(e));
      });
    return () => {
      active = false;
    };
  }, [chart, id]);

  if (err) {
    return (
      <pre className="my-3 overflow-x-auto rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-300">
        {chart}
      </pre>
    );
  }

  return (
    <div
      className="my-3 flex justify-center overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);

  if (language === 'mermaid') {
    return <MermaidBlock chart={code} />;
  }

  const handleCopy = async () => {
    await navigator.clipboard?.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="group my-3 max-w-full overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-code)] text-[#E6EAF2] shadow-sm">
      <div className="flex items-center justify-between border-b border-white/10 px-3.5 py-1.5 text-[11px] text-[#8E96A8]">
        <span className="font-mono uppercase tracking-wider">{language || 'text'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/5 px-2 py-0.5 text-[10px] text-[#D8DFEC] transition hover:bg-white/10"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="max-w-full overflow-x-auto p-3.5 text-[13px] leading-relaxed">
        <code>{code}</code>
      </pre>
    </div>
  );
}

const REMARK_PLUGINS = [remarkGfm, remarkMath];
const REHYPE_PLUGINS = [rehypeKatex];

// Keep component references module-stable so ReactMarkdown never unmounts/remounts
// <code>, <pre>, <a>, or <table> DOM nodes across re-renders (which would collapse user text selection).
const MARKDOWN_COMPONENTS: Components = {
  pre({ children }) {
    const child = React.Children.toArray(children)[0];
    if (React.isValidElement<{ className?: string; children?: React.ReactNode }>(child)) {
      const codeClass = child.props?.className || '';
      const match = /language-([\w-]+)/.exec(codeClass);
      const raw = child.props?.children;
      const text = (Array.isArray(raw) ? raw.join('') : String(raw ?? '')).replace(/\n$/, '');
      return <CodeBlock language={match?.[1] || ''} code={text} />;
    }
    return (
      <pre className="my-3 max-w-full overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3.5 text-[13px] leading-relaxed text-[#E6EAF2]">
        {children}
      </pre>
    );
  },
  code({ className: codeClass, children, ...props }) {
    return (
      <code className={codeClass} {...props}>
        {children}
      </code>
    );
  },
  a({ href, children, ...props }) {
    const isExternal = Boolean(href && /^(?:https?:|mailto:|file:)/i.test(href));
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => {
          if (isExternal && href) {
            e.preventDefault();
            void openExternalPath(href);
          }
        }}
        {...props}
      >
        {children}
      </a>
    );
  },
  table({ children, ...props }) {
    return (
      <div className="my-3 max-w-full overflow-x-auto rounded-lg">
        <table {...props}>{children}</table>
      </div>
    );
  },
};

export const RichMarkdown: React.FC<{ content: string; className?: string }> = memo(
  ({ content, className = '' }) => {
    const cleaned = content
      .replace(HANDOFF_START_MARKER, '\n> **已自动归档至 Handoff 交接摘要（旧版已同步至 `handoff-log.md`）**\n\n')
      .replace(HANDOFF_END_MARKER, '\n');

    return (
      <div className={`harness-prose min-w-0 max-w-full ${className}`}>
        <ReactMarkdown
          remarkPlugins={REMARK_PLUGINS}
          rehypePlugins={REHYPE_PLUGINS}
          components={MARKDOWN_COMPONENTS}
        >
          {cleaned}
        </ReactMarkdown>
      </div>
    );
  },
);
RichMarkdown.displayName = 'RichMarkdown';
