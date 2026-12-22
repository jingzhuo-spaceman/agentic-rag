import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@astryxdesign/core/Button';
import { ChatComposer, ChatComposerInput, useChatStreamScroll } from '@astryxdesign/core/Chat';
import { Drawer } from '@astryxdesign/core/Drawer';
import { useMediaQuery } from '@astryxdesign/core/hooks';
import { Selector } from '@astryxdesign/core/Selector';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, BookOpen, BriefcaseBusiness, FileText, History, HeartHandshake, Library, LoaderCircle, MessageSquarePlus, RefreshCw, Scale, Sparkles, Square, X } from 'lucide-react';
import { answerCitationParts } from './answer-citations.js';
import { mergeTurns, persistedTurn } from './conversation-history.js';
import type { ConversationTurn } from './conversation-history.js';
import { requestAnswer } from './answer-stream.js';
import type { AnswerStage } from './answer-stream.js';
import { CopyTextButton, SourceExcerpt } from './SourceExcerpt.js';
import { errorText, request, sourceSection } from './shared.js';
import type { Answer, Source, SourceSummary, User } from './shared.js';

type Summary = { id: string; library: string | null; title: string; updatedAt: string; titlePending?: boolean };
type Turn = ConversationTurn;
type Detail = { conversation: Summary; turns: Turn[]; nextBefore: number | null };
type Listing = { conversations: Summary[]; nextCursor: string | null };
type OpenSource = { url: string; source?: Source; error?: string };
const progressText: Record<AnswerStage, string> = { searching: '正在检索相关资料', deciding: '正在思考如何回答', requerying: '正在重新检索相关资料', generating: '正在生成回答' };
const questionLimit = 500;
const compactReaderQuery = '(max-width: 62rem)';
const titleRefreshDelays = [3000, 5000, 8500];
const starterQuestions = [
  { text: '违法解除劳动合同如何赔偿？', Icon: BriefcaseBusiness },
  { text: '彩礼返还需要满足什么条件？', Icon: HeartHandshake },
  { text: '离婚协议财产分割反悔怎么办？', Icon: Scale },
];
const conversationKey = (username: string) => `rag.answer.conversation:${username}`;

function saveConversation(username: string, id?: string) {
  try { if (id) sessionStorage.setItem(conversationKey(username), JSON.stringify({ id })); else sessionStorage.removeItem(conversationKey(username)); } catch { /* Storage is optional. */ }
}
export const clearAnswerConversation = (username: string) => saveConversation(username);
function restoreConversation(username: string): string | undefined {
  try { const saved = JSON.parse(sessionStorage.getItem(conversationKey(username)) ?? 'null') as { id?: unknown } | null; return typeof saved?.id === 'string' && saved.id.length <= 128 && saved.id ? saved.id : undefined; } catch { return undefined; }
}

type Props = { user: User; historyHost: HTMLElement | null };
export function AnswerWorkflow(props: Props) { return <AnswerSession key={props.user.username} {...props} />; }

