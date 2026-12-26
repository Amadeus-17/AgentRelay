import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { MarkdownText as GatewayMarkdownText, type MarkdownLink } from '../../../gateway/src/client/components/MarkdownText';
import { createMarkdownBlocksCache, markdownBlocks, type MarkdownBlocksCache } from '../../../gateway/src/client/markdown-blocks';

export type { MarkdownLink };

interface MarkdownMedia {
  renderImage?: ((src: string | undefined, alt: string) => ReactNode) | undefined;
  renderLink?: ((props: MarkdownLink) => ReactNode) | undefined;
}

function parseFencedCodeBlock(blockText: string): { lang: string; code: string } | null {
  const lines = blockText.split(/\r?\n/);
  const first = lines[0] ?? '';
  const open = /^( {0,3})(`{3,}|~{3,})([^\r\n]*)$/.exec(first);
  if (!open) return null;
  const indent = open[1]!.length;
  const fence = open[2]!;
  const fenceChar = fence[0]!;
  const info = open[3]!.trim();
  if (fenceChar === '`' && info.includes('`')) return null;
  const lang = info.split(/\s+/)[0] ?? '';
  if (lang.toLowerCase() === 'math') return null;

  const closePattern = new RegExp(`^ {0,3}${fenceChar}{${fence.length},}[ \\t]*$`);
  let closeIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (closePattern.test(lines[i]!)) {
      closeIndex = i;
      break;
    }
  }
  const stripIndent = (line: string) => {
    if (!indent) return line;
    let count = 0;
    while (count < indent && line[count] === ' ') count++;
    return line.slice(count);
  };
  if (closeIndex !== -1) {
    const rest = lines.slice(closeIndex + 1).filter(line => line.trim() !== '');
    if (rest.length > 0 && !rest.every(line => /^ {0,3}\[[^\]]+\]:\s/.test(line))) {
      return null;
    }
    return { lang, code: lines.slice(1, closeIndex).map(stripIndent).join('\n') };
  }
  return { lang, code: lines.slice(1).map(stripIndent).join('\n') };
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const copy = async () => {
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(code);
        ok = true;
      }
    } catch { /* Fallback below when Clipboard API is unavailable in WebView. */ }
    if (!ok) {
      try {
        const helper = document.createElement('textarea');
        helper.value = code;
        helper.setAttribute('readonly', '');
        helper.style.position = 'fixed';
        helper.style.opacity = '0';
        document.body.appendChild(helper);
        helper.select();
        ok = document.execCommand('copy');
        helper.remove();
      } catch { /* Ignore copy errors in restricted environments. */ }
    }
    if (ok) {
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    }
  };

  const displayLang = lang ? lang.toLowerCase() : 'code';
  return (
    <div className="dd-code-block">
      <div className="dd-code-head">
        <span className="dd-code-lang">{displayLang}</span>
        <button
          type="button"
          className="dd-code-copy"
          data-copied={copied || undefined}
          aria-label={copied ? '已复制代码' : '复制代码'}
          onClick={() => void copy()}
        >
          {copied ? (
            <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m5 12.5 4.2 4.2L19 7" />
            </svg>
          ) : (
            <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="9" y="9" width="11" height="11" rx="2.5" />
              <path d="M6 15H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1" />
            </svg>
          )}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre><code className={lang ? `language-${lang}` : undefined}>{code}</code></pre>
    </div>
  );
}

const MarkdownBlockView = memo(function MarkdownBlockView({ text, assistant, renderImage, renderLink }: {
  text: string; assistant: boolean;
} & MarkdownMedia) {
  const fenced = useMemo(() => parseFencedCodeBlock(text), [text]);
  if (fenced) return <CodeBlock lang={fenced.lang} code={fenced.code} />;
  return (
    <GatewayMarkdownText
      text={text}
      assistant={assistant}
      preserveDocument
      renderImage={renderImage}
      renderLink={renderLink}
    />
  );
});

export const MarkdownText = memo(function MarkdownText({ text, assistant = false, preserveDocument = false, renderImage, renderLink }: {
  text: string; assistant?: boolean; preserveDocument?: boolean;
} & MarkdownMedia) {
  const blocksCacheRef = useRef<MarkdownBlocksCache | null>(null);
  if (!blocksCacheRef.current) blocksCacheRef.current = createMarkdownBlocksCache();
  const blocks = useMemo(
    () => preserveDocument ? null : markdownBlocks(text, blocksCacheRef.current!),
    [preserveDocument, text],
  );
  if (!blocks) {
    return (
      <GatewayMarkdownText
        text={text}
        assistant={assistant}
        preserveDocument
        renderImage={renderImage}
        renderLink={renderLink}
      />
    );
  }
  return (
    <>
      {blocks.map(block => (
        <MarkdownBlockView
          key={block.offset}
          text={block.text}
          assistant={assistant}
          renderImage={renderImage}
          renderLink={renderLink}
        />
      ))}
    </>
  );
});
