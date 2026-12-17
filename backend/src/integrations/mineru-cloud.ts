import { spawn } from 'node:child_process';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const API = 'https://mineru.net/api/v4';
const TIMEOUT = 30_000;
const MAX_PDF = 200 * 1024 * 1024;
const MAX_ZIP = 64 * 1024 * 1024;
const MAX_MARKDOWN = 16 * 1024 * 1024;
const MAX_JSON = 1024 * 1024;

async function readBounded(response: Response, limit: number): Promise<Buffer> {
  const length = response.headers.get('content-length');
  if (length && Number(length) > limit) {
    await response.body?.cancel().catch(() => {});
    throw new Error('MinerU response exceeds size limit');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) throw new Error('MinerU response exceeds size limit');
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  return Buffer.concat(chunks, size);
}

async function request(url: string, init: RequestInit, limit: number): Promise<Buffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal, redirect: 'error' });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error('MinerU request failed');
    }
    return await readBounded(response, limit);
  } catch {
    throw new Error('MinerU request failed');
  } finally {
    clearTimeout(timer);
  }
}

function externalUrl(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid MinerU response');
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error();
    return url.href;
  } catch {
    throw new Error('Invalid MinerU response');
  }
}

async function api(path: string, token: string, body?: unknown): Promise<any> {
  const bytes = await request(`${API}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, MAX_JSON);
  try {
    const result = JSON.parse(bytes.toString('utf8'));
    if (result?.code !== 0 || !result.data || typeof result.data !== 'object') throw new Error();
    return result.data;
  } catch {
    throw new Error('Invalid MinerU response');
  }
}

async function unzip(args: string[], limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn('unzip', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    const timer = setTimeout(() => { failed = true; child.kill('SIGKILL'); }, TIMEOUT);
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) { failed = true; child.kill('SIGKILL'); } else chunks.push(chunk);
    });
    child.on('error', () => { failed = true; });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (failed || code !== 0) reject(new Error('Invalid MinerU result archive'));
      else resolve(Buffer.concat(chunks, size));
    });
  });
}

async function markdownFromZip(zip: Buffer): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mineru-'));
  try {
    const path = join(dir, 'result.zip');
    await writeFile(path, zip, { mode: 0o600 });
    const entries = (await unzip(['-Z1', path], MAX_JSON)).toString('utf8').split('\n').filter(Boolean);
    const candidates = entries.filter((entry) => {
      const parts = entry.split('/');
      return !entry.startsWith('/') && parts.every((part) => part && part !== '.' && part !== '..') &&
        !/[\\\[\]*?\r\n]/.test(entry) && entry.toLowerCase().endsWith('.md');
    });
    candidates.sort((a, b) => Number(b.split('/').pop()?.toLowerCase() === 'full.md') - Number(a.split('/').pop()?.toLowerCase() === 'full.md') || a.localeCompare(b));
    const selected = candidates[0];
    if (!selected || entries.filter((entry) => entry === selected).length !== 1) throw new Error('Invalid MinerU result archive');
    return new TextDecoder('utf-8', { fatal: true }).decode(await unzip(['-p', path, selected], MAX_MARKDOWN));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function parseMineru(input: {
  filePath: string;
  token: string;
  batchId: string | null;
  saveBatchId: (id: string | null) => void | Promise<unknown>;
}): Promise<{ state: 'pending' } | { state: 'complete'; markdown: string }> {
  try {
    if (!input.batchId) {
      const file = await open(input.filePath, 'r');
      let pdf: Buffer;
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > MAX_PDF) throw new Error();
        pdf = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < pdf.length) {
          const { bytesRead } = await file.read(pdf, offset, pdf.length - offset, offset);
          if (!bytesRead) throw new Error();
          offset += bytesRead;
        }
      } finally { await file.close(); }
      const data = await api('/file-urls/batch', input.token, { files: [{ name: basename(input.filePath) }], model_version: 'vlm' });
      if (typeof data.batch_id !== 'string' || !data.batch_id || !Array.isArray(data.file_urls) || data.file_urls.length !== 1) throw new Error();
      await request(externalUrl(data.file_urls[0]), { method: 'PUT', body: new Uint8Array(pdf) }, MAX_JSON);
      await input.saveBatchId(data.batch_id);
      return { state: 'pending' };
    }
    const data = await api(`/extract-results/batch/${encodeURIComponent(input.batchId)}`, input.token);
    if (!Array.isArray(data.extract_result) || data.extract_result.length > 1) throw new Error();
    if (data.extract_result.length === 0) return { state: 'pending' };
    const result = data.extract_result[0];
    if (['pending', 'running', 'converting', 'waiting-file'].includes(result?.state)) return { state: 'pending' };
    if (result?.state !== 'done') throw new Error();
    const zip = await request(externalUrl(result.full_zip_url), {}, MAX_ZIP);
    return { state: 'complete', markdown: await markdownFromZip(zip) };
  } catch {
    throw new Error('MinerU processing failed');
  }
}
