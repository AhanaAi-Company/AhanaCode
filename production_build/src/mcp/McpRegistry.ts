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

import * as cp  from 'child_process';
import * as fs  from 'fs';
import * as os  from 'os';
import * as path from 'path';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface McpTool {
  type       : 'function';
  function   : {
    name       : string;
    description: string;
    parameters : Record<string, unknown>;
  };
}

export interface McpCallResult {
  result?: string;
  error? : string;
}

export interface AgentDef {
  name   : string;
  content: string;
}

interface McpServerConfig {
  type?   : string;
  command : string;
  args?   : string[];
  env?    : Record<string, string>;
}

interface McpSettingsFile {
  mcpServers?: Record<string, McpServerConfig>;
  [key: string]: unknown;
}

// ── McpClient ─────────────────────────────────────────────────────────────────

export class McpClient {
  readonly name: string;
  readonly config: McpServerConfig;

  private proc   : cp.ChildProcess | null = null;
  private pending: Map<number, (msg: unknown) => void> = new Map();
  private seq     = 1;
  public  tools  : McpTool[] = [];
  private _buf    = '';
  private _ready  = false;

  constructor(name: string, config: McpServerConfig) {
    this.name   = name;
    this.config = config;
  }

  start(): Promise<void> {
    if (this.proc) { return Promise.resolve(); }

    return new Promise<void>((resolve, reject) => {
      const env: NodeJS.ProcessEnv = { ...process.env, ...(this.config.env ?? {}) };
      this.proc = cp.spawn(this.config.command, this.config.args ?? [], {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      this.proc.stdout!.on('data', (chunk: Buffer) => {
        this._buf += chunk.toString();
        let nl: number;
        while ((nl = this._buf.indexOf('\n')) !== -1) {
          const line = this._buf.slice(0, nl);
          this._buf  = this._buf.slice(nl + 1);
          try { this._onMsg(JSON.parse(line) as Record<string, unknown>); } catch (_) { /* ignore */ }
        }
      });

      this.proc.on('error', (e) => { if (!this._ready) { reject(e); } });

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
          const resp = r as { result?: { tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }> } };
          this.tools = (resp.result?.tools ?? []).map((t) => ({
            type: 'function' as const,
            function: {
              name       : `mcp__${this.name}__${t.name}`,
              description: `[MCP:${this.name}] ${t.description ?? t.name}`,
              parameters : t.inputSchema ?? { type: 'object', properties: {} },
            },
          }));
          this._ready = true;
          resolve();
        });
      }, 600);
    });
  }

  private _send(msg: unknown): void {
    if (this.proc) {
      this.proc.stdin!.write(JSON.stringify(msg) + '\n');
    }
  }

  private _onMsg(msg: Record<string, unknown>): void {
    if (msg['id'] !== undefined && this.pending.has(msg['id'] as number)) {
      const cb = this.pending.get(msg['id'] as number)!;
      this.pending.delete(msg['id'] as number);
      cb(msg);
    }
  }

  call(toolName: string, args: Record<string, unknown>): Promise<McpCallResult> {
    return new Promise<McpCallResult>((resolve) => {
      const id = this.seq++;
      this._send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: toolName, arguments: args } });

      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ error: 'MCP timeout' });
      }, 15_000);

      this.pending.set(id, (r) => {
        clearTimeout(timer);
        const resp = r as { error?: unknown; result?: { content?: Array<{ text?: string }> } };
        if (resp.error) {
          resolve({ error: JSON.stringify(resp.error) });
        } else {
          const content = resp.result?.content ?? [];
          resolve({ result: content.map((c) => c.text ?? JSON.stringify(c)).join('\n') });
        }
      });
    });
  }

  stop(): void {
    if (this.proc) {
      try { this.proc.kill(); } catch (_) { /* ignore */ }
      this.proc = null;
    }
  }
}

// ── McpRegistry ───────────────────────────────────────────────────────────────

