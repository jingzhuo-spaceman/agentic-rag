import { useState } from 'react';
import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Button } from '@astryxdesign/core/Button';
import { Selector } from '@astryxdesign/core/Selector';
import { FileText, FileUp, LoaderCircle, RefreshCw } from 'lucide-react';
import { MemberInvite } from './Account.js';
import { dateText } from './shared.js';
import type { Document, LibraryInfo, Version } from './shared.js';

type Props = {
  documents: Document[];
  libraries: LibraryInfo[];
  loading: boolean;
  activeAction: string;
  onRefresh: () => void;
  onUpload: () => void;
  onPreview: (version: Version, documentTitle: string) => void;
  onAction: (url: string, id: string, successMessage: string) => void;
};

const states: Record<Version['state'], string> = {
  queued: '排队中', processing: '处理中', ready: '待发布', published: '已发布', superseded: '已替代', failed: '失败',
};

export function DocumentWorkspace({ documents, libraries, loading, activeAction, onRefresh, onUpload, onPreview, onAction }: Props) {
  const [query, setQuery] = useState('');
  const [library, setLibrary] = useState('');
  const [status, setStatus] = useState('');
  const [withdraw, setWithdraw] = useState<Document | null>(null);
  const search = query.trim().toLocaleLowerCase();
  const filtered = documents.filter((document) => {
    const publication = document.withdrawn ? 'withdrawn' : document.currentVersionId ? 'published' : 'unpublished';
    return (!library || document.library === library)
      && (!status || publication === status)
      && (!search || [document.title, document.key, ...document.versions.map((version) => version.filename)]
        .some((value) => value.toLocaleLowerCase().includes(search)));
  });
  const displayDocuments = [...filtered.reduce((grouped, document) => {
    const key = `${document.library}\u0000${document.title}`;
    const existing = grouped.get(key);
    if (!existing) grouped.set(key, { ...document, versions: [...document.versions] });
    else {
      const versions = new Map(existing.versions.map((version) => [version.id, version]));
      document.versions.forEach((version) => versions.set(version.id, version));
      existing.versions = [...versions.values()].sort((a, b) => b.createdAt - a.createdAt);
      existing.currentVersionId ||= document.currentVersionId;
      existing.withdrawn = existing.withdrawn && document.withdrawn;
    }
    return grouped;
  }, new Map<string, Document>()).values()];
  const hasFilters = !!(query || library || status);
  function resetFilters() { setQuery(''); setLibrary(''); setStatus(''); }
  const libraryOptions = [
    { value: '', label: '全部知识库' },
    ...libraries.map((item) => ({ value: item.id, label: item.name })),
  ];
  const statusOptions = [
    { value: '', label: '全部状态' },
    { value: 'published', label: '已发布' },
    { value: 'unpublished', label: '未发布' },
    { value: 'withdrawn', label: '已撤回' },
  ];

  return <section className="document-workspace" aria-labelledby="document-workspace-title">
    <header className="page-heading">
      <section><h1 id="document-workspace-title">文档管理</h1><p>管理知识库文档和发布版本。</p></section>
      <section className="heading-actions" aria-label="文档管理操作">
        {libraries.some(({ id, role }) => id === 'general' && role === 'admin') && <MemberInvite />}
        <Button label="刷新" icon={<RefreshCw size={16} className={loading ? 'spin' : ''} />} isDisabled={loading} onClick={onRefresh} />
        <Button label="上传文档" variant="primary" icon={<FileUp size={16} />} onClick={onUpload} />
      </section>
    </header>
    <section className="document-filters" aria-label="筛选文档">
      <label>搜索文档<input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="标题、标识或版本文件名" /></label>
      {libraries.length > 1 && <Selector
        label="知识库"
        value={library}
        options={libraryOptions}
        onChange={(value) => setLibrary(value ?? '')}
        containerClassName="document-filter-selector"
      />}
      <Selector
        label="发布状态"
        value={status}
        options={statusOptions}
        onChange={(value) => setStatus(value ?? '')}
        containerClassName="document-filter-selector"
      />
      {hasFilters && <Button label="重置筛选" variant="ghost" onClick={resetFilters} />}
    </section>
    <p className="document-count" aria-live="polite">{hasFilters ? `显示 ${displayDocuments.length} / ${documents.length} 个文档` : `共 ${displayDocuments.length} 个文档`}</p>
    {loading && documents.length === 0 ? <section className="empty" role="status"><LoaderCircle className="spin" size={22} />正在加载文档</section>
      : documents.length === 0 ? <section className="empty"><FileText size={23} /><strong>暂无文档</strong><p>上传文档后可在此查看处理状态。</p></section>
          : displayDocuments.length === 0 ? <section className="empty"><strong>没有符合条件的文档</strong><p>请调整筛选条件或重置筛选。</p><Button label="重置筛选" variant="secondary" onClick={resetFilters} /></section>
          : <section className="document-list" aria-label="文档列表">{displayDocuments.map((document) => {
            const visibleVersions = document.versions.filter((version) => document.currentVersionId === version.id
              || ['queued', 'processing', 'ready', 'failed'].includes(version.state)
              || (search && version.filename.toLocaleLowerCase().includes(search)));
            if (visibleVersions.length === 0 && document.versions.length > 0) {
              visibleVersions.push(document.versions.reduce((latest, version) => version.createdAt > latest.createdAt ? version : latest));
            }
            const visibleIds = new Set(visibleVersions.map((version) => version.id));
            const olderVersions = document.versions.filter((version) => !visibleIds.has(version.id));
            const renderVersion = (version: Version) => <article className="version" key={version.id}>
              <section className="version-info"><p><strong className={`badge ${version.state}`}>{states[version.state]}</strong><strong>{version.filename}</strong>{document.currentVersionId === version.id && <small className="current">当前版本</small>}</p><p>{dateText(version.createdAt)} · 尝试 {version.attempts} 次</p>{version.error && <p className="error-text">{version.error}</p>}{activeAction === version.id && <p role="status">正在处理操作…</p>}</section>
              <section className="version-actions">
                {!document.withdrawn && (version.state === 'ready' || version.state === 'published' || version.state === 'superseded') && <Button label="预览" variant="ghost" size="sm" isDisabled={!!activeAction} onClick={() => onPreview(version, document.title)} />}
                {!document.withdrawn && version.state === 'ready' && <Button label="发布" size="sm" isDisabled={!!activeAction} onClick={() => onAction(`/api/manage/versions/${encodeURIComponent(version.id)}/publish`, version.id, '版本已发布。')} />}
                {!document.withdrawn && version.state === 'failed' && <Button label="重试" size="sm" icon={<RefreshCw size={14} />} isDisabled={!!activeAction} onClick={() => onAction(`/api/manage/versions/${encodeURIComponent(version.id)}/retry`, version.id, '已重新提交处理。')} />}
              </section>
            </article>;
            return <article className="document" key={document.id}>
            <header className="document-header">
              <section className="document-title"><i className="result-icon" aria-hidden="true"><FileText size={18} /></i><section><h3>{document.title}</h3><p>{libraries.find((item) => item.id === document.library)?.name ?? document.library} · {document.key}</p></section></section>
              <section className="document-actions">{document.withdrawn ? <strong className="badge withdrawn">已撤回</strong> : <><strong className={document.currentVersionId ? 'badge published' : 'badge'}>{document.currentVersionId ? '已发布' : '未发布'}</strong><Button label="撤回" variant="ghost" size="sm" isLoading={activeAction === document.id} isDisabled={!!activeAction && activeAction !== document.id} onClick={() => setWithdraw(document)} /></>}</section>
            </header>
            <section className="versions" aria-label={`${document.title}的版本`}>
              {visibleVersions.map(renderVersion)}
              {document.versions.length === 0 && <p className="version-empty">暂无版本</p>}
              {olderVersions.length > 0 && <details className="version-history"><summary>查看历史版本（{olderVersions.length}）</summary>{olderVersions.map(renderVersion)}</details>}
            </section>
          </article>;
          })}</section>}
    {withdraw && <AlertDialog isOpen onOpenChange={(open) => { if (!open) setWithdraw(null); }}
      title="撤回文档？" description={`「${withdraw.title}」撤回后将不再出现在知识库的检索结果中。`}
      cancelLabel="取消" actionLabel="确认撤回" onAction={() => {
        onAction(`/api/manage/documents/${encodeURIComponent(withdraw.id)}/withdraw`, withdraw.id, '文档已撤回。');
        setWithdraw(null);
      }} />}
  </section>;
}
