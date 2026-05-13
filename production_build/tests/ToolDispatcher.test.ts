/**
 * ToolDispatcher.test.ts
 *
 * Tests for execXmlTool — covers permission middleware, path traversal guard,
 * dangerous command blocklist, binary extension guard, Cline alias resolution,
 * and all completion / memory / vscode dispatch paths.
 *
 * Network-bound tools (web_search, fetch_url) and shell-only tools
 * (run_shell, run_command_capture) are tested via mocked callbacks or
 * permission denial — not by actually spawning processes.
 */

import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { execXmlTool, DEFAULT_PERMS, PermsState, DispatchResult } from '../src/engine/ToolDispatcher';

// ── Minimal VS Code callback stubs ────────────────────────────────────────────

const NULL_VSCODE = async (): Promise<null> => null;    // "not a VS Code tool"
const NULL_MEMORY = async (_n: string, _p: Record<string, unknown>): Promise<DispatchResult> =>
  ({ result: 'memory-ok' });

// ── Helpers ───────────────────────────────────────────────────────────────────

function isError(r: DispatchResult): r is { error: string } {
  return 'error' in r;
}
function isSuccess(r: DispatchResult): r is { result: string } {
  return 'result' in r;
}

const WS = '/tmp/td_test_ws';

// ── Permission middleware ─────────────────────────────────────────────────────

describe('execXmlTool — permission middleware', () => {
  const NO_WRITE: PermsState = { ...DEFAULT_PERMS, allowFileWrite: false };
  const NO_CMD:   PermsState = { ...DEFAULT_PERMS, allowRunCommand: false };
  const NO_WEB:   PermsState = { ...DEFAULT_PERMS, allowWebSearch: false };
  const NO_MEM:   PermsState = { ...DEFAULT_PERMS, allowMemoryWrite: false };

  it('blocks write_file when allowFileWrite=false', async () => {
    const r = await execXmlTool('write_file', { path: 'x.ts', content: 'x' }, WS, NULL_VSCODE, NULL_MEMORY, NO_WRITE);
    expect(isError(r)).toBe(true);
    expect((r as { error: string }).error).toContain('Permission denied');
  });

  it('blocks apply_diff when allowFileWrite=false', async () => {
    const r = await execXmlTool('apply_diff', { path: 'x.ts', old_str: 'a', new_str: 'b' }, WS, NULL_VSCODE, NULL_MEMORY, NO_WRITE);
    expect(isError(r)).toBe(true);
  });

  it('blocks run_shell when allowRunCommand=false', async () => {
    const r = await execXmlTool('run_shell', { command: 'ls' }, WS, NULL_VSCODE, NULL_MEMORY, NO_CMD);
    expect(isError(r)).toBe(true);
  });

  it('blocks run_command_capture when allowRunCommand=false', async () => {
    const r = await execXmlTool('run_command_capture', { command: 'ls' }, WS, NULL_VSCODE, NULL_MEMORY, NO_CMD);
    expect(isError(r)).toBe(true);
  });

  it('blocks web_search when allowWebSearch=false', async () => {
    const r = await execXmlTool('web_search', { query: 'test' }, WS, NULL_VSCODE, NULL_MEMORY, NO_WEB);
    expect(isError(r)).toBe(true);
    expect((r as { error: string }).error).toContain('web access');
  });

  it('blocks memory_store when allowMemoryWrite=false', async () => {
    const r = await execXmlTool('memory_store', { scope: 'bugs', type: 'fix', content: 'x' }, WS, NULL_VSCODE, NULL_MEMORY, NO_MEM);
    expect(isError(r)).toBe(true);
  });

  it('allows read_file when allowFileWrite=false (read is not gated by FILE_WRITE)', async () => {
    // read_file is not in FILE_WRITE_TOOLS — permission check passes through
    // It will fail because /tmp/td_test_ws/nonexistent.ts doesn't exist, but NOT with a "Permission denied" error
    const r = await execXmlTool('read_file', { path: 'nonexistent.ts' }, WS, NULL_VSCODE, NULL_MEMORY, NO_WRITE);
    if (isError(r)) {
      expect((r as { error: string }).error).not.toContain('Permission denied');
    }
  });
});