/** Config file paths scanned for MCP server definitions. */
const CONFIG_PATHS: string[] = [
  path.join(os.homedir(), '.config/Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json'),
  path.join(os.homedir(), '.config/Code/User/globalStorage/blackboxapp.blackboxagent/settings/blackbox_mcp_settings.json'),
  path.join(os.homedir(), '.config/Code/User/globalStorage/ultrasafe.ultra-coder/settings/mcp_settings.json'),
];

export class McpRegistry {
  readonly clients: Map<string, McpClient> = new Map();

  /** Reads all known config files and merges mcpServers entries. */
  loadConfig(): Record<string, McpServerConfig> {
    let servers: Record<string, McpServerConfig> = {};
    for (const p of CONFIG_PATHS) {
      try {
        const data = JSON.parse(fs.readFileSync(p, 'utf8')) as McpSettingsFile;
        Object.assign(servers, data['mcpServers'] ?? data);
      } catch (_) { /* file absent or invalid JSON — skip */ }
    }
    return servers;
  }

  /** Starts all stdio-type MCP servers found in config. */
  async startAll(): Promise<void> {
    const servers = this.loadConfig();
    const promises: Promise<void>[] = [];

    for (const [name, conf] of Object.entries(servers)) {
      if (conf.type === 'stdio' && conf.command) {
        const client = new McpClient(name, conf);
        this.clients.set(name, client);
        promises.push(
          client.start().catch((e: Error) => {
            console.error(`MCP ${name}:`, e.message);
          }),
        );
      }
    }

    await Promise.all(promises);
  }

  /** Flattens all registered tool definitions from all active clients. */
  getAllTools(): McpTool[] {
    const out: McpTool[] = [];
    for (const c of this.clients.values()) { out.push(...c.tools); }
    return out;
  }

  /**
   * Calls an MCP tool by its fully-qualified name (`mcp__<server>__<tool>`).
   * Returns `{ error }` rather than throwing on failures.
   */
  async callTool(fullName: string, args: Record<string, unknown>): Promise<McpCallResult> {
    const parts = fullName.split('__');
    if (parts.length < 3 || parts[0] !== 'mcp') {
      return { error: 'Invalid MCP tool name' };
    }
    const client = this.clients.get(parts[1]!);
    if (!client) { return { error: `MCP server '${parts[1]}' not running` }; }
    return client.call(parts.slice(2).join('__'), args);
  }

  /** Terminates all running MCP server processes. */
  stopAll(): void {
    for (const c of this.clients.values()) { c.stop(); }
  }
}

// ── loadAgents ────────────────────────────────────────────────────────────────

const AGENTS_EXTRA_DIRS: string[] = [
  path.join(os.homedir(), '.copilot', 'agents'),
];

/**
 * Scans `dir` (and one level of subdirectories) for `.md` / `.agent.md` files.
 * Also scans `~/.copilot/agents/` (non-recursive).
 * Returns at most 4 000 chars of each file's content.
 */
export function loadAgents(dir: string): AgentDef[] {
  try {
    // Expand leading ~
    if (dir && dir.startsWith('~')) {
      dir = path.join(os.homedir(), dir.slice(1));
    }
    // Fall back to VS Code prompts folder
    if (!dir || !dir.trim()) {
      dir = path.join(os.homedir(), '.config', 'Code', 'User', 'prompts');
    }

    const agents: AgentDef[] = [];
    const seen   = new Set<string>();

    const scanDir = (d: string, recurse: boolean): void => {
      if (!fs.existsSync(d)) { return; }
      fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
        if (e.isDirectory() && recurse) {
          scanDir(path.join(d, e.name), false);
        } else if (e.isFile() && e.name.endsWith('.md')) {
          const fp = path.join(d, e.name);
          if (seen.has(fp)) { return; }
          seen.add(fp);
          const name = e.name.replace(/\.agent\.md$|\.md$/, '');
          try {
            agents.push({ name, content: fs.readFileSync(fp, 'utf8').slice(0, 4_000) });
          } catch (_) { /* skip unreadable files */ }
        }
      });
    };

    scanDir(dir, true);
    AGENTS_EXTRA_DIRS.forEach((d) => scanDir(d, false));
    return agents;
  } catch (_) {
    return [];
  }
}