function AnswerSession({ user, historyHost }: Props) {
  const [question, setQuestion] = useState('');
  const [library, setLibrary] = useState('');
  const [conversationId, setConversationId] = useState<string>();
  const [turns, setTurns] = useState<Turn[]>([]);
  const [pending, setPending] = useState<{ question: string; answer?: Answer; preview?: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailReady, setDetailReady] = useState(false);
  const [stage, setStage] = useState<AnswerStage | null>(null);
  const [message, setMessage] = useState('');
  const [history, setHistory] = useState<Summary[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [before, setBefore] = useState<number | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [readerOpen, setReaderOpen] = useState(false);
  const compactReader = useMediaQuery(compactReaderQuery);
  const scrollableTranscript = useMediaQuery('(min-height: 37rem)');
  const [selectedAnswer, setSelectedAnswer] = useState<Answer | null>(null);
  const [original, setOriginal] = useState<OpenSource | null>(null);
  const controller = useRef<AbortController | null>(null);
  const preview = useRef('');
  const detailRequest = useRef<AbortController | null>(null);
  const listRequest = useRef<AbortController | null>(null);
  const sourceRequest = useRef<AbortController | null>(null);
  const sourceHeading = useRef<HTMLHeadingElement>(null);
  const sourceTrigger = useRef<HTMLElement | null>(null);
  const transcript = useRef<HTMLElement>(null);
  const followNextRender = useRef(false);
  const olderScroll = useRef<{ top: number; height: number } | null>(null);
  const sourceAnchor = useRef<{ trigger: HTMLElement; offset: number } | null>(null);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const { scrollIfLocked, scrollToBottom, isScrolledUp, isLocked } = useChatStreamScroll({ scrollRef: transcript, enabled: scrollableTranscript });

  async function loadHistory(next?: string) {
    listRequest.current?.abort();
    const current = new AbortController(); listRequest.current = current;
    setHistoryLoading(true); setHistoryError('');
    try {
      const result = await request<Listing>(`/api/conversations${next ? `?cursor=${encodeURIComponent(next)}` : ''}`, { signal: current.signal });
      if (!current.signal.aborted) {
        setHistory((previous) => next ? [...previous, ...result.conversations.filter((item) => !previous.some(({ id }) => id === item.id))] : result.conversations);
        setCursor(result.nextCursor);
        return result;
      }
    } catch (error) { if (!current.signal.aborted) setHistoryError(errorText(error)); }
    finally { if (listRequest.current === current) { listRequest.current = null; setHistoryLoading(false); } }
  }
  function refreshAfterSave(id: string) {
    timers.current.forEach(clearTimeout); timers.current = [];
    const refresh = async (attempt: number) => {
      const list = await loadHistory();
      const delay = titleRefreshDelays[attempt];
      if (delay !== undefined && list?.conversations.some((item) => item.id === id && item.titlePending)) {
        timers.current.push(setTimeout(() => { if (!document.hidden) void refresh(attempt + 1); }, delay));
      }
    };
    void refresh(0);
  }
  function closeOriginal() { sourceRequest.current?.abort(); sourceRequest.current = null; setOriginal(null); }
  function cancelCurrent() { controller.current?.abort(); controller.current = null; detailRequest.current?.abort(); detailRequest.current = null; closeOriginal(); sourceTrigger.current = null; sourceAnchor.current = null; olderScroll.current = null; followNextRender.current = false; setReaderOpen(false); setLoading(false); setDetailLoading(false); setStage(null); }
  function resetConversation() { cancelCurrent(); clearAnswerConversation(user.username); setConversationId(undefined); setTurns([]); setPending(null); setSelectedAnswer(null); setDetailReady(false); setMessage(''); setQuestion(''); setBefore(null); setDrawerOpen(false); }

  async function loadDetail(id: string, older?: number, notice = '') {
    detailRequest.current?.abort();
    const current = new AbortController(); detailRequest.current = current;
    setDetailLoading(true); setMessage(notice);
    try {
      const result = await request<Detail>(`/api/conversations/${encodeURIComponent(id)}${older ? `?before=${older}` : ''}`, { signal: current.signal });
      if (!current.signal.aborted) {
        const region = transcript.current;
        if (older && scrollableTranscript && region) olderScroll.current = { top: region.scrollTop, height: region.scrollHeight };
        else if (!older && !notice) followNextRender.current = true;
        setConversationId(id); setDetailReady(true); setLibrary(result.conversation.library ?? ''); saveConversation(user.username, id);
        setTurns((previous) => older ? mergeTurns(previous, result.turns) : result.turns);
        setBefore(result.nextBefore);
      }
    } catch (error) { if (!current.signal.aborted) setMessage(errorText(error)); }
    finally { if (detailRequest.current === current) { detailRequest.current = null; setDetailLoading(false); } }
  }
  function selectConversation(id: string) { cancelCurrent(); setTurns([]); setPending(null); setSelectedAnswer(null); setQuestion(''); setBefore(null); setConversationId(id); setDetailReady(false); setDrawerOpen(false); void loadDetail(id); }
  useEffect(() => {
    void loadHistory(); const saved = restoreConversation(user.username); if (saved) selectConversation(saved);
    const visible = () => { if (!document.hidden) void loadHistory(); }; document.addEventListener('visibilitychange', visible);
    return () => { document.removeEventListener('visibilitychange', visible); controller.current?.abort(); detailRequest.current?.abort(); listRequest.current?.abort(); sourceRequest.current?.abort(); timers.current.forEach(clearTimeout); };
  }, [user.username]);

  useLayoutEffect(() => {
    const region = transcript.current;
    if (!region || !scrollableTranscript) return;
    if (olderScroll.current) {
      const { top, height } = olderScroll.current;
      olderScroll.current = null;
      region.scrollTop = top + region.scrollHeight - height;
    } else if (sourceAnchor.current) {
      const { trigger, offset } = sourceAnchor.current;
      sourceAnchor.current = null;
      if (region.contains(trigger)) region.scrollTop += trigger.getBoundingClientRect().top - region.getBoundingClientRect().top - offset;
    } else if (followNextRender.current) {
      followNextRender.current = false;
      scrollToBottom({ behavior: 'instant' });
    } else scrollIfLocked();
  }, [turns, pending, loading, detailLoading, selectedAnswer, scrollableTranscript, scrollIfLocked, scrollToBottom]);

  async function ask(value: string) {
    const text = value.trim(); if (!text || text.length > questionLimit || controller.current || detailLoading || (conversationId && (!detailReady || !user.agentAvailable))) return;
    const current = new AbortController(); controller.current = current;
    followNextRender.current = true;
    preview.current = '';
    setPending({ question: text }); setLoading(true); setStage(null); setMessage(''); setQuestion('');
    try {
      const result = await requestAnswer({ question: text, library: library || undefined, conversationId }, current.signal,
        (next) => { if (!current.signal.aborted) setStage(next); },
        (delta) => {
          if (!current.signal.aborted) {
            preview.current += delta;
            setPending((value) => value && { ...value, preview: preview.current });
          }
        });
      if (!current.signal.aborted) {
        const turn = persistedTurn(result, text);
        if (turn && result.conversationId) {
          setTurns((previous) => mergeTurns(previous, [turn]));
          setPending(null); setConversationId(result.conversationId); setDetailReady(true); saveConversation(user.username, result.conversationId); refreshAfterSave(result.conversationId);
        } else { setPending({ question: text, answer: result }); if (!user.agentAvailable) setTurns([]); }
      }
    } catch (error) {
      if (!current.signal.aborted) {
        const notice = errorText(error);
        closeOriginal(); setSelectedAnswer(null); setReaderOpen(false);
        setQuestion(text);
        // Keep already delivered text visible when the terminal SSE event is
        // failed or the connection ends prematurely. Clearing it made a
        // recoverable partial answer look like a service outage with no
        // indication of what had already arrived.
        setPending(preview.current ? { question: text, preview: preview.current } : null);
        if (conversationId) void loadDetail(conversationId, undefined, notice);
        else { setMessage(notice); void loadHistory(); }
      }
    }
    finally { if (controller.current === current) { controller.current = null; setLoading(false); } }
  }
  function stop() {
    controller.current?.abort(); controller.current = null;
    setLoading(false); setQuestion(pending?.question ?? ''); setPending(null);
    if (conversationId) { closeOriginal(); setSelectedAnswer(null); setReaderOpen(false); }
    const notice = '已停止生成。';
    if (conversationId) void loadDetail(conversationId, undefined, notice);
    else { setMessage(notice); void loadHistory(); }
  }

  function focusSourceHeading() {
    requestAnimationFrame(() => { if (sourceHeading.current?.getClientRects().length) sourceHeading.current.focus({ preventScroll: true }); });
  }

  function rememberSourcePosition(trigger: HTMLElement | null) {
    const region = transcript.current;
    if (scrollableTranscript && !compactReader && !isLocked && trigger && region?.contains(trigger)) {
      sourceAnchor.current = { trigger, offset: trigger.getBoundingClientRect().top - region.getBoundingClientRect().top };
    }
  }

  function revealSources(trigger?: HTMLElement) {
    if (trigger) {
      if (!selectedAnswer) rememberSourcePosition(trigger);
      sourceTrigger.current = trigger;
    }
    setReaderOpen(true);
    if (!compactReader) focusSourceHeading();
  }

  function dismissSources() {
    rememberSourcePosition(sourceTrigger.current);
    closeOriginal();
    setReaderOpen(false);
    setSelectedAnswer(null);
    if (!compactReader) sourceTrigger.current?.focus({ preventScroll: true });
    sourceTrigger.current = null;
  }

  async function openOriginal(url: string, answer: Answer, trigger?: HTMLElement) {
    closeOriginal(); setSelectedAnswer(answer);
    const current = new AbortController(); sourceRequest.current = current; setOriginal({ url });
    revealSources(trigger);
    try { const result = await request<Source | { source: Source }>(url, { signal: current.signal }); if (!current.signal.aborted) setOriginal({ url, source: 'source' in result ? result.source : result }); }
    catch (error) { if (!current.signal.aborted) setOriginal({ url, error: errorText(error) }); }
    finally { if (sourceRequest.current === current) sourceRequest.current = null; }
  }

  function selectSources(answer: Answer, trigger: HTMLElement) { closeOriginal(); setSelectedAnswer(answer); revealSources(trigger); }
  const citations = new Map(selectedAnswer?.citations?.map(({ number, url }) => [number, url]));
  const sourceByUrl = new Map(selectedAnswer?.sources.map((source) => [source.url, source]));
  const citedUrls = new Set(citations.values());
  const otherSources = [...sourceByUrl.values()].filter(({ url }) => !citedUrls.has(url));
  const originalSource = original?.source;
  const originalCitation = original && [...citations].filter(([, url]) => url === original.url).map(([number]) => number).join('、');
  const libraryLabel = (id: string) => user.libraries.find((item) => item.id === id)?.name ?? id;
  const conversationTitle = history.find(({ id }) => id === conversationId)?.title ?? turns[0]?.question ?? pending?.question;
  const limitExceeded = question.trim().length > questionLimit;
  const readOnly = !!conversationId && !user.agentAvailable;
  const needsDetail = !!conversationId && !detailReady;
  const isLanding = !turns.length && !pending && !conversationId;
  const historyContent = <section className="qa-history" aria-label="历史会话">
    <Button label="新建对话" size="sm" variant="secondary" width="100%" icon={<MessageSquarePlus size={16} />} onClick={resetConversation} />
    <header className="qa-history-heading"><h2>历史会话</h2></header>
    {historyError && <p className="qa-message" role="alert">{historyError} <button type="button" onClick={() => void loadHistory()}>重试</button></p>}
    {!history.length && !historyLoading && !historyError && <p className="qa-meta">暂无历史会话</p>}
    <ul className="qa-history-list">{history.map((item) => <li key={item.id}><button type="button" className="qa-history-row" aria-current={conversationId === item.id ? 'page' : undefined} onClick={() => selectConversation(item.id)}><strong>{item.title}</strong><small>{user.libraries.find(({ id }) => id === item.library)?.name ?? (item.library ? item.library : '全部知识库')}</small></button></li>)}</ul>
    {historyLoading && <p className="qa-progress" role="status">正在加载历史会话</p>}
    {cursor && <Button label="加载更多会话" variant="ghost" size="sm" isDisabled={historyLoading} onClick={() => { timers.current.forEach(clearTimeout); void loadHistory(cursor); }} />}
  </section>;
  const composer = <ChatComposer value={question} onChange={setQuestion} onSubmit={(value) => void ask(value)} onStop={stop} isStopShown={loading} isDisabled={loading || detailLoading || readOnly} density="spacious" elevation="none" placeholder={conversationId && user.agentAvailable ? '继续提问' : '输入你的问题'} status={limitExceeded ? { type: 'error', message: '问题最多输入 500 个字符。' } : undefined} input={<ChatComposerInput label="输入问题" maxRows={5} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && limitExceeded && !event.nativeEvent.isComposing) event.preventDefault(); }} />} footerActions={<Selector label="选择知识库" isLabelHidden variant="ghost" size="sm" startIcon={<Library size={16} />} value={library || 'all'} options={[{ value: 'all', label: '全部知识库' }, ...user.libraries.map(({ id, name }) => ({ value: id, label: name }))]} onChange={(value) => { const next = value === 'all' ? '' : value ?? ''; if (next !== library) { resetConversation(); setLibrary(next); } }} isDisabled={loading || detailLoading} />} sendButton={loading ? <Button label="停止生成" variant="secondary" icon={<Square size={15} />} onClick={stop} /> : <Button label="提问" variant="primary" icon={<ArrowUp size={17} />} isDisabled={!question.trim() || limitExceeded || detailLoading || readOnly} onClick={() => void ask(question)} />} />;
  const sources = selectedAnswer && <section id="qa-sources" aria-labelledby="qa-sources-heading">
    <header className="qa-panel-heading">
      <BookOpen size={18} aria-hidden="true" /><h2 ref={sourceHeading} tabIndex={-1} id="qa-sources-heading">{original ? '原文证据' : '回答来源'}</h2>
      <Button label="关闭来源" tooltip="关闭来源" size="sm" variant="ghost" isIconOnly icon={<X size={17} />} onClick={dismissSources} />
    </header>
    {original ? <>
      <Button label="返回来源列表" variant="ghost" size="sm" icon={<ArrowLeft size={15} />} onClick={() => { closeOriginal(); focusSourceHeading(); }} />
      {original.error ? <section className="reader-retry"><p className="qa-message" role="alert">{original.error}</p>
        <Button label="重新打开" variant="secondary" size="sm" icon={<RefreshCw size={14} />} onClick={() => void openOriginal(original.url, selectedAnswer)} />
      </section> : originalSource ? <SourceExcerpt key={original.url} source={originalSource} libraryLabel={libraryLabel(originalSource.library)} citation={originalCitation || undefined} />
        : <p className="qa-progress" role="status"><LoaderCircle className="spin" size={16} /> 正在打开原文</p>}
    </> : <>
      <p className="qa-meta">{citations.size ? `${citations.size} 条回答引用` : sourceByUrl.size ? `${sourceByUrl.size} 条检索结果` : '没有找到相关来源'}</p>
      {citations.size > 0 && <ul className="qa-source-list">{[...citations].map(([number, url]) => <SourceRow key={number} source={sourceByUrl.get(url)} number={number} onOpen={() => void openOriginal(url, selectedAnswer)} />)}</ul>}
      {otherSources.length > 0 && <>
        {citations.size > 0 && <h3 className="qa-other-heading">其他检索结果</h3>}
        <ul className="qa-source-list">{otherSources.map((source) => <SourceRow key={source.url} source={source} onOpen={() => void openOriginal(source.url, selectedAnswer)} />)}</ul>
      </>}
    </>}
  </section>;

  return <section className={`qa-workspace ${isLanding ? 'qa-landing' : 'qa-session'}`}>
    {historyHost && createPortal(historyContent, historyHost)}
    <Drawer isOpen={drawerOpen} onOpenChange={setDrawerOpen} label="历史会话" side="start">{historyContent}</Drawer>
    {compactReader && <Drawer isOpen={readerOpen && !!selectedAnswer} onOpenChange={(open) => { if (!open) dismissSources(); }} label="回答来源">{sources}</Drawer>}
    <header className="qa-toolbar">
      {!isLanding && <section className="qa-thread-title">
        <h1 title={conversationTitle}>{conversationTitle ?? '知识库问答'}</h1><p><Library size={13} aria-hidden="true" />{library ? libraryLabel(library) : '全部知识库'}</p>
      </section>}
      <section className="qa-mobile-actions" aria-label="会话操作">
        <Button label="历史会话" variant="ghost" size="sm" tooltip="历史会话" isIconOnly icon={<History size={17} />} onClick={() => setDrawerOpen(true)} />
        <Button label="新建对话" variant="secondary" size="sm" icon={<MessageSquarePlus size={16} />} onClick={resetConversation} />
      </section>
    </header>
    {isLanding && <header className="qa-intro"><i className="qa-mark" aria-hidden="true"><Sparkles size={25} /></i><h1>今天可以帮你什么？</h1><p>从劳动法与婚姻家庭法律资料中查找、总结和解释。</p></header>}
    <section className={`qa-columns ${selectedAnswer && !compactReader ? 'qa-with-sources' : ''}`} aria-label="问答内容">
      <section className="qa-thread" aria-label="当前问答">
        <section className="qa-transcript" ref={transcript} hidden={isLanding && !message} aria-label="对话内容" tabIndex={0}>
        {before && <Button label="加载更早记录" variant="ghost" size="sm" isDisabled={detailLoading} onClick={() => conversationId && void loadDetail(conversationId, before)} />}
        {detailLoading && <p className="qa-progress" role="status"><LoaderCircle className="spin" size={18} /> 正在加载会话</p>}
        {!detailLoading && conversationId && !turns.length && !pending && !message && <p className="qa-meta">旧会话暂无可显示的历史</p>}
        {turns.map((turn) => <TurnView key={turn.sequence} question={turn.question} answer={turn.answer} selectedAnswer={selectedAnswer} original={original} onSelect={selectSources} onOpen={openOriginal} onRetry={() => void ask(turn.question)} />)}
        {pending && <TurnView question={pending.question} answer={pending.answer} selectedAnswer={selectedAnswer} original={original} onSelect={selectSources} onOpen={openOriginal} onRetry={() => void ask(pending.question)} />}
        {pending?.preview && <article className="qa-answer" aria-busy={loading}><header><i className="qa-mark" aria-hidden="true"><Sparkles size={17} /></i><h2>知识库回答</h2></header><p>{pending.preview}</p></article>}
        {loading && !pending?.preview && <p className="qa-progress" role="status"><LoaderCircle className="spin" size={18} /> {stage ? progressText[stage] : '正在检索并生成回答'}</p>}
          {message && <p className="qa-message" role="alert">{message}</p>}
        </section>
        <footer className="qa-dock">
          {scrollableTranscript && isScrolledUp && <section className="qa-jump"><Button label="查看最新消息" tooltip="查看最新消息" variant="secondary" elevation="low" size="sm" isIconOnly icon={<ArrowDown size={17} />} onClick={() => { scrollToBottom(); transcript.current?.focus({ preventScroll: true }); }} /></section>}
          {needsDetail ? (!detailLoading && <Button label="重新加载会话" variant="secondary" onClick={() => void loadDetail(conversationId)} />)
          : readOnly ? <p className="qa-meta">当前无法继续此会话，历史记录仍可查看。新建对话可进行单轮问答。</p> : composer}</footer>
        {isLanding && <section className="qa-suggestions" aria-labelledby="qa-suggestions-title"><h2 id="qa-suggestions-title">快速开始</h2><ul>{starterQuestions.map(({ text, Icon }) => <li key={text}><button className="qa-suggestion" type="button" onClick={() => void ask(text)}><Icon size={17} aria-hidden="true" /><strong>{text}</strong><ArrowRight size={15} aria-hidden="true" /></button></li>)}</ul></section>}
      </section>
      {!compactReader && sources && <aside className="qa-sources" aria-labelledby="qa-sources-heading">{sources}</aside>}
    </section>
  </section>;
}