// ── Path traversal guard ──────────────────────────────────────────────────────

describe('execXmlTool — path traversal guard', () => {
  it('blocks write_file that escapes workspace root', async () => {
    const r = await execXmlTool('write_file', { path: '../../etc/passwd', content: 'x' }, WS, NULL_VSCODE, NULL_MEMORY);
    expect(isError(r)).toBe(true);
    expect((r as { error: string }).error).toContain('escapes workspace root');
  });

  it('blocks apply_diff that escapes workspace root', async () => {
    const r = await execXmlTool('apply_diff', { path: '../../etc/hosts', old_str: 'a', new_str: 'b' }, WS, NULL_VSCODE, NULL_MEMORY);
    expect(isError(r)).toBe(true);
    expect((r as { error: string }).error).toContain('escapes workspace root');
  });

  it('allows /tmp paths (writes to temp dir are permitted)', async () => {
    // /tmp is in the allowed set — permission check should pass
    // The write itself may succeed or fail but should NOT be blocked by the path guard
    const r = await execXmlTool('write_file', { path: '/tmp/td_test_allowed.txt', content: 'ok' }, WS, NULL_VSCODE, NULL_MEMORY);
    if (isError(r)) {
      expect((r as { error: string }).error).not.toContain('escapes workspace root');
    }
    // Clean up
    try { fs.unlinkSync('/tmp/td_test_allowed.txt'); } catch { /* ok */ }
  });
});

// ── Dangerous command blocklist ───────────────────────────────────────────────

describe('execXmlTool — dangerous command blocklist', () => {
  const cmds = [
    'rm -rf /',
    'mkfs.ext4 /dev/sda',
    'dd if=/dev/zero of=/dev/sda',
    'sudo rm -rf /home',
    'echo x > /dev/sda1',
    'shutdown -h now',
    'reboot',
    'crontab -r',
    'chmod 777 /usr',
  ];
  it.each(cmds)('blocks: %s', async (cmd) => {
    const r = await execXmlTool('run_shell', { command: cmd }, WS, NULL_VSCODE, NULL_MEMORY);
    expect(isError(r)).toBe(true);
    expect((r as { error: string }).error).toContain('Permission denied');
  });
});

// ── Binary extension guard ────────────────────────────────────────────────────

describe('execXmlTool — binary extension guard', () => {
  const binaryPaths = ['model.gguf', 'weights.bin', 'data.pkl', 'audio.mp3', 'video.mp4'];
  it.each(binaryPaths)('blocks write to %s', async (p) => {
    const r = await execXmlTool('write_file', { path: p, content: 'x' }, WS, NULL_VSCODE, NULL_MEMORY);
    expect(isError(r)).toBe(true);
    expect((r as { error: string }).error).toContain('Hallucination guard');
  });
});

// ── Cline alias normalization ─────────────────────────────────────────────────

describe('execXmlTool — Cline alias normalization', () => {
  it('execute_command → run_command_capture: blocked when allowRunCommand=false', async () => {
    const r = await execXmlTool('execute_command', { command: 'ls' }, WS, NULL_VSCODE, NULL_MEMORY, { ...DEFAULT_PERMS, allowRunCommand: false });
    expect(isError(r)).toBe(true);
    expect((r as { error: string }).error).toContain('shell execution');
  });

  it('write_to_file → write_file: binary guard still applies after alias', async () => {
    const r = await execXmlTool('write_to_file', { path: 'a.gguf', content: 'x' }, WS, NULL_VSCODE, NULL_MEMORY);
    expect(isError(r)).toBe(true);
    expect((r as { error: string }).error).toContain('Hallucination guard');
  });
});

// ── Completion sentinels ──────────────────────────────────────────────────────

