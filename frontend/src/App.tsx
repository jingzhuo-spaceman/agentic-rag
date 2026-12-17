import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { BookOpen, ChevronRight, FileText, FileUp, Library, LoaderCircle, LogOut, RefreshCw, Search, X } from 'lucide-react';
import { documentFormats } from '../../backend/src/documents/formats.ts';
import { MemberInvite, Registration } from './Account.js';
import { AnswerWorkflow, clearAnswerConversation } from './AnswerWorkflow.js';
import { dateText, errorText, request } from './shared.js';
import type { Document, Notice, Source, User, Version } from './shared.js';

const states: Record<Version['state'], string> = { queued: '排队中', processing: '处理中', ready: '待发布', published: '已发布', superseded: '已替代', failed: '失败' };
const uploadAccept = [...documentFormats, 'markdown'].map((format) => `.${format}`).join(',');

export function App() {
  const [user, setUser] = useState<User | null>(null);
  const [initializing, setInitializing] = useState(true);
  const [username, setUsername] = useState('');
  const [registering, setRegistering] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [view, setView] = useState<'search' | 'documents'>('search');
  const [searchMode, setSearchMode] = useState<'search' | 'answer'>('search');
  const [query, setQuery] = useState('');
  const [library, setLibrary] = useState('');
  const [sources, setSources] = useState<Source[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [documents, setDocuments] = useState<Document[]>([]);
  const [loadingDocs, setLoadingDocs] = useState(false);
  const [activeAction, setActiveAction] = useState('');
  const [detail, setDetail] = useState<{ title: string; sources: Source[] } | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadLibrary, setUploadLibrary] = useState('');
  const [key, setKey] = useState('');
  const [title, setTitle] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [allowExternal, setAllowExternal] = useState(false);
  const adminLibraries = user?.libraries.filter((item) => item.role === 'admin') ?? [];

  useEffect(() => { request<User>('/api/me').then(setUser).catch(() => setUser(null)).finally(() => setInitializing(false)); }, []);
  const loadDocuments = useCallback(async () => {
    setLoadingDocs(true);
    try { const result = await request<{ documents: Document[] }>('/api/manage/documents'); setDocuments(result.documents); }
    catch (error) { setNotice({ kind: 'error', text: errorText(error) }); }
    finally { setLoadingDocs(false); }
  }, []);
  useEffect(() => { if (view === 'documents' && user) void loadDocuments(); }, [view, user, loadDocuments]);

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setNotice(null);
    try {
      await request('/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) });
      setUser(await request<User>('/api/me')); setPassword('');
    } catch (error) { setNotice({ kind: 'error', text: errorText(error) }); }
    finally { setBusy(false); }
  }
  async function logout() {
    setBusy(true); setNotice(null);
    try {
      await request('/api/session', { method: 'DELETE' });
      if (user) clearAnswerConversation(user.username);
      setUser(null); setView('search'); setSources(null); setDocuments([]); setDetail(null);
    }
    catch (error) { setNotice({ kind: 'error', text: errorText(error) }); }
    finally { setBusy(false); }
  }
  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!query.trim()) return;
    setSearching(true); setNotice(null); setSources(null);
    const params = new URLSearchParams({ q: query.trim() }); if (library) params.set('library', library);
    try { setSources((await request<{ sources: Source[] }>(`/api/search?${params}`)).sources); }
    catch (error) { setNotice({ kind: 'error', text: errorText(error) }); }
    finally { setSearching(false); }
  }
  async function openSource(source: Source) {
    setDetailLoading(true); setNotice(null);
    try {
      const result = await request<Source | { source: Source }>(source.url);
      setDetail({ title: source.title, sources: ['source' in result ? result.source : result] });
    } catch (error) { setNotice({ kind: 'error', text: errorText(error) }); }
    finally { setDetailLoading(false); }
  }
  async function openCitation(url: string) {
    setDetailLoading(true); setNotice(null);
    try {
      const result = await request<Source | { source: Source }>(url);
      const source = 'source' in result ? result.source : result;
      setDetail({ title: source.title, sources: [source] });
    } catch (error) { setNotice({ kind: 'error', text: errorText(error) }); }
    finally { setDetailLoading(false); }
  }
  async function preview(version: Version, documentTitle: string) {
    setActiveAction(version.id); setNotice(null);
    try { const result = await request<{ sources: Source[] }>(`/api/manage/versions/${encodeURIComponent(version.id)}/preview`); setDetail({ title: documentTitle, sources: result.sources }); }
    catch (error) { setNotice({ kind: 'error', text: errorText(error) }); }
    finally { setActiveAction(''); }
  }
  async function action(url: string, id: string, message: string) {
    setActiveAction(id); setNotice(null);
    try { await request(url, { method: 'POST' }); await loadDocuments(); setNotice({ kind: 'success', text: message }); }
    catch (error) { setNotice({ kind: 'error', text: errorText(error) }); }
    finally { setActiveAction(''); }
  }
  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!file || (user?.pdfMode === 'cloud' && file.name.toLowerCase().endsWith('.pdf') && !allowExternal)) return;
    setBusy(true); setNotice(null); setUploadError(null);
    const body = new FormData(); body.set('library', uploadLibrary); body.set('key', key); body.set('title', title); body.set('file', file); if (user?.pdfMode === 'cloud' && file.name.toLowerCase().endsWith('.pdf') && allowExternal) body.set('allowExternal', 'true');
    try {
      const result = await request<{ id: string; state: string; duplicate: boolean }>('/api/manage/documents', { method: 'POST', body });
      setUploadOpen(false); setKey(''); setTitle(''); setFile(null); setAllowExternal(false); await loadDocuments();
      setNotice({ kind: 'success', text: result.duplicate ? '该文件版本已存在。' : '文件已提交，正在等待处理。' });
    } catch (error) { setUploadError(errorText(error)); }
    finally { setBusy(false); }
  }

  if (initializing) return <div className="loading-screen"><LoaderCircle className="spin" size={22} /> 正在加载</div>;
  if (!user) return <main className="login-shell">
    <div className="login-brand"><span className="brand-icon"><Library size={20} /></span><span>知识库</span></div>
    <div className="login-panel">
      {registering ? <Registration onBack={() => setRegistering(false)} onComplete={(name) => {
        setUsername(name);
        setRegistering(false);
        setNotice({ kind: 'success', text: '账号已创建，请登录。' });
      }} /> : <>
        <h1>登录知识库</h1>
        {notice && <div className={`notice ${notice.kind}`} role="status">{notice.text}</div>}
        <form onSubmit={login} className="form-stack">
          <label>用户名<input autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} required /></label>
          <label>密码<input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required /></label>
          <button className="button primary wide" disabled={busy}>{busy ? '正在登录…' : '登录'} <ChevronRight size={16} /></button>
          <button type="button" className="text-button" disabled={busy} onClick={() => {
            setNotice(null);
            setPassword('');
            setRegistering(true);
          }}>使用邀请码注册</button>
        </form>
      </>}
    </div>
  </main>;

  return <div className="app-shell"><aside className="sidebar"><div className="brand"><span className="brand-icon"><Library size={19} /></span><span>知识库</span></div><div className="nav-label">工作空间</div><nav><button className={`nav-item ${view === 'search' ? 'active' : ''}`} onClick={() => { setView('search'); setNotice(null); }}><Search size={18} /> 知识检索</button>{adminLibraries.length > 0 && <button className={`nav-item ${view === 'documents' ? 'active' : ''}`} onClick={() => { setView('documents'); setNotice(null); }}><FileText size={18} /> 文档管理</button>}</nav><div className="sidebar-bottom"><div className="account"><span className="avatar">{user.username.slice(0, 1).toUpperCase()}</span><span className="account-name"><strong>{user.username}</strong><small>{adminLibraries.length ? '管理员' : '成员'}</small></span><button className="icon-button" title="退出登录" aria-label="退出登录" disabled={busy} onClick={() => void logout()}><LogOut size={17} /></button></div></div></aside><main className="main"><header className="topbar"><span>工作空间</span><ChevronRight size={14} /><strong>{view === 'search' ? '知识检索' : '文档管理'}</strong><div className="top-account">{user.username}<button className="icon-button mobile-logout" title="退出登录" aria-label="退出登录" onClick={() => void logout()}><LogOut size={17} /></button></div></header><div className="content">{notice && <div className={`notice ${notice.kind}`} role="alert"><span>{notice.text}</span><button className="icon-button" aria-label="关闭提示" onClick={() => setNotice(null)}><X size={16} /></button></div>}{view === 'search' ? <><div className="page-heading"><div><h1>知识检索</h1><p>从知识库中查找相关内容与原文。</p></div></div><div className="mode-switch" role="group" aria-label="检索模式"><button type="button" className={searchMode === 'search' ? 'active' : ''} aria-pressed={searchMode === 'search'} onClick={() => setSearchMode('search')}>搜索</button><button type="button" className={searchMode === 'answer' ? 'active' : ''} aria-pressed={searchMode === 'answer'} onClick={() => setSearchMode('answer')}>问答</button></div>{searchMode === 'answer' ? <AnswerWorkflow user={user} openSource={(source) => void openSource(source)} openCitation={(url) => void openCitation(url)} detailLoading={detailLoading} /> : <><form className="search-form" onSubmit={search}><Search size={20} /><input aria-label="搜索知识库" placeholder="搜索文档、问题或关键词" value={query} onChange={(event) => setQuery(event.target.value)} /><select aria-label="选择知识库" value={library} onChange={(event) => setLibrary(event.target.value)}><option value="">全部知识库</option>{user.libraries.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select><button className="button primary" disabled={searching || !query.trim()}>{searching ? '搜索中…' : '搜索'}</button></form><div className="section-heading"><div><h2>检索结果</h2><p>{sources ? `找到 ${sources.length} 条相关内容` : '搜索结果将显示在这里'}</p></div>{detailLoading && <span className="muted">正在打开原文…</span>}</div>{searching ? <div className="empty"><LoaderCircle className="spin" size={22} /> 正在检索知识库</div> : sources === null ? <div className="empty"><span className="empty-icon"><Search size={23} /></span><strong>开始搜索</strong><span>输入关键词，探索知识库中的内容。</span></div> : sources.length === 0 ? <div className="empty"><span className="empty-icon"><Search size={23} /></span><strong>没有找到相关内容</strong><span>尝试更换关键词或知识库。</span></div> : <div className="results">{sources.map((source, index) => <article className="result" key={`${source.id}-${index}`}><div className="result-icon"><FileText size={18} /></div><div className="result-content"><div className="result-meta"><span>{user.libraries.find((item) => item.id === source.library)?.name ?? source.library}</span>{source.section && <><span> / </span><span>{source.section}</span></>}</div><h3>{source.title}</h3><p>{source.text}</p><button className="text-button" disabled={detailLoading} onClick={() => void openSource(source)}>查看原文 <ChevronRight size={15} /></button></div></article>)}</div>}</>}</> : <><div className="page-heading"><div><h1>文档管理</h1><p>管理知识库文档和发布版本。</p></div><div className="heading-actions">{adminLibraries.some(({ id }) => id === 'general') && <MemberInvite />}<button className="button secondary" disabled={loadingDocs} onClick={() => void loadDocuments()}><RefreshCw size={16} className={loadingDocs ? 'spin' : ''} /> 刷新</button><button className="button primary" onClick={() => { setUploadLibrary(adminLibraries[0]?.id ?? ''); setUploadError(null); setUploadOpen(true); }}><FileUp size={16} /> 上传文档</button></div></div><div className="section-heading"><div><h2>全部文档</h2><p>共 {documents.length} 个文档</p></div></div>{loadingDocs && documents.length === 0 ? <div className="empty"><LoaderCircle className="spin" size={22} /> 正在加载文档</div> : documents.length === 0 ? <div className="empty"><span className="empty-icon"><FileText size={23} /></span><strong>暂无文档</strong><span>上传文档后可在此查看处理状态。</span></div> : <div className="document-list">{documents.map((document) => <article className="document" key={document.id}><div className="document-header"><div className="document-title"><span className="result-icon"><FileText size={18} /></span><div><h3>{document.title}</h3><p>{user.libraries.find((item) => item.id === document.library)?.name ?? document.library} <span>·</span> {document.key}</p></div></div><div className="document-actions">{document.withdrawn ? <span className="badge withdrawn">已撤回</span> : <><span className={document.currentVersionId ? "badge published" : "badge"}>{document.currentVersionId ? "已发布" : "未发布"}</span><button className="text-button danger" disabled={!!activeAction} onClick={() => void action(`/api/manage/documents/${encodeURIComponent(document.id)}/withdraw`, document.id, '文档已撤回。')}>撤回</button></>}</div></div><div className="versions">{document.versions.map((version) => <div className="version" key={version.id}><div className="version-info"><div><span className={`badge ${version.state}`}>{states[version.state]}</span><strong>{version.filename}</strong>{document.currentVersionId === version.id && <span className="current">当前版本</span>}</div><p>{dateText(version.createdAt)} <span>·</span> 尝试 {version.attempts} 次</p>{version.error && <p className="error-text">{version.error}</p>}</div><div className="version-actions">{!document.withdrawn && (version.state === 'ready' || version.state === 'published' || version.state === 'superseded') && <button className="text-button" disabled={!!activeAction} onClick={() => void preview(version, document.title)}>预览</button>}{!document.withdrawn && version.state === 'ready' && <button className="button small secondary" disabled={!!activeAction} onClick={() => void action(`/api/manage/versions/${encodeURIComponent(version.id)}/publish`, version.id, '版本已发布。')}>发布</button>}{!document.withdrawn && version.state === 'failed' && <button className="button small secondary" disabled={!!activeAction} onClick={() => void action(`/api/manage/versions/${encodeURIComponent(version.id)}/retry`, version.id, '已重新提交处理。')}><RefreshCw size={14} /> 重试</button>}</div></div>)}</div></article>)}</div>}</>}</div></main>{uploadOpen && <div className="overlay" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setUploadOpen(false); }}><section className="dialog" role="dialog" aria-modal="true" aria-labelledby="upload-title"><div className="dialog-header"><div><h2 id="upload-title">上传文档</h2><p>提交新的文档或文档版本。</p></div><button className="icon-button" aria-label="关闭" onClick={() => setUploadOpen(false)}><X size={19} /></button></div><form onSubmit={upload} className="form-stack"><label>知识库<select required value={uploadLibrary} onChange={(event) => setUploadLibrary(event.target.value)}>{adminLibraries.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
    <label>文件<input required type="file" accept={uploadAccept} onChange={(event) => setFile(event.target.files?.[0] ?? null)} /></label>
    <label>文档标题<input value={title} maxLength={120} onChange={(event) => setTitle(event.target.value)} placeholder="留空使用文件名" /></label>
    <label>文档标识<input value={key} maxLength={64} onChange={(event) => setKey(event.target.value)} placeholder="留空自动生成，更新时填写原标识" /></label>
    {uploadError && <p className="error-text" role="alert">{uploadError}</p>}
    {user.pdfMode === 'cloud' && file?.name.toLowerCase().endsWith('.pdf') && <label className="checkbox"><input required type="checkbox" checked={allowExternal} onChange={(event) => setAllowExternal(event.target.checked)} />允许使用外部服务处理此 PDF</label>}<div className="dialog-actions"><button type="button" className="button secondary" onClick={() => setUploadOpen(false)}>取消</button><button className="button primary" disabled={busy}>{busy ? '上传中…' : '提交上传'}</button></div></form></section></div>}{detail && <div className="overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) setDetail(null); }}><section className="dialog detail-dialog" role="dialog" aria-modal="true" aria-labelledby="detail-title"><div className="dialog-header"><div><h2 id="detail-title">{detail.title}</h2></div><button className="icon-button" aria-label="关闭" onClick={() => setDetail(null)}><X size={19} /></button></div><div className="detail-body">{detail.sources.length ? detail.sources.map((source, index) => <section className="source-section" key={`${source.id}-${index}`}><h3>{source.section || source.title}</h3><p>{source.text}</p></section>) : <div className="empty">暂无可预览内容</div>}</div><div className="detail-footer"><BookOpen size={15} /> 知识库原文</div></section></div>}</div>;
}