function TurnView({ question, answer, selectedAnswer, original, onSelect, onOpen, onRetry }: { question: string; answer?: Answer | null; selectedAnswer: Answer | null; original: OpenSource | null; onSelect: (answer: Answer, trigger: HTMLElement) => void; onOpen: (url: string, answer: Answer, trigger: HTMLElement) => void; onRetry: () => void }) {
  const citations = new Map(answer?.citations?.map(({ number, url }) => [number, url]));
  const text = answer?.answer || (answer?.status === 'generation_unavailable' ? `回答生成服务暂不可用${answer.sources.length ? '，请查看检索来源' : ''}。` : '没有足够的资料回答此问题。');
  const parts = answerCitationParts(text, citations);
  const inline = new Set(parts.map(({ number }) => number));
  const remaining = [...citations].filter(([number]) => !inline.has(number));
  const title = answer?.status === 'clarification_required' ? '需要补充信息'
    : answer?.status === 'insufficient' ? '未找到足够资料'
      : answer?.status === 'direct_reply' ? '回答' : '知识库回答';
  return <>
    <header className="qa-question"><strong>你的问题</strong><p>{question}</p></header>
    {answer === null ? <p className="qa-message">此回答暂不可查看。</p> : answer && <article className="qa-answer">
      <header><i className="qa-mark" aria-hidden="true"><Sparkles size={17} /></i><h2>{title}</h2></header>
      <p>{parts.map(({ text: part, number }, index) => {
        const url = number && citations.get(number);
        return url ? <button key={index} type="button" className="qa-citation" aria-label={`查看引用 ${number}`}
          aria-controls={selectedAnswer === answer ? 'qa-sources' : undefined} aria-pressed={selectedAnswer === answer && original?.url === url}
          onClick={(event) => onOpen(url, answer, event.currentTarget)}>{number}</button> : part;
      })}</p>
      {remaining.length > 0 && <ul className="qa-extra-citations" aria-label="回答引用">{remaining.map(([number, url]) => <li key={number}>
        <button className="qa-citation" type="button" aria-label={`查看引用 ${number}`} aria-controls={selectedAnswer === answer ? 'qa-sources' : undefined}
          aria-pressed={selectedAnswer === answer && original?.url === url} onClick={(event) => onOpen(url, answer, event.currentTarget)}>{number}</button>
      </li>)}</ul>}
      {answer.status === 'generation_unavailable' && <p className="qa-status-explanation">模型暂时不可用；当前内容只包含检索结果。</p>}
      {answer.retrieval?.degraded && <small className="qa-degraded">当前使用关键词检索，结果可能不完整。</small>}
      <footer className="qa-answer-actions">
        {answer.status === 'generation_unavailable' && <Button label="重试回答" variant="primary" size="sm" icon={<RefreshCw size={14} />} onClick={onRetry} />}
        {answer.answer && <CopyTextButton text={answer.answer} label="复制回答" />}
        {answer.sources.length > 0 && <Button label={citations.size ? `${citations.size} 条引用` : '查看检索来源'} variant="ghost" size="sm" icon={<BookOpen size={15} />}
          onClick={(event) => onSelect(answer, event.currentTarget)} />}
      </footer>
    </article>}
  </>;
}
function SourceRow({ source, number, onOpen }: { source?: SourceSummary; number?: string; onOpen: () => void }) {
  const section = source ? sourceSection(source) : '';
  return <li><button className="qa-source-row" type="button" onClick={onOpen}>
    <i className="qa-source-marker" aria-hidden="true">{number ?? <FileText size={16} />}</i>
    <strong>{source?.title ?? `引用 ${number}`}</strong>
    {section && <small>{section}</small>}
    <ArrowRight className="qa-source-arrow" size={15} aria-hidden="true" />
  </button></li>;
}
