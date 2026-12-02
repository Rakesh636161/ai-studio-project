import React, { useMemo, useState } from 'react';
import { marked, type Token, type Tokens } from 'marked';
import { Check, Copy } from 'lucide-react';

interface MarkdownViewProps {
  content: string;
  className?: string;
}

function sanitizeHref(href?: string | null): string | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('mailto:') ||
    trimmed.startsWith('/')
  ) {
    return trimmed;
  }
  return null;
}

function renderInlineTokens(tokens: Token[] | undefined, keyPrefix: string): React.ReactNode {
  if (!tokens || tokens.length === 0) return null;

  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (token.type) {
      case 'text': {
        const t = token as Tokens.Text;
        return t.tokens ? (
          <React.Fragment key={key}>{renderInlineTokens(t.tokens, key)}</React.Fragment>
        ) : (
          <React.Fragment key={key}>{t.text}</React.Fragment>
        );
      }
      case 'escape':
        return <React.Fragment key={key}>{(token as Tokens.Escape).text}</React.Fragment>;
      case 'strong':
        return (
          <strong key={key} className="font-bold text-slate-900 dark:text-slate-100">
            {renderInlineTokens((token as Tokens.Strong).tokens, key)}
          </strong>
        );
      case 'em':
        return (
          <em key={key} className="italic">
            {renderInlineTokens((token as Tokens.Em).tokens, key)}
          </em>
        );
      case 'del':
        return (
          <del key={key} className="line-through opacity-80">
            {renderInlineTokens((token as Tokens.Del).tokens, key)}
          </del>
        );
      case 'codespan':
        return (
          <code
            key={key}
            className="font-mono text-[11px] bg-slate-200/70 dark:bg-slate-800 px-1.5 py-0.5 rounded-md text-[#6D38E0] dark:text-purple-300 break-words"
          >
            {(token as Tokens.Codespan).text}
          </code>
        );
      case 'link': {
        const link = token as Tokens.Link;
        const safeHref = sanitizeHref(link.href);
        if (!safeHref) {
          return <React.Fragment key={key}>{renderInlineTokens(link.tokens, key)}</React.Fragment>;
        }
        return (
          <a
            key={key}
            href={safeHref}
            target={safeHref.startsWith('/') ? undefined : '_blank'}
            rel={safeHref.startsWith('/') ? undefined : 'noopener noreferrer'}
            className="text-[#7240DF] dark:text-purple-300 underline hover:opacity-80"
          >
            {renderInlineTokens(link.tokens, key)}
          </a>
        );
      }
      case 'br':
        return <br key={key} />;
      case 'html':
        return <React.Fragment key={key}>{(token as Tokens.HTML).text}</React.Fragment>;
      default:
        return (
          <React.Fragment key={key}>
            {'raw' in token ? String((token as any).raw) : ''}
          </React.Fragment>
        );
    }
  });
}

const CodeBlockView: React.FC<{ code: string; lang?: string }> = ({ code, lang }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    navigator.clipboard.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="my-2.5 rounded-xl overflow-hidden border border-slate-800 bg-slate-950 text-slate-100 shadow-inner">
      <div className="flex items-center justify-between px-3 py-1.5 bg-slate-900 border-b border-slate-800 text-[11px] font-mono text-slate-400">
        <span className="uppercase tracking-wider">{lang || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 text-slate-300 hover:text-white transition-colors cursor-pointer"
          aria-label="Copy code block"
        >
          {copied ? (
            <>
              <Check className="w-3 h-3 text-emerald-400" />
              <span className="text-emerald-400">Copied</span>
            </>
          ) : (
            <>
              <Copy className="w-3 h-3" />
              <span>Copy code</span>
            </>
          )}
        </button>
      </div>
      <pre className="p-3.5 overflow-x-auto font-mono text-[11.5px] leading-relaxed">
        <code>{code}</code>
      </pre>
    </div>
  );
};

