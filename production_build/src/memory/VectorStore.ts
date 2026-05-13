import http from 'http';
import crypto from 'crypto';

export interface VecPoint {
  id: string;
  text: string;
  payload: Record<string, unknown>;
}

async function _vecHttp(method: string, urlPath: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {  // fail-open: never reject
    const bodyStr = body ? JSON.stringify(body) : undefined;
    const req = http.request({
      method, hostname: '127.0.0.1', port: 9453, path: urlPath,
      timeout: 5000,
      headers: { 'Content-Type': 'application/json', ...(bodyStr ? { 'Content-Length': Buffer.byteLength(bodyStr) } : {}) }
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { try { resolve(data ? JSON.parse(data) as Record<string, unknown> : {}); } catch { resolve({}); } });
      res.on('error', () => resolve({}));
    });
    req.on('error', () => resolve({}));
    req.on('timeout', () => { req.destroy(); resolve({}); });
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

export async function vecEnsureCollection(name: string): Promise<void> {
  await _vecHttp('POST', `/collections/${name}`);
}

export async function vecUpsertMemory(text: string, payload: Record<string, unknown>): Promise<void> {
  const id = crypto.createHash('sha256').update(text).digest('hex');
  await _vecHttp('POST', '/upsert', {
    collection: 'gemma4_memories',
    points: [{ id, text, payload: { ...payload, source: 'code_studio', ts: Date.now() } }]
  });
}
