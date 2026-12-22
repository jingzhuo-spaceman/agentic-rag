import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Drawer } from '@astryxdesign/core/Drawer';
import { Selector } from '@astryxdesign/core/Selector';
import { useMediaQuery } from '@astryxdesign/core/hooks';
import { BookOpen, ChevronRight, FileText, LoaderCircle, RefreshCw, Search, X } from 'lucide-react';
import { MatchedText, SourceExcerpt } from './SourceExcerpt.js';
import { errorText, request, sourceSection } from './shared.js';
import type { Source, User } from './shared.js';

type SearchSource = Source & { matchedLibraries?: string[] };

export function SearchWorkspace({ user }: { user: User }) {
  const [query, setQuery] = useState('');
  const [submittedQuery, setSubmittedQuery] = useState('');
  const [library, setLibrary] = useState('');
  const [sources, setSources] = useState<SearchSource[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [degraded, setDegraded] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [detail, setDetail] = useState<Source | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const searchRequest = useRef<AbortController | null>(null);
  const detailRequest = useRef<AbortController | null>(null);
  const readerHeading = useRef<HTMLHeadingElement>(null);
  const selectedButton = useRef<HTMLButtonElement>(null);
  const compactReader = useMediaQuery('(max-width: 62rem)');

  useEffect(() => () => {
    searchRequest.current?.abort();
    detailRequest.current?.abort();
  }, []);

  useEffect(() => {
    if (!compactReader && selected !== null) readerHeading.current?.focus({ preventScroll: true });
  }, [compactReader, selected]);

  async function search(value: string) {
    const submitted = value.trim();
    if (!submitted) return;
    searchRequest.current?.abort();
    detailRequest.current?.abort();
    const controller = new AbortController();
    searchRequest.current = controller;
    setSubmittedQuery(submitted);
    setSearching(true);
    setSearchError(null);
    setDegraded(false);
    setSources(null);
    setSelected(null);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(false);
    const params = new URLSearchParams({ q: submitted });
    if (library) params.set('library', library);
    try {
      const result = await request<{ sources: Source[]; retrieval?: { degraded: boolean } }>(`/api/search?${params}`, { signal: controller.signal });
      if (!controller.signal.aborted) {
        const merged = new Map<string, SearchSource>();
        result.sources.forEach((source) => {
          const key = `${source.title}\u0000${source.section}\u0000${source.text.trim().replace(/\s+/g, ' ')}`;
          const previous = merged.get(key);
          if (previous) {
            const libraries = new Set(previous.matchedLibraries ?? [previous.library]);
            libraries.add(source.library);
            previous.matchedLibraries = [...libraries];
          } else merged.set(key, { ...source, matchedLibraries: [source.library] });
        });
        setSources([...merged.values()]);
        setDegraded(!!result.retrieval?.degraded);
      }
    } catch (error) {
      if (!controller.signal.aborted) setSearchError(errorText(error));
    } finally {
      if (!controller.signal.aborted) setSearching(false);
    }
  }

  function submitSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void search(query);
  }

  async function openSource(source: SearchSource, index: number) {
    detailRequest.current?.abort();
    const controller = new AbortController();
    detailRequest.current = controller;
    setSelected(index);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    try {
      const result = await request<Source | { source: Source }>(source.url, { signal: controller.signal });
      if (!controller.signal.aborted) setDetail('source' in result ? result.source : result);
    } catch (error) {
      if (!controller.signal.aborted) setDetailError(errorText(error));
    } finally {
      if (!controller.signal.aborted) setDetailLoading(false);
    }
  }

  function closeReader() {
    detailRequest.current?.abort();
    setSelected(null);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(false);
    if (!compactReader) selectedButton.current?.focus({ preventScroll: true });
  }

  function libraryName(id: string) {
    return user.libraries.find((item) => item.id === id)?.name ?? id;
  }

  const libraryOptions = [
    { value: '', label: '全部知识库' },
    ...user.libraries.map((item) => ({ value: item.id, label: item.name })),
  ];

  const selectedSource = selected === null ? null : sources?.[selected] ?? null;
  const reader = <section aria-labelledby="search-reader-title" aria-busy={detailLoading}>
    <header className="search-reader-heading">
      <BookOpen size={18} aria-hidden="true" />
      <h2 id="search-reader-title" tabIndex={-1} ref={readerHeading}>原文阅读</h2>
      {selectedSource && <Button label="关闭原文" tooltip="关闭原文" variant="ghost" size="sm" isIconOnly icon={<X size={18} />} onClick={closeReader} />}
    </header>
    <section className="search-reader-body">
      {!selectedSource ? <p className="search-empty">未选择检索结果</p>
        : detailLoading ? <p className="qa-progress" role="status"><LoaderCircle className="spin" size={16} aria-hidden="true" /> 正在打开原文</p>
          : detailError ? <section className="reader-retry"><p className="qa-message" role="alert">{detailError}</p>
            <Button label="重新打开" variant="secondary" size="sm" icon={<RefreshCw size={14} />} onClick={() => { if (selected !== null) void openSource(selectedSource, selected); }} />
          </section> : detail && <SourceExcerpt key={detail.id} source={detail} libraryLabel={libraryName(detail.library)} query={submittedQuery} />}
    </section>
  </section>;

  return <section className="search-workspace" aria-label="知识检索">
    <header className="page-heading"><h1>知识检索</h1></header>
    <form className="search-form" onSubmit={submitSearch}>
      <Search size={20} aria-hidden="true" />
      <input type="search" aria-label="搜索知识库" placeholder="搜索文档、问题或关键词" maxLength={500} value={query} onChange={(event) => setQuery(event.target.value)} />
      <Selector
        label="选择知识库"
        isLabelHidden
        value={library}
        options={libraryOptions}
        onChange={(value) => setLibrary(value ?? '')}
        variant="secondary"
        size="md"
        containerClassName="search-library-selector"
      />
      <Button type="submit" variant="primary" label="搜索" isLoading={searching} isDisabled={!query.trim()} />
    </form>
    <section className="search-split" data-has-results={!!sources?.length}>
      <section className="search-results" aria-labelledby="search-results-heading" aria-busy={searching}>
        <header className="search-results-heading">
          <h2 id="search-results-heading">检索结果</h2>
          <p role="status">{searching ? '检索中' : sources ? `“${submittedQuery}” · ${sources.length} 条结果` : null}</p>
        </header>
        {degraded && <p className="search-status" role="status"><span>当前使用关键词检索，结果可能不完整。</span><Button label="重试搜索" variant="ghost" size="sm" onClick={() => void search(submittedQuery)} /></p>}
        {searchError ? <section className="reader-retry"><p className="qa-message" role="alert">{searchError}</p>
          <Button label="重试搜索" variant="secondary" size="sm" icon={<RefreshCw size={14} />} onClick={() => void search(submittedQuery)} />
        </section>
          : searching ? <p className="search-empty"><LoaderCircle className="spin" size={20} aria-hidden="true" /> 正在检索知识库</p>
            : sources === null ? <section className="search-suggestions" aria-label="快速检索">
              <h3>快速检索</h3>
              <ul>{['劳动合同', '经济补偿', '彩礼返还'].map((term) => <li key={term}><Button type="button" size="sm" variant="secondary" label={term} onClick={() => { setQuery(term); void search(term); }} /></li>)}</ul>
            </section>
              : sources.length === 0 ? <p className="search-empty">没有找到相关内容。尝试更换关键词或知识库。</p>
                : <ul className="search-result-list">{sources.map((source, index) => <li key={`${source.id}-${index}`}>
                  <button ref={selected === index ? selectedButton : undefined} type="button" className="search-result-row" aria-pressed={selected === index} onClick={() => void openSource(source, index)}>
                    <FileText size={18} aria-hidden="true" />
                    <strong><MatchedText text={source.title} query={submittedQuery} /></strong>
                    <small>{[(source.matchedLibraries ?? [source.library]).map(libraryName).join('、'), sourceSection(source)].filter(Boolean).join(' / ')}</small>
                    <small className="search-result-excerpt"><MatchedText text={source.text} query={submittedQuery} /></small>
                    <ChevronRight className="search-result-arrow" size={16} aria-hidden="true" />
                  </button>
                </li>)}</ul>}
      </section>
      {compactReader ? <Drawer isOpen={!!selectedSource} onOpenChange={(open) => { if (!open) closeReader(); }} label="原文阅读">{reader}</Drawer>
        : !!sources?.length && <aside className="search-reader" aria-label="检索原文">{reader}</aside>}
    </section>
  </section>;
}