function renderBlockTokens(tokens: Token[], keyPrefix = 'b'): React.ReactNode {
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (token.type) {
      case 'space':
        return null;
      case 'heading': {
        const h = token as Tokens.Heading;
        if (h.depth === 1) {
          return (
            <h1 key={key} className="text-base font-black text-slate-900 dark:text-slate-100 mt-3 mb-1.5">
              {renderInlineTokens(h.tokens, key)}
            </h1>
          );
        }
        if (h.depth === 2) {
          return (
            <h2 key={key} className="text-sm font-bold text-slate-900 dark:text-slate-100 mt-2.5 mb-1">
              {renderInlineTokens(h.tokens, key)}
            </h2>
          );
        }
        return (
          <h3 key={key} className="text-xs font-bold text-[#7240DF] dark:text-purple-300 mt-2 mb-1 uppercase tracking-wider">
            {renderInlineTokens(h.tokens, key)}
          </h3>
        );
      }
      case 'paragraph': {
        const p = token as Tokens.Paragraph;
        return (
          <p key={key} className="text-xs sm:text-sm leading-relaxed my-1.5 whitespace-pre-wrap break-words">
            {renderInlineTokens(p.tokens, key)}
          </p>
        );
      }
      case 'text': {
        const t = token as Tokens.Text;
        return (
          <p key={key} className="text-xs sm:text-sm leading-relaxed my-1 whitespace-pre-wrap break-words">
            {t.tokens ? renderInlineTokens(t.tokens, key) : t.text}
          </p>
        );
      }
      case 'code': {
        const c = token as Tokens.Code;
        return <CodeBlockView key={key} code={c.text} lang={c.lang} />;
      }
      case 'blockquote': {
        const bq = token as Tokens.Blockquote;
        return (
          <blockquote
            key={key}
            className="border-l-4 border-[#8150E8] pl-3 my-2 italic text-slate-600 dark:text-slate-300"
          >
            {renderBlockTokens(bq.tokens, key)}
          </blockquote>
        );
      }
      case 'list': {
        const l = token as Tokens.List;
        const ListTag = l.ordered ? 'ol' : 'ul';
        return (
          <ListTag
            key={key}
            start={l.ordered && typeof l.start === 'number' ? l.start : undefined}
            className={`${l.ordered ? 'list-decimal' : 'list-disc'} pl-5 my-1.5 space-y-1`}
          >
            {l.items.map((item, itemIdx) => (
              <li key={`${key}-li-${itemIdx}`} className="text-xs sm:text-sm leading-relaxed">
                {renderBlockTokens(item.tokens, `${key}-li-${itemIdx}`)}
              </li>
            ))}
          </ListTag>
        );
      }
      case 'table': {
        const tbl = token as Tokens.Table;
        return (
          <div key={key} className="overflow-x-auto my-2">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr>
                  {tbl.header.map((cell, ci) => (
                    <th
                      key={`${key}-th-${ci}`}
                      className="border border-slate-200 dark:border-slate-700 p-2 bg-slate-100 dark:bg-slate-800 font-bold text-left"
                    >
                      {renderInlineTokens(cell.tokens, `${key}-th-${ci}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {tbl.rows.map((row, ri) => (
                  <tr key={`${key}-tr-${ri}`}>
                    {row.map((cell, ci) => (
                      <td
                        key={`${key}-td-${ri}-${ci}`}
                        className="border border-slate-200 dark:border-slate-700 p-2 align-top"
                      >
                        {renderInlineTokens(cell.tokens, `${key}-td-${ri}-${ci}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }
      case 'hr':
        return <hr key={key} className="my-3 border-slate-200 dark:border-slate-700" />;
      case 'html':
        return (
          <p key={key} className="text-xs sm:text-sm leading-relaxed whitespace-pre-wrap break-words">
            {(token as Tokens.HTML).text}
          </p>
        );
      default:
        return (
          <p key={key} className="text-xs sm:text-sm leading-relaxed whitespace-pre-wrap break-words">
            {'raw' in token ? String((token as any).raw) : ''}
          </p>
        );
    }
  });
}

export const MarkdownView: React.FC<MarkdownViewProps> = ({ content, className = '' }) => {
  const tokens = useMemo(() => {
    if (!content) return [];
    try {
      return marked.lexer(content, { gfm: true, breaks: true });
    } catch {
      return [];
    }
  }, [content]);

  if (!content) return null;

  if (tokens.length === 0) {
    return <p className={`leading-relaxed whitespace-pre-wrap text-xs sm:text-sm ${className}`}>{content}</p>;
  }

  return (
    <div className={`max-w-none text-inherit leading-relaxed space-y-1.5 ${className}`}>
      {renderBlockTokens(tokens)}
    </div>
  );
};