describe('execXmlTool — completion sentinels', () => {
  it('attempt_completion returns _done=true', async () => {
    const r = await execXmlTool('attempt_completion', { result: 'All done.' }, WS, NULL_VSCODE, NULL_MEMORY);
    expect(isSuccess(r)).toBe(true);
    expect((r as { _done?: boolean })['_done']).toBe(true);
    expect((r as { result: string }).result).toBe('All done.');
  });

  it('ask_followup_question returns _autoAnswered=true', async () => {
    const r = await execXmlTool('ask_followup_question', { question: 'Which DB?' }, WS, NULL_VSCODE, NULL_MEMORY);
    expect(isSuccess(r)).toBe(true);
    expect((r as { _autoAnswered?: boolean })._autoAnswered).toBe(true);
  });
});

// ── Memory dispatch ───────────────────────────────────────────────────────────

describe('execXmlTool — memory dispatch', () => {
  it('routes memory_store to memoryTool callback', async () => {
    const memSpy = jest.fn().mockResolvedValue({ result: 'stored' });
    const r = await execXmlTool('memory_store', { scope: 'bugs', type: 'fix', content: 'x' }, WS, NULL_VSCODE, memSpy);
    expect(memSpy).toHaveBeenCalledWith('memory_store', expect.objectContaining({ scope: 'bugs' }));
    expect(isSuccess(r)).toBe(true);
  });

  it('routes memory_recall to memoryTool callback', async () => {
    const memSpy = jest.fn().mockResolvedValue({ result: 'recalled' });
    await execXmlTool('memory_recall', { scope: 'bugs' }, WS, NULL_VSCODE, memSpy);
    expect(memSpy).toHaveBeenCalledWith('memory_recall', expect.objectContaining({ scope: 'bugs' }));
  });

  it('routes memory_search to memoryTool callback', async () => {
    const memSpy = jest.fn().mockResolvedValue({ result: 'found' });
    await execXmlTool('memory_search', { query: 'TypeError' }, WS, NULL_VSCODE, memSpy);
    expect(memSpy).toHaveBeenCalledWith('memory_search', expect.objectContaining({ query: 'TypeError' }));
  });
});

// ── VS Code dispatch ──────────────────────────────────────────────────────────

describe('execXmlTool — VS Code dispatch', () => {
  it('returns vscode result when vscodeTool returns non-null', async () => {
    const vscodeSpy = jest.fn().mockResolvedValue({ result: 'vs-code-output' });
    const r = await execXmlTool('vscode_get_active_editor', {}, WS, vscodeSpy, NULL_MEMORY);
    expect(vscodeSpy).toHaveBeenCalledWith('vscode_get_active_editor', expect.any(Object), WS);
    expect((r as { result: string }).result).toBe('vs-code-output');
  });

  it('falls through to builtin when vscodeTool returns null', async () => {
    const vscodeSpy = jest.fn().mockResolvedValue(null);
    const r = await execXmlTool('get_workspace', {}, WS, vscodeSpy, NULL_MEMORY);
    // Falls through to _execBuiltin('get_workspace')
    expect(isSuccess(r)).toBe(true);
    expect((r as { result: string }).result).toContain(WS);
  });
});

// ── Built-in: read_file ───────────────────────────────────────────────────────

describe('execXmlTool — built-in read_file', () => {
  const tmpDir = path.join(os.tmpdir(), 'td_read_test');
  const tmpFile = path.join(tmpDir, 'hello.txt');

  beforeAll(() => {
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(tmpFile, 'hello world', 'utf8');
  });
  afterAll(() => { try { fs.rmSync(tmpDir, { recursive: true }); } catch { /**/ } });

  it('reads a file within workspace', async () => {
    const r = await execXmlTool('read_file', { path: tmpFile }, tmpDir, NULL_VSCODE, NULL_MEMORY);
    expect(isSuccess(r)).toBe(true);
    expect((r as { result: string }).result).toBe('hello world');
  });

  it('returns error for missing file', async () => {
    const r = await execXmlTool('read_file', { path: '/tmp/td_nonexistent_xyz.txt' }, '/tmp', NULL_VSCODE, NULL_MEMORY);
    expect(isError(r)).toBe(true);
  });

  it('returns error when path param absent', async () => {
    const r = await execXmlTool('read_file', {}, WS, NULL_VSCODE, NULL_MEMORY);
    expect(isError(r)).toBe(true);
  });
});

