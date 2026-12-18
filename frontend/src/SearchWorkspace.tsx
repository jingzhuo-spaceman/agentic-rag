import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { BookOpen, ChevronRight, FileText, LoaderCircle, Search, X } from 'lucide-react';
import { errorText, request, sourceSection } from './shared.js';
import type { Source, User } from './shared.js';

export function SearchWorkspace({ user }: { user: User }) {
  const [query, setQuery] = useState('');
  const [submittedQuery, setSubmittedQuery] = useState('');
  const [library, setLibrary] = useState('');
  const [sources, setSources] = useState<Source[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [detail, setDetail] = useState<Source | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const searchRequest = useRef<AbortController | null>(null);
  const detailRequest = useRef<AbortController | null>(null);
  const readerHeading = useRef<HTMLHeadingElement>(null);
  const selectedButton = useRef<HTMLButtonElement>(null);

  useEffect(() => () => {
    searchRequest.current?.abort();
    detailRequest.current?.abort();
  }, []);

  useEffect(() => {
    if (selected !== null && readerHeading.current?.getClientRects().length) readerHeading.current.focus();
  }, [selected]);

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
    setSources(null);
    setSelected(null);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(false);
    const params = new URLSearchParams({ q: submitted });
    if (library) params.set('library', library);
    try {
      const result = await request<{ sources: Source[] }>(`/api/search?${params}`, { signal: controller.signal });
      if (!controller.signal.aborted) setSources(result.sources);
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

  async function openSource(source: Source, index: number) {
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
    selectedButton.current?.focus();
  }

  function libraryName(id: string) {
    return user.libraries.find((item) => item.id === id)?.name ?? id;
  }

  const selectedSource = selected === null ? null : sources?.[selected] ?? null;
  const detailSection = detail ? sourceSection(detail) : '';

  return <section className="search-workspace" aria-label="知识检索">
    <header className="page-heading"><h1>知识检索</h1></header>
    <form className="search-form" onSubmit={submitSearch}>
      <Search size={20} aria-hidden="true" />
      <input aria-label="搜索知识库" placeholder="搜索文档、问题或关键词" value={query} onChange={(event) => setQuery(event.target.value)} />
      <select aria-label="选择知识库" value={library} onChange={(event) => setLibrary(event.target.value)}>
        <option value="">全部知识库</option>
        {user.libraries.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
      <Button type="submit" variant="primary" label={searching ? '搜索中…' : '搜索'} isDisabled={!query.trim()} />
    </form>
    <section className="search-split">
      <section className="search-results" aria-labelledby="search-results-heading" aria-busy={searching}>
        <header className="search-results-heading">
          <h2 id="search-results-heading">检索结果</h2>
          <p role="status">{searching ? '检索中' : sources ? `“${submittedQuery}” · ${sources.length} 条结果` : null}</p>
        </header>
        {searchError ? <p className="search-empty" role="alert">{searchError}</p>
          : searching ? <p className="search-empty"><LoaderCircle className="spin" size={20} aria-hidden="true" /> 正在检索知识库</p>
            : sources === null ? <section className="search-suggestions" aria-label="快速搜索">
              <p>快速搜索</p>
              {['年假', '会议室', '报销'].map((term) => <Button key={term} type="button" variant="ghost" label={term} onClick={() => { setQuery(term); void search(term); }} />)}
            </section>
              : sources.length === 0 ? <p className="search-empty">没有找到相关内容。尝试更换关键词或知识库。</p>
                : <ul className="search-result-list">{sources.map((source, index) => <li key={`${source.id}-${index}`}>
                  <button ref={selected === index ? selectedButton : undefined} type="button" className="search-result-row" aria-pressed={selected === index} onClick={() => void openSource(source, index)}>
                    <FileText size={18} aria-hidden="true" />
                    <strong>{source.title}</strong>
                    <small>{[libraryName(source.library), sourceSection(source)].filter(Boolean).join(' / ')}</small>
                    <small className="search-result-excerpt">{source.text}</small>
                    <ChevronRight className="search-result-arrow" size={16} aria-hidden="true" />
                  </button>
                </li>)}</ul>}
      </section>
      <aside className="search-reader" aria-labelledby="search-reader-title" aria-busy={detailLoading} data-open={!!selectedSource}>
        <header className="search-reader-heading">
          <BookOpen size={18} aria-hidden="true" />
          <h2 id="search-reader-title" tabIndex={-1} ref={readerHeading}>{selectedSource?.title ?? '原文阅读'}</h2>
          {selectedSource && <Button label="关闭原文" tooltip="关闭原文" variant="ghost" isIconOnly icon={<X size={18} />} onClick={closeReader} />}
        </header>
        <section className="search-reader-body">
          {!selectedSource ? <p className="search-empty">暂无选中的原文</p>
            : detailLoading ? <p role="status"><LoaderCircle className="spin" size={20} aria-hidden="true" /> 正在打开原文…</p>
              : detailError ? <p role="alert">{detailError}</p>
                : detail && <article>
                  <p>{libraryName(detail.library)}</p>
                  {detailSection && <h3>{detailSection}</h3>}
                  <p>{detail.text}</p>
                </article>}
        </section>
      </aside>
    </section>
  </section>;
}
