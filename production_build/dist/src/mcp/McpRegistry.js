"use strict";
/**
 * McpRegistry.ts
 *
 * MCP (Model Context Protocol) client and registry.
 * Mirrors McpClient + McpRegistry + loadAgents from extension.js lines 1336-1494.
 *
 * McpClient — stdio JSON-RPC 2.0 client for a single MCP server process.
 * McpRegistry — manages a collection of McpClient instances; discovers
 *               configuration from well-known VS Code extension config paths.
 * loadAgents — scans a directory tree for .md / .agent.md persona files.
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
exports.McpRegistry = exports.McpClient = void 0;
exports.loadAgents = loadAgents;
const cp = __importStar(require("child_process"));
const fs = __importStar(require("fs"));
const os = __importStar(require("os"));
const path = __importStar(require("path"));
// ── McpClient ─────────────────────────────────────────────────────────────────
class McpClient {
    constructor(name, config) {
        this.proc = null;
        this.pending = new Map();
        this.seq = 1;
        this.tools = [];
        this._buf = '';
        this._ready = false;
        this.name = name;
        this.config = config;
    }
    start() {
        if (this.proc) {
            return Promise.resolve();
        }
        return new Promise((resolve, reject) => {
            const env = { ...process.env, ...(this.config.env ?? {}) };
            this.proc = cp.spawn(this.config.command, this.config.args ?? [], {
                env,
                stdio: ['pipe', 'pipe', 'pipe'],
            });
            this.proc.stdout.on('data', (chunk) => {
                this._buf += chunk.toString();
                let nl;
                while ((nl = this._buf.indexOf('\n')) !== -1) {
                    const line = this._buf.slice(0, nl);
                    this._buf = this._buf.slice(nl + 1);
                    try {
                        this._onMsg(JSON.parse(line));
                    }
                    catch (_) { /* ignore */ }
                }
            });
            this.proc.on('error', (e) => { if (!this._ready) {
                reject(e);
            } });
            this._send({
                jsonrpc: '2.0', id: 0, method: 'initialize',
                params: {
                    protocolVersion: '2024-11-05', capabilities: {},
                    clientInfo: { name: 'code-studio', version: '1.1.0' },
                },
            });
            setTimeout(() => {
                const id = this.seq++;
                this._send({ jsonrpc: '2.0', id, method: 'tools/list', params: {} });
                this.pending.set(id, (r) => {
                    const resp = r;
                    this.tools = (resp.result?.tools ?? []).map((t) => ({
                        type: 'function',
                        function: {
                            name: `mcp__${this.name}__${t.name}`,
                            description: `[MCP:${this.name}] ${t.description ?? t.name}`,
                            parameters: t.inputSchema ?? { type: 'object', properties: {} },
                        },
                    }));
                    this._ready = true;
                    resolve();
                });
            }, 600);
        });
    }
    _send(msg) {
        if (this.proc) {
            this.proc.stdin.write(JSON.stringify(msg) + '\n');
        }
    }
    _onMsg(msg) {
        if (msg['id'] !== undefined && this.pending.has(msg['id'])) {
            const cb = this.pending.get(msg['id']);
            this.pending.delete(msg['id']);
            cb(msg);
        }
    }
    call(toolName, args) {
        return new Promise((resolve) => {
            const id = this.seq++;
            this._send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: toolName, arguments: args } });
            const timer = setTimeout(() => {
                this.pending.delete(id);
                resolve({ error: 'MCP timeout' });
            }, 15000);
            this.pending.set(id, (r) => {
                clearTimeout(timer);
                const resp = r;
                if (resp.error) {
                    resolve({ error: JSON.stringify(resp.error) });
                }
                else {
                    const content = resp.result?.content ?? [];
                    resolve({ result: content.map((c) => c.text ?? JSON.stringify(c)).join('\n') });
                }
            });
        });
    }
    stop() {
        if (this.proc) {
            try {
                this.proc.kill();
            }
            catch (_) { /* ignore */ }
            this.proc = null;
        }
    }
}
exports.McpClient = McpClient;
// ── McpRegistry ───────────────────────────────────────────────────────────────
/** Config file paths scanned for MCP server definitions. */
const CONFIG_PATHS = [
    path.join(os.homedir(), '.config/Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json'),
    path.join(os.homedir(), '.config/Code/User/globalStorage/blackboxapp.blackboxagent/settings/blackbox_mcp_settings.json'),
    path.join(os.homedir(), '.config/Code/User/globalStorage/ultrasafe.ultra-coder/settings/mcp_settings.json'),
];
class McpRegistry {
    constructor() {
        this.clients = new Map();
    }
    /** Reads all known config files and merges mcpServers entries. */
    loadConfig() {
        let servers = {};
        for (const p of CONFIG_PATHS) {
            try {
                const data = JSON.parse(fs.readFileSync(p, 'utf8'));
                Object.assign(servers, data['mcpServers'] ?? data);
            }
            catch (_) { /* file absent or invalid JSON — skip */ }
        }
        return servers;
    }
    /** Starts all stdio-type MCP servers found in config. */
    async startAll() {
        const servers = this.loadConfig();
        const promises = [];
        for (const [name, conf] of Object.entries(servers)) {
            if (conf.type === 'stdio' && conf.command) {
                const client = new McpClient(name, conf);
                this.clients.set(name, client);
                promises.push(client.start().catch((e) => {
                    console.error(`MCP ${name}:`, e.message);
                }));
            }
        }
        await Promise.all(promises);
    }
    /** Flattens all registered tool definitions from all active clients. */
    getAllTools() {
        const out = [];
        for (const c of this.clients.values()) {
            out.push(...c.tools);
        }
        return out;
    }
    /**
     * Calls an MCP tool by its fully-qualified name (`mcp__<server>__<tool>`).
     * Returns `{ error }` rather than throwing on failures.
     */
    async callTool(fullName, args) {
        const parts = fullName.split('__');
        if (parts.length < 3 || parts[0] !== 'mcp') {
            return { error: 'Invalid MCP tool name' };
        }
        const client = this.clients.get(parts[1]);
        if (!client) {
            return { error: `MCP server '${parts[1]}' not running` };
        }
        return client.call(parts.slice(2).join('__'), args);
    }
    /** Terminates all running MCP server processes. */
    stopAll() {
        for (const c of this.clients.values()) {
            c.stop();
        }
    }
}
exports.McpRegistry = McpRegistry;
// ── loadAgents ────────────────────────────────────────────────────────────────
const AGENTS_EXTRA_DIRS = [
    path.join(os.homedir(), '.copilot', 'agents'),
];
/**
 * Scans `dir` (and one level of subdirectories) for `.md` / `.agent.md` files.
 * Also scans `~/.copilot/agents/` (non-recursive).
 * Returns at most 4 000 chars of each file's content.
 */
function loadAgents(dir) {
    try {
        // Expand leading ~
        if (dir && dir.startsWith('~')) {
            dir = path.join(os.homedir(), dir.slice(1));
        }
        // Fall back to VS Code prompts folder
        if (!dir || !dir.trim()) {
            dir = path.join(os.homedir(), '.config', 'Code', 'User', 'prompts');
        }
        const agents = [];
        const seen = new Set();
        const scanDir = (d, recurse) => {
            if (!fs.existsSync(d)) {
                return;
            }
            fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
                if (e.isDirectory() && recurse) {
                    scanDir(path.join(d, e.name), false);
                }
                else if (e.isFile() && e.name.endsWith('.md')) {
                    const fp = path.join(d, e.name);
                    if (seen.has(fp)) {
                        return;
                    }
                    seen.add(fp);
                    const name = e.name.replace(/\.agent\.md$|\.md$/, '');
                    try {
                        agents.push({ name, content: fs.readFileSync(fp, 'utf8').slice(0, 4000) });
                    }
                    catch (_) { /* skip unreadable files */ }
                }
            });
        };
        scanDir(dir, true);
        AGENTS_EXTRA_DIRS.forEach((d) => scanDir(d, false));
        return agents;
    }
    catch (_) {
        return [];
    }
}
