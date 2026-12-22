import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { markdownSections } from './markdown.ts';
import { parseMineru } from '../integrations/mineru-cloud.ts';
import type { KnowledgeStore } from '../database/knowledge-store.ts';
import type { ParsedDocumentFormat } from './formats.ts';
import type { Observability } from '../runtime/observability.ts';

export function createWorker(store: KnowledgeStore, token?: string, parse = parseMineru,
  local?: (path: string, format: ParsedDocumentFormat) => Promise<string>, pdfMode: 'local' | 'cloud' = local ? 'local' : 'cloud',
  observability?: Pick<Observability, 'batch' | 'backlog'>) {
  let active: Promise<boolean> | undefined;
  let backlogRevision = 0;
  let publishedRevision = 0;

  async function publishBacklog() {
    if (!observability) return;
    const revision = ++backlogRevision;
    try {
      const { pending, oldestTimestampMs } = await store.ingestionBacklog();
      if (revision > publishedRevision) {
        observability.backlog('ingestion', pending, oldestTimestampMs === null ? undefined : oldestTimestampMs / 1000);
        publishedRevision = revision;
      }
    } catch { /* Telemetry must not affect queue processing. */ }
  }

  async function processOne() {
    const startedAt = performance.now();
    const job = await store.claim();
    if (!job) return false;
    let outcome: 'succeeded' | 'failed' | 'pending' | 'cancelled' = 'failed';
    let reason: string | undefined = 'read_failed';
    let markdown: string;
    try {
      const filePath = store.filePath(job);
      if (job.format === 'md') {
        markdown = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(filePath));
      } else if (job.format === 'pdf' && pdfMode === 'cloud') {
        reason = 'parse_failed';
        if (await store.localPdf(job.id)) throw new Error('该 PDF 仅允许本机解析');
        if (!token) throw new Error('尚未配置 MinerU Token');
        const result = await parse({ filePath, token, batchId: job.batchId, saveBatchId: (id) => store.saveBatch(job.id, id) });
        if (result.state === 'pending') {
          reason = 'persist_failed';
          outcome = await store.delay(job.id) ? 'pending' : 'cancelled';
          reason = outcome === 'pending' ? 'awaiting_parser' : 'job_no_longer_processing';
          return true;
        }
        markdown = result.markdown;
      } else {
        reason = 'parse_failed';
        if (!local) throw new Error('尚未配置本机 MinerU 解析');
        markdown = await local(filePath, job.format);
      }
      reason = 'invalid_document';
      const sections = markdownSections(markdown, {
        includeHeadingOnly: job.format !== 'md' && job.format !== 'pdf', stripPageMarkers: job.format === 'pdf',
      });
      if (sections.length === 0) throw new Error('文档没有可检索的正文');
      if (sections.length > 4000) throw new Error('文档的段落过多');
      reason = 'persist_failed';
      outcome = await store.ready(job.id, sections) ? 'succeeded' : 'cancelled';
      reason = outcome === 'succeeded' ? undefined : 'job_no_longer_processing';
    } catch (error) {
      const message = job.format !== 'md' && error instanceof Error
        ? error.message : error instanceof TypeError ? 'Markdown 必须使用 UTF-8 编码' :
          error instanceof Error && error.message.startsWith('文档') ? error.message : '无法处理文件';
      const failureReason = reason;
      reason = 'persist_failed';
      if (await store.fail(job.id, message.slice(0, 250))) {
        reason = failureReason;
      } else {
        outcome = 'cancelled';
        reason = 'job_no_longer_processing';
      }
    } finally {
      try {
        observability?.batch('ingestion', {
          batchRunId: randomUUID(), outcome, durationSeconds: (performance.now() - startedAt) / 1000, items: 1, reason,
        });
      } catch { /* Telemetry must not affect queue processing. */ }
    }
    return true;
  }

  return {
    waitForIdle: () => active,
    tick() {
      if (active) {
        void publishBacklog();
      } else {
        active = processOne().finally(async () => {
          await publishBacklog();
          active = undefined;
        });
      }
      return active;
    },
  };
}
