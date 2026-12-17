import { useEffect, useRef, useState } from 'react';
import type { FormEvent, MouseEvent } from 'react';
import { ChevronRight, FileText, LoaderCircle, MessageSquarePlus, Search } from 'lucide-react';
import { requestAnswer } from './answer-stream.js';
import type { AnswerStage } from './answer-stream.js';
import { errorText, request } from './shared.js';
import type { Answer, Rating, Source, User } from './shared.js';

const progressText: Record<AnswerStage, string> = {
  searching: '正在检索相关资料',
  deciding: '正在判断资料是否充分',
  requerying: '正在重新检索相关资料',
  generating: '正在生成回答',
};

type Props = { user: User; openSource: (source: Source) => void; openCitation: (url: string) => void; detailLoading: boolean };
type SavedConversation = { id: string; library: string };
const conversationKey = (username: string) => `rag.answer.conversation:${username}`;

function saveConversation(username: string, value?: SavedConversation) {
  try {
    const key = conversationKey(username);
    if (value) sessionStorage.setItem(key, JSON.stringify(value));
    else sessionStorage.removeItem(key);
  } catch { /* Continuing in memory still works without browser storage. */ }
}

export const clearAnswerConversation = (username: string) => saveConversation(username);

function restoreConversation(user: User): SavedConversation | undefined {
  if (!user.agentAvailable) return;
  try {
    const saved = JSON.parse(sessionStorage.getItem(conversationKey(user.username)) ?? 'null') as Partial<SavedConversation> | null;
    if (saved && typeof saved.id === 'string' && saved.id && saved.id.length <= 128 && typeof saved.library === 'string' &&
        (!saved.library || user.libraries.some(({ id }) => id === saved.library))) {
      return { id: saved.id, library: saved.library };
    }
  } catch { /* Ignore missing or invalid tab state. */ }
}

export function AnswerWorkflow(props: Props) {
  return <AnswerSession key={props.user.username} {...props} />;
}

