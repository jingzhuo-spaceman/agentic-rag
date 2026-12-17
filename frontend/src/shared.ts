export type LibraryInfo = { id: string; name: string; role: 'reader' | 'admin' };
export type User = { username: string; libraries: LibraryInfo[]; pdfMode?: 'local' | 'cloud'; agentAvailable?: boolean };
export type Source = { id: string; library: string; title: string; section: string; text: string; url: string };
export type Answer = { status: 'answered' | 'insufficient' | 'generation_unavailable' | 'clarification_required'; answer?: string; citations?: { number: string; url: string }[]; sources: Source[]; answerId?: string; conversationId?: string; retrieval?: { mode: string; degraded: boolean } };
export type Rating = 'helpful' | 'incorrect' | 'missing_evidence';
export type Version = { id: string; state: 'queued' | 'processing' | 'ready' | 'published' | 'superseded' | 'failed'; filename: string; attempts: number; error: string | null; createdAt: number };
export type Document = { id: string; key: string; title: string; library: string; withdrawn: boolean; currentVersionId: string | null; versions: Version[] };
export type Notice = { kind: 'error' | 'success'; text: string } | null;

export async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, options);
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message = data && typeof data === 'object' && 'error' in data && typeof data.error === 'string' ? data.error : `请求失败 (${response.status})`;
    throw new Error(message);
  }
  return data as T;
}

export function errorText(error: unknown) { return error instanceof Error ? error.message : '请求失败，请重试'; }
export function dateText(value: number) { const date = new Date(value); return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }); }
