import { readFile } from 'node:fs/promises';
import { markdownSections } from './markdown.ts';
import { parseMineru } from '../integrations/mineru-cloud.ts';
import type { KnowledgeStore } from '../database/knowledge-store.ts';

export function createWorker(store: KnowledgeStore, token?: string, parse = parseMineru, local?: (path: string) => Promise<string>) {
  let active: Promise<boolean> | undefined;

  async function processOne() {
    const job = await store.claim();
    if (!job) return false;
    let markdown: string;
    try {
      const filePath = store.filePath(job);
      if (job.format === 'pdf') {
        if (local) {
          markdown = await local(filePath);
        } else {
          if (await store.localPdf(job.id)) throw new Error('该 PDF 仅允许本机解析');
          if (!token) throw new Error('尚未配置 MinerU Token');
          const result = await parse({ filePath, token, batchId: job.batchId, saveBatchId: (id) => store.saveBatch(job.id, id) });
          if (result.state === 'pending') {
            await store.delay(job.id);
            return true;
          }
          markdown = result.markdown;
        }
      } else {
        markdown = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(filePath));
      }
      const sections = markdownSections(markdown);
      if (sections.length === 0) throw new Error('文档没有可检索的正文');
      if (sections.length > 4000) throw new Error('文档的段落过多');
      await store.ready(job.id, sections);
    } catch (error) {
      const message = job.format === 'pdf' && error instanceof Error
        ? error.message : error instanceof TypeError ? 'Markdown 必须使用 UTF-8 编码' :
          error instanceof Error && error.message.startsWith('文档') ? error.message : '无法处理文件';
      await store.fail(job.id, message.slice(0, 250));
    }
    return true;
  }

  return {
    waitForIdle: () => active,
    tick() {
      active ??= processOne().finally(() => { active = undefined; });
      return active;
    },
  };
}
