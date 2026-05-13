/**
 * DiffReviewer.test.ts — Unit tests for reviewDiff.
 *
 * We mock ChatClient to avoid real HTTP calls.
 */

import * as fs   from 'fs';
import * as path from 'path';
import * as os   from 'os';

// Mock ChatClient before importing DiffReviewer so DiffReviewer gets the mock.
jest.mock('../src/server/ChatClient', () => ({
  callChatWithRetry: jest.fn(),
}));

import { reviewDiff } from '../src/server/DiffReviewer';
import { callChatWithRetry } from '../src/server/ChatClient';

const mockCallChat = callChatWithRetry as jest.MockedFunction<typeof callChatWithRetry>;

// ── Helpers ───────────────────────────────────────────────────────────────────

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'diffrev-'));
  mockCallChat.mockReset();
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true });
});

function writeFile(name: string, content: string): string {
  const p = path.join(tmpDir, name);
  fs.writeFileSync(p, content, 'utf8');
  return p;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('reviewDiff', () => {
  it('returns { ok: true } when file does not exist', async () => {
    const result = await reviewDiff('nonexistent.ts', 'old', 'new', tmpDir);
    expect(result).toEqual({ ok: true });
    expect(mockCallChat).not.toHaveBeenCalled();
  });

  it('returns { ok: true } when old_str is not in file (apply_diff will catch it)', async () => {
    writeFile('app.ts', 'function hello() { return 1; }');
    const result = await reviewDiff('app.ts', 'this string is not present', 'new', tmpDir);
    expect(result).toEqual({ ok: true });
    expect(mockCallChat).not.toHaveBeenCalled();
  });

  it('returns { ok: true } when LLM says APPROVED', async () => {
    writeFile('app.ts', 'function hello() { return 1; }');
    mockCallChat.mockResolvedValueOnce({
      choices: [{ message: { role: 'assistant', content: 'APPROVED' }, finish_reason: 'stop' }],
    });
    const result = await reviewDiff('app.ts', 'return 1', 'return 2', tmpDir);
    expect(result).toEqual({ ok: true });
  });

  it('returns { warning: "..." } when LLM says WARNING', async () => {
    writeFile('app.ts', 'function authCheck() { return token != null; }');
    mockCallChat.mockResolvedValueOnce({
      choices: [{
        message    : { role: 'assistant', content: 'WARNING: removes authentication check' },
        finish_reason: 'stop',
      }],
    });
    const result = await reviewDiff('app.ts', 'return token != null', 'return true', tmpDir);
    expect('warning' in result).toBe(true);
    if ('warning' in result) {
      expect(result.warning).toContain('removes authentication check');
    }
  });

  it('strips <think>...</think> blocks from LLM verdict', async () => {
    writeFile('app.ts', 'const x = 1;');
    mockCallChat.mockResolvedValueOnce({
      choices: [{
        message    : { role: 'assistant', content: '<think>Some reasoning</think>\nAPPROVED' },
        finish_reason: 'stop',
      }],
    });
    const result = await reviewDiff('app.ts', 'const x = 1', 'const x = 2', tmpDir);
    expect(result).toEqual({ ok: true });
  });

  it('fails open (returns { ok: true }) when callChatWithRetry throws', async () => {
    writeFile('app.ts', 'const x = 1;');
    mockCallChat.mockRejectedValueOnce(new Error('Nova server down'));
    const result = await reviewDiff('app.ts', 'const x = 1', 'const x = 2', tmpDir);
    expect(result).toEqual({ ok: true });
  });

  it('uses absolute path when provided', async () => {
    const absPath = writeFile('abs.ts', 'const y = 42;');
    mockCallChat.mockResolvedValueOnce({
      choices: [{ message: { role: 'assistant', content: 'APPROVED' }, finish_reason: 'stop' }],
    });
    const result = await reviewDiff(absPath, 'const y = 42', 'const y = 99', tmpDir);
    expect(result).toEqual({ ok: true });
    expect(mockCallChat).toHaveBeenCalled();
  });
});