// ── Built-in: write_file ──────────────────────────────────────────────────────

describe('execXmlTool — built-in write_file', () => {
  const tmpDir  = path.join(os.tmpdir(), 'td_write_test');
  const tmpFile = path.join(tmpDir, 'out.txt');

  afterEach(() => { try { fs.rmSync(tmpDir, { recursive: true }); } catch { /**/ } });

  it('writes a file and returns _writtenPath', async () => {
    fs.mkdirSync(tmpDir, { recursive: true });
    const r = await execXmlTool('write_file', { path: tmpFile, content: 'test content' }, tmpDir, NULL_VSCODE, NULL_MEMORY);
    expect(isSuccess(r)).toBe(true);
    expect((r as { _writtenPath?: string })._writtenPath).toBe(tmpFile);
    expect(fs.readFileSync(tmpFile, 'utf8')).toBe('test content');
  });

  it('rejects content with embedded tool-call syntax', async () => {
    fs.mkdirSync(tmpDir, { recursive: true });
    const r = await execXmlTool('write_file', { path: tmpFile, content: 'line1\ncall:run_shell{ "command":"ls" }\nline3' }, tmpDir, NULL_VSCODE, NULL_MEMORY);
    expect(isError(r)).toBe(true);
    expect((r as { error: string }).error).toContain('REJECTED');
  });
});

// ── Built-in: get_workspace ───────────────────────────────────────────────────

describe('execXmlTool — built-in get_workspace', () => {
  it('returns the workspaceDir', async () => {
    const r = await execXmlTool('get_workspace', {}, '/my/workspace', NULL_VSCODE, NULL_MEMORY);
    expect((r as { result: string }).result).toBe('/my/workspace');
  });
});

// ── Built-in: list_directory ─────────────────────────────────────────────────

describe('execXmlTool — built-in list_directory', () => {
  it('lists /tmp and returns entries', async () => {
    const r = await execXmlTool('list_directory', { path: '/tmp' }, '/tmp', NULL_VSCODE, NULL_MEMORY);
    expect(isSuccess(r)).toBe(true);
    expect(typeof (r as { result: string }).result).toBe('string');
  });

  it('returns error for non-existent directory', async () => {
    const r = await execXmlTool('list_directory', { path: '/tmp/td_does_not_exist_xyz' }, '/tmp', NULL_VSCODE, NULL_MEMORY);
    expect(isError(r)).toBe(true);
  });
});

// ── Cline diff format (SEARCH/REPLACE hunks) ─────────────────────────────────

describe('execXmlTool — Cline SEARCH/REPLACE diff', () => {
  const tmpDir  = path.join(os.tmpdir(), 'td_diff_test');
  const tmpFile = path.join(tmpDir, 'f.ts');

  beforeEach(() => {
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(tmpFile, 'const a = 1;\nconst b = 2;\n', 'utf8');
  });
  afterEach(() => { try { fs.rmSync(tmpDir, { recursive: true }); } catch { /**/ } });

  it('applies a single SEARCH/REPLACE hunk', async () => {
    const diff = `<<<<<<< SEARCH\nconst a = 1;\n=======\nconst a = 10;\n>>>>>>> REPLACE`;
    const r = await execXmlTool('apply_diff', { path: tmpFile, diff }, tmpDir, NULL_VSCODE, NULL_MEMORY);
    expect(isSuccess(r)).toBe(true);
    expect(fs.readFileSync(tmpFile, 'utf8')).toContain('const a = 10;');
  });
});

// ── Unknown tool ──────────────────────────────────────────────────────────────

describe('execXmlTool — unknown tool', () => {
  it('returns error for unknown tool name', async () => {
    const r = await execXmlTool('invented_tool', {}, WS, NULL_VSCODE, NULL_MEMORY);
    expect(isError(r)).toBe(true);
    expect((r as { error: string }).error).toContain('Unknown tool');
  });
});
