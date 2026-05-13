import http from 'http';
import { vecUpsertMemory } from './VectorStore';

const AHANA_NS = 'code_studio';

export const MEM_KEYS = { session: 'session', preferences: 'preferences', decisions: 'decisions', bugs: 'bugs', workspace: 'workspace' } as const;
export const MEM_LIMITS: Record<keyof typeof MEM_KEYS, number> = { session: 500, preferences: 100, decisions: 500, bugs: 500, workspace: 200 };

export interface MemEntry {
  type: string;
  content: string;
  context?: Record<string, unknown>;
  scope: string;
  timestamp: number;
}

async function _ahanaHttp(method: string, urlPath: string, body?: Record<string, unknown>): Promise<unknown> {
  return new Promise((resolve) => {
    const bodyStr = body ? JSON.stringify(body) : undefined;
    const req = http.request({
      method, hostname: '127.0.0.1', port: 9454, path: urlPath, timeout: 5000,
      headers: { 'Content-Type': 'application/json', ...(bodyStr ? { 'Content-Length': Buffer.byteLength(bodyStr) } : {}) }
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } });
    });
    req.on('error', () => resolve({}));
    req.on('timeout', () => { req.destroy(); resolve({}); });
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

export async function memGet(key: string): Promise<MemEntry[]> {
  const result = await _ahanaHttp('GET', `/get/${AHANA_NS}/${key}`);
  return Array.isArray(result) ? result as MemEntry[] : [];
}

export async function memSet(key: string, value: unknown): Promise<void> {
  await _ahanaHttp('POST', `/set/${AHANA_NS}/${key}`, { data: value });
}

export async function memStore(scope: keyof typeof MEM_KEYS, type: string, content: string, context?: Record<string, unknown>): Promise<void> {
  const entry: MemEntry = { type, content, context, scope, timestamp: Date.now() };
  const current = await memGet(scope);
  await memSet(scope, [...current, entry].slice(-MEM_LIMITS[scope]));
  await vecUpsertMemory(content, { type, scope, ...context });
}

export interface MemAll {
  session    : MemEntry[];
  preferences: MemEntry[];
  decisions  : MemEntry[];
  bugs       : MemEntry[];
  workspace  : MemEntry[];
}

export async function memGetAll(): Promise<MemAll> {
  const [session, preferences, decisions, bugs, workspace] = await Promise.all([
    memGet(MEM_KEYS.session),
    memGet(MEM_KEYS.preferences),
    memGet(MEM_KEYS.decisions),
    memGet(MEM_KEYS.bugs),
    memGet(MEM_KEYS.workspace),
  ]);
  return { session, preferences, decisions, bugs, workspace };
}

/**
 * buildMemoryContext — formats all memory entries into a string for injection
 * into system prompts.
 */
export async function buildMemoryContext(): Promise<string> {
  const all = await memGetAll();
  const lines: string[] = [];

  const fmt = (label: string, arr: MemEntry[], n: number): void => {
    const recent = arr.slice(-n);
    if (!recent.length) return;
    lines.push(`\n[${label}]`);
    recent.forEach((e) => {
      const ts = new Date(e.timestamp).toISOString().slice(0, 16);
      lines.push(`  ${ts} [${e.type || '?'}] ${e.content}`);
      if (e.context?.['file']) lines.push(`    → file: ${String(e.context['file'])}`);
    });
  };

  fmt('User Preferences',       all.preferences, 50);
  fmt('Architectural Decisions', all.decisions,   100);
  fmt('Recent Bugs Fixed',       all.bugs,        100);
  fmt('Workspace Facts',         all.workspace,   50);
  fmt('Session Events',          all.session,     100);
  return lines.join('\n');
}

/**
 * isAhanaFlowAlive — returns true when the AhanaFlow state server (port 9454)
 * responds with status "ok".
 */
export async function isAhanaFlowAlive(): Promise<boolean> {
  const r = await _ahanaHttp('GET', '/health') as Record<string, unknown> | null;
  return Boolean(r && (r as Record<string, unknown>)['status'] === 'ok');
}
