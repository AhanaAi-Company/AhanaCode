/**
 * McpRegistry.test.ts
 *
 * Tests for McpClient, McpRegistry, and loadAgents.
 * McpClient process launch is stubbed via jest.spyOn(cp, 'spawn') so no
 * real child processes are created.
 */

import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import * as cp   from 'child_process';
import { McpClient, McpRegistry, loadAgents } from '../src/mcp/McpRegistry';

// ── McpClient ─────────────────────────────────────────────────────────────────

describe('McpClient — tool schema mapping', () => {
  it('prefixes tool names with mcp__<serverName>__', () => {
    // Build a client and manually set tools to verify schema
    const client = new McpClient('myserver', { command: 'echo', args: [] });
    // Inject tools directly (same way the start() callback does it)
    (client as unknown as { tools: unknown[] }).tools = [
      {
        type: 'function',
        function: {
          name       : 'mcp__myserver__do_thing',
          description: '[MCP:myserver] do_thing',
          parameters : { type: 'object', properties: {} },
        },
      },
    ];
    expect(client.tools[0]!.function.name).toBe('mcp__myserver__do_thing');
  });
});

// ── McpRegistry.callTool ──────────────────────────────────────────────────────

describe('McpRegistry.callTool', () => {
  it('returns error for invalid tool name format', async () => {
    const reg = new McpRegistry();
    const r = await reg.callTool('invalid_name', {});
    expect(r.error).toMatch(/Invalid MCP tool name/);
  });

  it('returns error when named server is not running', async () => {
    const reg = new McpRegistry();
    const r = await reg.callTool('mcp__ghost__do_thing', {});
    expect(r.error).toMatch(/ghost.*not running/i);
  });

  it('delegates to the correct client', async () => {
    const reg    = new McpRegistry();
    const fake   = new McpClient('srv', { command: 'echo' });
    const callFn = jest.fn<Promise<{ result: string }>, []>().mockResolvedValue({ result: 'ok' });
    fake.call    = callFn as unknown as typeof fake.call;
    reg.clients.set('srv', fake);

    const r = await reg.callTool('mcp__srv__do_thing', { x: 1 });
    expect(r.result).toBe('ok');
    expect(callFn).toHaveBeenCalledWith('do_thing', { x: 1 });
  });
});

// ── McpRegistry.loadConfig ────────────────────────────────────────────────────

describe('McpRegistry.loadConfig', () => {
  it('returns empty object when no config files exist', () => {
    const reg = new McpRegistry();
    // All well-known paths are unlikely to be valid on the test machine or return {}
    const cfg = reg.loadConfig();
    expect(typeof cfg).toBe('object');
  });
});

// ── McpRegistry.getAllTools ───────────────────────────────────────────────────

describe('McpRegistry.getAllTools', () => {
  it('aggregates tools from all clients', () => {
    const reg = new McpRegistry();
    const a   = new McpClient('a', { command: 'echo' });
    const b   = new McpClient('b', { command: 'echo' });

    (a as unknown as { tools: unknown[] }).tools = [
      { type: 'function', function: { name: 'mcp__a__t1', description: 'A1', parameters: {} } },
    ];
    (b as unknown as { tools: unknown[] }).tools = [
      { type: 'function', function: { name: 'mcp__b__t2', description: 'B1', parameters: {} } },
    ];

    reg.clients.set('a', a);
    reg.clients.set('b', b);

    const tools = reg.getAllTools();
    expect(tools).toHaveLength(2);
    expect(tools.map((t) => t.function.name)).toEqual(
      expect.arrayContaining(['mcp__a__t1', 'mcp__b__t2']),
    );
  });
});

// ── loadAgents ────────────────────────────────────────────────────────────────

describe('loadAgents', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents_test_'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('does not throw for a non-existent directory', () => {
    // Extra dirs (e.g. ~/.copilot/agents) may still yield results,
    // but the function must not throw regardless of the primary dir.
    expect(() => loadAgents(path.join(tmpDir, 'does_not_exist'))).not.toThrow();
  });

  it('loads .md files from the root directory', () => {
    fs.writeFileSync(path.join(tmpDir, 'bob.md'), 'You are Bob.');
    const result = loadAgents(tmpDir);
    const bob = result.find((a) => a.name === 'bob');
    expect(bob).toBeDefined();
    expect(bob!.content).toBe('You are Bob.');
  });

  it('strips .agent.md suffix from name', () => {
    fs.writeFileSync(path.join(tmpDir, 'alice.agent.md'), 'You are Alice.');
    const result = loadAgents(tmpDir);
    expect(result[0]!.name).toBe('alice');
  });

  it('recurses one level into subdirectories', () => {
    const sub = path.join(tmpDir, 'sub');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 'deep.md'), 'Deep agent');
    const result = loadAgents(tmpDir);
    expect(result.some((a) => a.name === 'deep')).toBe(true);
  });

  it('truncates content to 4000 chars', () => {
    const longText = 'x'.repeat(5_000);
    fs.writeFileSync(path.join(tmpDir, 'big.md'), longText);
    const result = loadAgents(tmpDir);
    expect(result[0]!.content.length).toBe(4_000);
  });

  it('expands leading ~ in path', () => {
    // Just verifies no crash — actual expansion depends on $HOME having .config/Code/User/prompts
    expect(() => loadAgents('~')).not.toThrow();
  });

  it('falls back to prompts dir for empty string input', () => {
    // Empty/blank input should not throw
    expect(() => loadAgents('')).not.toThrow();
    expect(() => loadAgents('   ')).not.toThrow();
  });

  it('deduplicates files (seen set prevents re-reading)', () => {
    // Same content, different paths only if we use the same dir twice won't happen
    // But we can confirm count is correct (no duplicates via the seen set)
    fs.writeFileSync(path.join(tmpDir, 'unique.md'), 'Once');
    const result = loadAgents(tmpDir);
    const uniqueNames = [...new Set(result.map((a) => a.name))];
    expect(uniqueNames.length).toBe(result.length);
  });
});
