import { useCallback, useEffect, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Selector } from '@astryxdesign/core/Selector';
import { ChevronRight, FileText, Library, LoaderCircle, LogOut, MessageCircle, Search, Sparkles, X } from 'lucide-react';
import { documentFormats } from '../../backend/src/documents/formats.ts';
import { Registration } from './Account.js';
import { AnswerWorkflow, clearAnswerConversation } from './AnswerWorkflow.js';
import { DocumentWorkspace } from './DocumentWorkspace.js';
import { SearchWorkspace } from './SearchWorkspace.js';
import { errorText, request } from './shared.js';
import type { Document, Notice, Source, User, Version } from './shared.js';

const uploadAccept = [...documentFormats, 'markdown'].map((format) => `.${format}`).join(',');
const views = [
  { id: 'answer', label: '智能问答', Icon: MessageCircle },
  { id: 'search', label: '知识检索', Icon: Search },
  { id: 'documents', label: '文档管理', Icon: FileText },
] as const;
type View = typeof views[number]['id'];

export function App({ appearance }: { appearance: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [initializing, setInitializing] = useState(true);
  const [username, setUsername] = useState('');
  const [registering, setRegistering] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [view, setView] = useState<View>('answer');
  const [historyHost, setHistoryHost] = useState<HTMLElement | null>(null);
  function navigate(next: View) { setView(next); setNotice(null); }
  const [documents, setDocuments] = useState<Document[]>([]);
  const [loadingDocs, setLoadingDocs] = useState(false);
  const [activeAction, setActiveAction] = useState('');
  const [detail, setDetail] = useState<{ title: string; sources: Source[] } | null>(null);
  const [previewIndex, setPreviewIndex] = useState(0);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadLibrary, setUploadLibrary] = useState('');
  const [key, setKey] = useState('');
  const [title, setTitle] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [allowExternal, setAllowExternal] = useState(false);
  const adminLibraries = user?.libraries.filter((item) => item.role === 'admin') ?? [];
  const uploadLibraryOptions = adminLibraries.map((item) => ({ value: item.id, label: item.name }));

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
      setUser(null); setView('answer'); setDocuments([]); setDetail(null);
    }
    catch (error) { setNotice({ kind: 'error', text: errorText(error) }); }
    finally { setBusy(false); }
  }
  async function preview(version: Version, documentTitle: string) {
    setActiveAction(version.id); setNotice(null);
    try {
      const result = await request<{ sources: Source[] }>(`/api/manage/versions/${encodeURIComponent(version.id)}/preview`);
      const sources = result.sources.map((source) => ({ ...source, text: source.text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/^(正文\s*){2,}/, '正文\n').trim() }));
      setPreviewIndex(0);
      setDetail({ title: documentTitle, sources });
    }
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

  if (initializing) return <p className="loading-screen" role="status"><LoaderCircle className="spin" size={20} /> 正在加载</p>;
  if (!user) return <main className="login-shell">
    <header className="login-tools">{appearance}</header>
    <section className="login-panel" aria-label="知识库账号">
      <header className="login-brand"><i className="brand-icon"><Sparkles size={21} /></i><strong>团队知识库</strong></header>
      {registering ? <Registration onBack={() => setRegistering(false)} onComplete={(name) => {
        setUsername(name);
        setRegistering(false);
        setNotice({ kind: 'success', text: '账号已创建，请登录。' });
      }} /> : <>
        <h1>登录知识库</h1>
        {notice && <p className={'notice ' + notice.kind} role="status">{notice.text}</p>}
        <form onSubmit={login} className="form-stack">
          <label>用户名<input autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} required /></label>
          <label>密码<input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required /></label>
          <Button label={busy ? '正在登录…' : '登录'} type="submit" variant="primary" isLoading={busy} width="100%" endContent={<ChevronRight size={16} />} />
          <Button label="使用邀请码注册" variant="ghost" isDisabled={busy} onClick={() => { setNotice(null); setPassword(''); setRegistering(true); }} />
        </form>
      </>}
    </section>
  </main>;

  return <section className="app-shell">
    <a className="skip-link" href="#main-content">跳到主内容</a>
    <aside className="sidebar">
      <header className="brand">
        <i className="brand-icon" aria-hidden="true"><Sparkles size={20} /></i>
        <strong>团队知识库<small>工作空间</small></strong>
      </header>
      <nav aria-label="工作空间">
        {views.filter(({ id }) => id !== 'documents' || adminLibraries.length > 0).map(({ id, label, Icon }) =>
          <button key={id} className="nav-item" aria-current={view === id ? 'page' : undefined} onClick={() => navigate(id)}><Icon size={18} />{label}</button>,
        )}
      </nav>
      <section className="sidebar-history" hidden={view !== 'answer'} ref={setHistoryHost} />
      <footer className="sidebar-bottom">
        <section className="account" aria-label="当前账号">
          <i className="avatar" aria-hidden="true">{user.username.slice(0, 1).toUpperCase()}</i>
          <section className="account-name"><strong>{user.username}</strong><small>{adminLibraries.length ? '管理员' : '成员'}</small></section>
          <Button label="退出登录" tooltip="退出登录" variant="ghost" isIconOnly size="sm" isDisabled={busy} icon={<LogOut size={17} />} onClick={() => void logout()} />
        </section>
      </footer>
    </aside>
    <main className="main" id="main-content" tabIndex={-1}>
      <header className="topbar">
        <p className="top-crumb"><small>工作空间</small><ChevronRight size={14} aria-hidden="true" /><strong>{views.find(({ id }) => id === view)?.label}</strong></p>
        <section className="top-actions" aria-label="工作空间选项">
          {appearance}
          <button type="button" className="icon-button mobile-logout" title="退出登录" aria-label="退出登录" disabled={busy} onClick={() => void logout()}><LogOut size={18} /></button>
        </section>
      </header>
      <section className={'content ' + (view === 'answer' ? 'content-answer' : '')}>
        {notice && <section className={'notice ' + notice.kind} role="alert"><p>{notice.text}</p><button className="icon-button" aria-label="关闭提示" title="关闭提示" onClick={() => setNotice(null)}><X size={16} /></button></section>}
        <section className="answer-view" hidden={view !== 'answer'}><AnswerWorkflow user={user} historyHost={historyHost} /></section>
        <section hidden={view !== 'search'}><SearchWorkspace key={user.username} user={user} /></section>
        {adminLibraries.length > 0 && <section hidden={view !== 'documents'}>
          <DocumentWorkspace documents={documents} libraries={adminLibraries} loading={loadingDocs} activeAction={activeAction}
            onRefresh={() => void loadDocuments()} onPreview={(version, documentTitle) => void preview(version, documentTitle)}
            onAction={(url, id, successMessage) => void action(url, id, successMessage)}
            onUpload={() => { setUploadLibrary(adminLibraries[0]?.id ?? ''); setFile(null); setAllowExternal(false); setUploadError(null); setUploadOpen(true); }} />
        </section>}
      </section>
    </main>
    {uploadOpen && <Dialog isOpen onOpenChange={(open) => { if (!busy) setUploadOpen(open); }} purpose={busy ? 'required' : 'form'} width="34rem">
      <DialogHeader title="上传文档" onOpenChange={busy ? undefined : setUploadOpen} />
      <form onSubmit={upload} className="form-stack dialog-form">
        <Selector
          label="知识库"
          isRequired
          value={uploadLibrary}
          options={uploadLibraryOptions}
          onChange={(value) => setUploadLibrary(value ?? '')}
        />
        <label>文件<input required type="file" accept={uploadAccept} onChange={(event) => setFile(event.target.files?.[0] ?? null)} /></label>
        <label>文档标题<input value={title} maxLength={120} onChange={(event) => setTitle(event.target.value)} placeholder="留空使用文件名" /></label>
        <label>文档标识<input value={key} maxLength={64} onChange={(event) => setKey(event.target.value)} placeholder="留空自动生成，更新时填写原标识" /></label>
        {uploadError && <p className="error-text" role="alert">{uploadError}</p>}
        {user.pdfMode === 'cloud' && file?.name.toLowerCase().endsWith('.pdf') && <label className="checkbox"><input required type="checkbox" checked={allowExternal} onChange={(event) => setAllowExternal(event.target.checked)} />允许使用外部服务处理此 PDF</label>}
        <footer className="dialog-actions">
          <Button label="取消" isDisabled={busy} onClick={() => setUploadOpen(false)} />
          <Button label={busy ? '上传中…' : '提交上传'} type="submit" variant="primary" isLoading={busy} />
        </footer>
      </form>
    </Dialog>}
    {detail && <Dialog isOpen onOpenChange={(open) => { if (!open) setDetail(null); }} width="min(56rem, calc(100vw - 2rem))" maxHeight="90dvh" className="document-preview-dialog">
      <DialogHeader title={detail.title} subtitle={`${detail.sources.length} 个原文片段 · 原文阅读`} onOpenChange={() => setDetail(null)} hasDivider />
      <section className="preview-layout" aria-label="文档原文">{detail.sources.length
        ? <>
          <nav className="source-index" aria-label="原文片段目录"><strong>片段目录</strong>{detail.sources.map((source, index) => <a key={source.id + '-index-' + index} href={`#preview-${index + 1}`} onClick={() => setPreviewIndex(index)}>{index + 1}. {source.section || '正文'}</a>)}</nav>
          <section className="detail-body">{detail.sources.map((source, index) => <section className="source-section" id={`preview-${index + 1}`} key={source.id + '-' + index} data-active={previewIndex === index}><h3><span>{source.section || '正文'}</span><small>片段 {index + 1} / {detail.sources.length}</small></h3><p>{source.text}</p></section>)}</section>
        </>
        : <p className="empty">暂无可预览内容</p>}
      </section>
    </Dialog>}
  </section>;
}
