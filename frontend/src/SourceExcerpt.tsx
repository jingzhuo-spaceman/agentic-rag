import { Button } from '@astryxdesign/core/Button';
import { useClipboard } from '@astryxdesign/core/hooks';
import { Check, Copy, FileText } from 'lucide-react';
import { literalMatchParts } from './source-text.js';
import { sourceSection } from './shared.js';
import type { Source } from './shared.js';

export function CopyTextButton({ text, label }: { text: string; label: string }) {
  const { copy, isCopied } = useClipboard({ announce: '已复制' });
  return <Button label={label} tooltip={isCopied ? '已复制' : label} isIconOnly variant="ghost" size="sm"
    icon={isCopied ? <Check size={16} /> : <Copy size={16} />} onClick={() => void copy(text)} />;
}

export function MatchedText({ text, query }: { text: string; query: string }) {
  return <>{literalMatchParts(text, query).map(({ text: value, match }, index) => match ? <mark key={index}>{value}</mark> : value)}</>;
}

export function SourceExcerpt({ source, libraryLabel, citation, query }: { source: Source; libraryLabel: string; citation?: string; query?: string }) {
  const section = sourceSection(source);
  return <article className="source-excerpt">
    <header className="source-excerpt-heading">
      <FileText size={17} aria-hidden="true" />
      <section><p>{libraryLabel}</p><h3>{source.title}</h3></section>
      <CopyTextButton label="复制原文片段" text={source.text} />
    </header>
    {section && <p className="source-excerpt-section">{section}</p>}
    <figure className="source-excerpt-figure" data-cited={!!citation}>
      <figcaption>{citation ? `引用 ${citation} · 原文片段` : '原文片段'}</figcaption>
      <blockquote><p>{query ? <MatchedText text={source.text} query={query} /> : source.text}</p></blockquote>
    </figure>
  </article>;
}