function AnswerSession({ user, openSource, openCitation, detailLoading }: Props) {
  const [saved] = useState(() => restoreConversation(user));
  const [question, setQuestion] = useState('');
  const [library, setLibrary] = useState(saved?.library ?? '');
  const [conversationId, setConversationId] = useState<string | undefined>(saved?.id);
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [loading, setLoading] = useState(false);
  const [stage, setStage] = useState<AnswerStage | null>(null);
  const [message, setMessage] = useState('');
  const [rating, setRating] = useState<Rating | null>(null);
  const [feedbackBusy, setFeedbackBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => { controller.current?.abort(); controller.current = null; }, []);
  function resetConversation() {
    controller.current?.abort();
    controller.current = null;
    clearAnswerConversation(user.username);
    setLoading(false); setStage(null); setConversationId(undefined); setAnswer(null); setRating(null); setMessage(''); setQuestion('');
  }

  async function ask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!question.trim() || controller.current) return;
    const submittedQuestion = question;
    const current = new AbortController();
    controller.current = current; setLoading(true); setStage(null); setAnswer(null); setRating(null); setMessage('');
    try {
      const result = await requestAnswer({ question: question.trim(), library: library || undefined, conversationId }, current.signal, (nextStage) => {
        if (!current.signal.aborted) setStage(nextStage);
      });
      if (!current.signal.aborted) {
        setAnswer(result);
        if (result.conversationId) {
          setConversationId(result.conversationId);
          saveConversation(user.username, { id: result.conversationId, library });
        }
        if (result.status === 'answered' || result.status === 'clarification_required') {
          setQuestion((value) => value === submittedQuestion ? '' : value);
        }
      }
    } catch (error) {
      if (!current.signal.aborted) setMessage(errorText(error));
    } finally {
      if (controller.current === current) { controller.current = null; setLoading(false); }
    }
  }

  function stop(event: MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    controller.current?.abort();
    controller.current = null;
    setLoading(false);
    setMessage('已停止生成。');
  }
  async function sendFeedback(value: Rating) {
    if (!answer?.answerId || feedbackBusy) return;
    setFeedbackBusy(true); setMessage('');
    try {
      await request(`/api/answers/${encodeURIComponent(answer.answerId)}/feedback`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rating: value }) });
      setRating(value);
    } catch (error) { setMessage(errorText(error)); }
    finally { setFeedbackBusy(false); }
  }

  const citations = new Map(answer?.citations?.map((citation) => [citation.number, citation.url]) ?? []);
  return <>
    <form className="search-form" onSubmit={ask}><Search size={20} /><input aria-label="输入问题" placeholder="输入关于知识库的问题" value={question} onChange={(event) => setQuestion(event.target.value)} /><select aria-label="选择知识库" value={library} onChange={(event) => { resetConversation(); setLibrary(event.target.value); }}><option value="">全部知识库</option>{user.libraries.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select>{loading ? <button type="button" className="button secondary" onClick={stop}>停止生成</button> : <button className="button primary" disabled={!question.trim()}>提问</button>}</form>
    {user.agentAvailable && <button type="button" className="button small secondary" onClick={resetConversation}><MessageSquarePlus size={16} /> 新建对话</button>}
    {message && <p className="answer-message" role="status">{message}</p>}
    {loading && <div className="empty answer-loading" role="status"><LoaderCircle className="spin" size={22} /> {stage ? progressText[stage] : '正在检索并生成回答'}</div>}
    {answer && <><div className="section-heading"><div><h2>回答</h2>{answer.retrieval && <p>检索模式：{answer.retrieval.mode}{answer.retrieval.degraded ? ' · 检索服务已降级' : ''}</p>}</div></div><div className="answer-body"><p>{(answer.answer || (answer.status === 'insufficient' ? '没有足够的资料回答此问题。' : answer.status === 'generation_unavailable' ? '回答生成服务暂不可用，请查看检索来源。' : '')).split(/(\[\d+\])/g).map((part, index) => { const number = /^\[(\d+)\]$/.exec(part)?.[1]; const url = number && citations.get(number); return url ? <button key={index} type="button" className="citation" disabled={detailLoading} onClick={() => openCitation(url)} aria-label={`查看引用 ${number}`}>{part}</button> : part; })}</p>{answer.citations && answer.citations.length > 0 && <div className="citation-list">{answer.citations.map((citation) => <button key={`${citation.number}-${citation.url}`} type="button" className="citation" disabled={detailLoading} onClick={() => openCitation(citation.url)}>查看引用 [{citation.number}]</button>)}</div>}{answer.answerId && <div className="feedback"><span>{rating ? '感谢反馈' : '回答是否有帮助？'}</span>{([['helpful', '有帮助'], ['incorrect', '不正确'], ['missing_evidence', '缺少依据']] as const).map(([value, label]) => <button key={value} type="button" className={`button small secondary ${rating === value ? 'selected' : ''}`} disabled={feedbackBusy || !!rating} onClick={() => void sendFeedback(value)}>{label}</button>)}</div>}</div><div className="section-heading"><div><h2>检索来源</h2><p>找到 {answer.sources?.length ?? 0} 条相关内容</p></div>{detailLoading && <span className="muted">正在打开原文…</span>}</div>{answer.sources?.length ? <div className="results">{answer.sources.map((source, index) => <article className="result" key={`${source.id}-${index}`}><div className="result-icon"><FileText size={18} /></div><div className="result-content"><div className="result-meta"><span>{user.libraries.find((item) => item.id === source.library)?.name ?? source.library}</span>{source.section && <><span> / </span><span>{source.section}</span></>}</div><h3>{source.title}</h3><p>{source.text}</p><button className="text-button" disabled={detailLoading} onClick={() => openSource(source)}>查看原文 <ChevronRight size={15} /></button></div></article>)}</div> : <div className="empty">没有找到相关来源</div>}</>}
  </>;
}

