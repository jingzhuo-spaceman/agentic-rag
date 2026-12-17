import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { imageFormats, type ParsedDocumentFormat } from '../documents/formats.ts';

const TIMEOUT = 15 * 60_000;
const MAX_OUTPUT = 1024 * 1024;
const MAX_MARKDOWN = 16 * 1024 * 1024;

export async function parseLocalMineru(filePath: string, executable = join(homedir(), '.local/bin/mineru-kit'),
  format: ParsedDocumentFormat = 'pdf'): Promise<string> {
  let dir: string | undefined;
  try {
    dir = await mkdtemp(join(tmpdir(), 'mineru-local-'));
    let input = resolve(filePath);
    if (format !== 'pdf') {
      // Native parsers can resolve relative resources alongside the input file.
      const inputDir = join(dir, 'input');
      await mkdir(inputDir);
      input = join(inputDir, `source.${format}`);
      await copyFile(filePath, input);
    }
    const output = join(dir, 'result.md');
    const isImage = imageFormats.some((imageFormat) => imageFormat === format);
    const tier = format === 'pdf' ? 'standard' : isImage ? 'basic' : 'flash';
    const args = ['parse', input, '-o', output, '--tier', tier];
    if (isImage) args.push('--ocr-mode', 'ocr');
    await new Promise<void>((resolvePromise, reject) => {
      const child = spawn(executable, args, {
        env: { ...process.env, MINERU_MODEL_SOURCE: 'local' },
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let failed = false;
      let size = 0;
      const stop = () => {
        failed = true;
        try {
          if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch { child.kill('SIGKILL'); }
      };
      const timer = setTimeout(stop, TIMEOUT);
      const consume = (chunk: Buffer) => { size += chunk.length; if (size > MAX_OUTPUT && !failed) stop(); };
      child.stdout.on('data', consume);
      child.stderr.on('data', consume);
      child.on('error', () => { failed = true; });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (failed || code !== 0) reject(new Error('Local MinerU processing failed'));
        else resolvePromise();
      });
    });
    const file = await open(output, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MAX_MARKDOWN) throw new Error();
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw new Error();
        offset += bytesRead;
      }
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } finally {
      await file.close();
    }
  } catch {
    throw new Error('Local MinerU processing failed');
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}
