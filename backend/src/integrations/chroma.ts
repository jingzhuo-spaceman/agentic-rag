import { ChromaClient } from 'chromadb';

export function vectorClient() {
  const url = new URL(process.env.CHROMA_URL ?? 'http://127.0.0.1:8000');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('CHROMA_URL must point to a loopback service');
  }
  return new ChromaClient({
    host: url.hostname,
    port: url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80,
    ssl: url.protocol === 'https:',
  });
}

