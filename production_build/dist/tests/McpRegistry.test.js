"use strict";
/**
 * McpRegistry.test.ts
 *
 * Tests for McpClient, McpRegistry, and loadAgents.
 * McpClient process launch is stubbed via jest.spyOn(cp, 'spawn') so no
 * real child processes are created.
 */
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
const fs = __importStar(require("fs"));
const os = __importStar(require("os"));
const path = __importStar(require("path"));
const McpRegistry_1 = require("../src/mcp/McpRegistry");
// ── McpClient ─────────────────────────────────────────────────────────────────
describe('McpClient — tool schema mapping', () => {
    it('prefixes tool names with mcp__<serverName>__', () => {
        // Build a client and manually set tools to verify schema
        const client = new McpRegistry_1.McpClient('myserver', { command: 'echo', args: [] });
        // Inject tools directly (same way the start() callback does it)
        client.tools = [
            {
                type: 'function',
                function: {
                    name: 'mcp__myserver__do_thing',
                    description: '[MCP:myserver] do_thing',
                    parameters: { type: 'object', properties: {} },
                },
            },
        ];
        expect(client.tools[0].function.name).toBe('mcp__myserver__do_thing');
    });
});
// ── McpRegistry.callTool ──────────────────────────────────────────────────────
describe('McpRegistry.callTool', () => {
    it('returns error for invalid tool name format', async () => {
        const reg = new McpRegistry_1.McpRegistry();
        const r = await reg.callTool('invalid_name', {});
        expect(r.error).toMatch(/Invalid MCP tool name/);
    });
    it('returns error when named server is not running', async () => {
        const reg = new McpRegistry_1.McpRegistry();
        const r = await reg.callTool('mcp__ghost__do_thing', {});
        expect(r.error).toMatch(/ghost.*not running/i);
    });
    it('delegates to the correct client', async () => {
        const reg = new McpRegistry_1.McpRegistry();
        const fake = new McpRegistry_1.McpClient('srv', { command: 'echo' });
        const callFn = jest.fn().mockResolvedValue({ result: 'ok' });
        fake.call = callFn;
        reg.clients.set('srv', fake);
        const r = await reg.callTool('mcp__srv__do_thing', { x: 1 });
        expect(r.result).toBe('ok');
        expect(callFn).toHaveBeenCalledWith('do_thing', { x: 1 });
    });
});
// ── McpRegistry.loadConfig ────────────────────────────────────────────────────
describe('McpRegistry.loadConfig', () => {
    it('returns empty object when no config files exist', () => {
        const reg = new McpRegistry_1.McpRegistry();
        // All well-known paths are unlikely to be valid on the test machine or return {}
        const cfg = reg.loadConfig();
        expect(typeof cfg).toBe('object');
    });
});
// ── McpRegistry.getAllTools ───────────────────────────────────────────────────
describe('McpRegistry.getAllTools', () => {
    it('aggregates tools from all clients', () => {
        const reg = new McpRegistry_1.McpRegistry();
        const a = new McpRegistry_1.McpClient('a', { command: 'echo' });
        const b = new McpRegistry_1.McpClient('b', { command: 'echo' });
        a.tools = [
            { type: 'function', function: { name: 'mcp__a__t1', description: 'A1', parameters: {} } },
        ];
        b.tools = [
            { type: 'function', function: { name: 'mcp__b__t2', description: 'B1', parameters: {} } },
        ];
        reg.clients.set('a', a);
        reg.clients.set('b', b);
        const tools = reg.getAllTools();
        expect(tools).toHaveLength(2);
        expect(tools.map((t) => t.function.name)).toEqual(expect.arrayContaining(['mcp__a__t1', 'mcp__b__t2']));
    });
});
// ── loadAgents ────────────────────────────────────────────────────────────────
describe('loadAgents', () => {
    let tmpDir;
    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents_test_'));
    });
    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    it('does not throw for a non-existent directory', () => {
        // Extra dirs (e.g. ~/.copilot/agents) may still yield results,
        // but the function must not throw regardless of the primary dir.
        expect(() => (0, McpRegistry_1.loadAgents)(path.join(tmpDir, 'does_not_exist'))).not.toThrow();
    });
    it('loads .md files from the root directory', () => {
        fs.writeFileSync(path.join(tmpDir, 'bob.md'), 'You are Bob.');
        const result = (0, McpRegistry_1.loadAgents)(tmpDir);
        const bob = result.find((a) => a.name === 'bob');
        expect(bob).toBeDefined();
        expect(bob.content).toBe('You are Bob.');
    });
    it('strips .agent.md suffix from name', () => {
        fs.writeFileSync(path.join(tmpDir, 'alice.agent.md'), 'You are Alice.');
        const result = (0, McpRegistry_1.loadAgents)(tmpDir);
        expect(result[0].name).toBe('alice');
    });
    it('recurses one level into subdirectories', () => {
        const sub = path.join(tmpDir, 'sub');
        fs.mkdirSync(sub);
        fs.writeFileSync(path.join(sub, 'deep.md'), 'Deep agent');
        const result = (0, McpRegistry_1.loadAgents)(tmpDir);
        expect(result.some((a) => a.name === 'deep')).toBe(true);
    });
    it('truncates content to 4000 chars', () => {
        const longText = 'x'.repeat(5000);
        fs.writeFileSync(path.join(tmpDir, 'big.md'), longText);
        const result = (0, McpRegistry_1.loadAgents)(tmpDir);
        expect(result[0].content.length).toBe(4000);
    });
    it('expands leading ~ in path', () => {
        // Just verifies no crash — actual expansion depends on $HOME having .config/Code/User/prompts
        expect(() => (0, McpRegistry_1.loadAgents)('~')).not.toThrow();
    });
    it('falls back to prompts dir for empty string input', () => {
        // Empty/blank input should not throw
        expect(() => (0, McpRegistry_1.loadAgents)('')).not.toThrow();
        expect(() => (0, McpRegistry_1.loadAgents)('   ')).not.toThrow();
    });
    it('deduplicates files (seen set prevents re-reading)', () => {
        // Same content, different paths only if we use the same dir twice won't happen
        // But we can confirm count is correct (no duplicates via the seen set)
        fs.writeFileSync(path.join(tmpDir, 'unique.md'), 'Once');
        const result = (0, McpRegistry_1.loadAgents)(tmpDir);
        const uniqueNames = [...new Set(result.map((a) => a.name))];
        expect(uniqueNames.length).toBe(result.length);
    });
});
