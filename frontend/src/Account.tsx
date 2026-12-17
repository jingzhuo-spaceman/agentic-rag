import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ChevronRight, Copy, UserPlus, X } from 'lucide-react';
import { dateText, errorText, request } from './shared.js';

export function Registration({ onComplete, onBack }: { onComplete: (username: string) => void; onBack: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function register(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setError('');
    setBusy(true);
    try {
      const { username } = await request<{ username: string }>('/api/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: fields.get('code'), password: fields.get('password') }),
      });
      onComplete(username);
    } catch (error) { setError(errorText(error)); }
    finally { setBusy(false); }
  }
  return <>
    <h1>邀请注册</h1>
    {error && <div className="notice error" role="alert">{error}</div>}
    <form className="form-stack" onSubmit={register}>
      <label>邀请码<input name="code" autoComplete="off" spellCheck={false} required /></label>
      <label>设置密码<input name="password" type="password" autoComplete="new-password" minLength={12}
        maxLength={128} required /><small>12 至 128 个字符</small></label>
      <button className="button primary wide" disabled={busy}>{busy ? '正在注册…' : '创建账号'} <ChevronRight size={16} /></button>
      <button className="text-button" type="button" disabled={busy} onClick={onBack}>返回登录</button>
    </form>
  </>;
}

export function MemberInvite() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [invite, setInvite] = useState<{ code: string; expiresAt: number } | null>(null);
  const [copied, setCopied] = useState(false);

  async function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const username = String(new FormData(event.currentTarget).get('username')).trim();
    setError('');
    setBusy(true);
    try {
      setInvite(await request('/api/manage/invites', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username }),
      }));
    } catch (error) { setError(errorText(error)); }
    finally { setBusy(false); }
  }

  async function copy(input: HTMLInputElement | null) {
    input?.select();
    if (!invite) return;
    try { await navigator.clipboard.writeText(invite.code); setCopied(true); }
    catch { setCopied(false); }
  }
  const codeInput = useRef<HTMLInputElement>(null);
  return <>
    <button className="button secondary" onClick={() => dialog.current?.showModal()}><UserPlus size={16} /> 邀请成员</button>
    <dialog ref={dialog} className="dialog invite-dialog" aria-labelledby="invite-title"
      onCancel={(event) => { if (busy) event.preventDefault(); }}
      onClose={() => { setInvite(null); setCopied(false); setError(''); }}>
      <div className="dialog-header">
        <h2 id="invite-title">邀请成员</h2>
        <button className="icon-button" aria-label="关闭邀请" disabled={busy} onClick={() => dialog.current?.close()}><X size={19} /></button>
      </div>
      {invite ? <div className="form-stack invite-body">
        <label>一次性邀请码<input ref={codeInput} value={invite.code} readOnly onFocus={(event) => event.target.select()} /></label>
        <small>有效期至 {dateText(invite.expiresAt)}</small>
        <button className="button secondary" onClick={() => void copy(codeInput.current)}><Copy size={16} /> {copied ? '已复制' : '复制邀请码'}</button>
      </div> : <form className="form-stack invite-body" onSubmit={issue}>
        {error && <div className="notice error" role="alert">{error}</div>}
        <label>成员用户名<input name="username" autoComplete="off" pattern="[a-z0-9_\-]{1,32}" required /></label>
        <button className="button primary" disabled={busy}>生成邀请码</button>
      </form>}
    </dialog>
  </>;
}
