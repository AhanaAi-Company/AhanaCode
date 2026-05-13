import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { exec, execSync, spawnSync } from 'child_process';
import { Logger, LogLevel } from '../utils/Logger';

const log = new Logger('ToolExecutor', LogLevel.INFO);

const MAX_READ_BYTES = 512 * 1024; // 512 KB — prevents OOM on huge files
const CMD_TIMEOUT_MS = 30_000;

// Corruption guard: detect embedded tool-call syntax that the model
// accidentally included in file content instead of a separate turn.
const CORRUPTION_PATTERN = /^call:[a-z_:-]+[\s{]/m;

export interface ToolResult {
  success: boolean;
  output: string;
}

function _wsRoot(): string {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
}

/**
 * Resolves filePath to an absolute path and verifies it stays within the
 * workspace root (path-traversal guard, OWASP A01).
 * Returns null if the path escapes the workspace.
 */
function _resolveAndGuard(filePath: string, wsRoot: string): string | null {
  let abs: string;
  if (path.isAbsolute(filePath)) {
    abs = filePath;
  } else if (wsRoot) {
    abs = path.join(wsRoot, filePath);
  } else {
    return null; // relative path with no workspace — refuse
  }
  const resolved = path.resolve(abs);
  if (wsRoot) {
    const root = path.resolve(wsRoot);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
      return null; // path escapes workspace
    }
  }
  return resolved;
}

export async function executeWriteFile(filePath: string, content: string): Promise<ToolResult> {
  if (!filePath) return { success: false, output: 'Error: filePath is required' };

  // Corruption guard: reject content that contains embedded tool-call syntax
  if (CORRUPTION_PATTERN.test(content)) {
    return {
      success: false,
      output: `write_file REJECTED: content contains embedded tool-call syntax — ` +
              `file content must not contain "call:" lines. Rewrite with clean content only.`,
    };
  }

  const abs = _resolveAndGuard(filePath, _wsRoot());
  if (!abs) {
    return { success: false, output: `Error: path traversal attempt rejected for: ${filePath}` };
  }

  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    log.info(`Wrote ${abs} (${content.length} bytes)`);
    return { success: true, output: `File written: ${filePath} (${content.length} bytes)` };
  } catch (err) {
    log.error(`Write failed: ${err}`);
    return { success: false, output: `Error writing ${filePath}: ${err}` };
  }
}

export async function executeReadFile(filePath: string): Promise<ToolResult> {
  if (!filePath) return { success: false, output: 'Error: filePath is required' };

  const abs = _resolveAndGuard(filePath, _wsRoot());
  if (!abs) {
    return { success: false, output: `Error: path traversal attempt rejected for: ${filePath}` };
  }

  try {
    const stat = fs.statSync(abs);
    const content = fs.readFileSync(abs, 'utf8');
    if (stat.size > MAX_READ_BYTES) {
      return {
        success: true,
        output: content.slice(0, MAX_READ_BYTES) +
                `\n\n[TRUNCATED: file is ${stat.size} bytes, showing first ${MAX_READ_BYTES}]`,
      };
    }
    return { success: true, output: content };
  } catch (err) {
    return { success: false, output: `Error reading ${filePath}: ${err}` };
  }
}

export function executeCommand(cmd: string, cwd?: string): Promise<ToolResult> {
  if (!cmd?.trim()) return Promise.resolve({ success: false, output: 'Error: command is required' });
  return new Promise((resolve) => {
    exec(cmd, { cwd, timeout: CMD_TIMEOUT_MS, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) {
        resolve({ success: false, output: (stdout ?? '') + (stderr ?? '') + '\n' + (err.message ?? '') });
      } else {
        resolve({ success: true, output: stdout ?? '' });
      }
    });
  });
}

// ─── Backup ──────────────────────────────────────────────────────────────────

const BACKUP_DIR = path.join(os.tmpdir(), 'cs_backups');

/** Saves a copy of filePath to /tmp/cs_backups/ before it is mutated.
 *  Returns the backup path, or '' if the file doesn't exist yet. */
function _backupFile(filePath: string): string {
  if (!fs.existsSync(filePath)) return '';
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const safe = filePath.replace(/[/\\:*?"<>|]/g, '_').slice(-80);
    const bakPath = path.join(BACKUP_DIR, `${Date.now()}_${safe}`);
    fs.copyFileSync(filePath, bakPath);
    return bakPath;
  } catch { return ''; }
}

// ─── list_directory ─────────────────────────────────────────────────────────

export function executeListDirectory(dirPath: string): ToolResult {
  const ldPath = dirPath && dirPath !== '{}' ? dirPath : '.';
  const abs = _resolveAndGuard(ldPath, _wsRoot());
  if (!abs) return { success: false, output: `Error: path traversal rejected for: ${dirPath}` };
  try {
    const entries = fs.readdirSync(abs, { withFileTypes: true });
    const result = entries.map(e => e.isDirectory() ? e.name + '/' : e.name).join('\n');
    return { success: true, output: result || '(empty directory)' };
  } catch (err) { return { success: false, output: `Error listing ${dirPath}: ${err}` }; }
}

// ─── apply_diff ─────────────────────────────────────────────────────────────

export interface Hunk { old_str: string; new_str: string; }

export interface ApplyDiffArgs {
  path: string;
  old_str?: string;
  new_str?: string;
  /** Pre-parsed multi-hunk array (internal) */
  _hunks?: Hunk[];
}

export function executeApplyDiff(args: ApplyDiffArgs): ToolResult {
  if (!args.path) return { success: false, output: 'apply_diff requires a <path> parameter' };

  const abs = _resolveAndGuard(args.path, _wsRoot());
  if (!abs) return { success: false, output: `Error: path traversal rejected for: ${args.path}` };

  try {
    // Multi-hunk path
    if (args._hunks && args._hunks.length > 0) {
      let src = fs.readFileSync(abs, 'utf8');
      const bakPath = _backupFile(abs);
      let applied = 0;
      for (const h of args._hunks) {
        if (!src.includes(h.old_str)) {
          return { success: false, output: `Hunk ${applied + 1}: old_str not found in ${args.path}. Check exact whitespace.` };
        }
        const cnt = src.split(h.old_str).length - 1;
        if (cnt > 1) return { success: false, output: `Hunk ${applied + 1}: old_str appears ${cnt} times. Make it more specific.` };
        src = src.replace(h.old_str, h.new_str);
        applied++;
      }
      fs.writeFileSync(abs, src, 'utf8');
      return { success: true, output: `Applied ${applied} hunks to ${args.path}` + (bakPath ? ` (backup: ${bakPath})` : '') };
    }

    // Single-hunk path
    if (!args.old_str && args.old_str !== ' ') return { success: false, output: 'apply_diff requires an <old_str> parameter' };
    if (args.new_str === undefined) return { success: false, output: 'apply_diff requires a <new_str> parameter' };

    const src = fs.readFileSync(abs, 'utf8');
    if (!src.includes(args.old_str!)) {
      return { success: false, output: `old_str not found in ${args.path}. Check exact whitespace and content.` };
    }
    const count = src.split(args.old_str!).length - 1;
    if (count > 1) {
      return { success: false, output: `old_str appears ${count} times in ${args.path}. Make old_str more specific.` };
    }
    const bakPath = _backupFile(abs);
    const updated = src.replace(args.old_str!, args.new_str!);
    fs.writeFileSync(abs, updated, 'utf8');
    return {
      success: true,
      output: `Applied diff to ${args.path} (replaced ${args.old_str!.length} chars with ${args.new_str!.length} chars)` +
              (bakPath ? ` (backup: ${bakPath})` : ''),
    };
  } catch (err) { return { success: false, output: `Error applying diff: ${err}` }; }
}

// ─── grep_files ──────────────────────────────────────────────────────────────

const GREP_CHAR_BUDGET = 8_000;

export function executeGrepFiles(
  pattern: string,
  searchPath: string,
  glob?: string,
  caseInsensitive?: boolean,
): ToolResult {
  if (!pattern) return { success: false, output: 'pattern/query required' };

  const abs = path.isAbsolute(searchPath) ? searchPath : path.join(_wsRoot() || process.cwd(), searchPath);

  let rawGrep: string;
  try {
    const flags = caseInsensitive ? '-ri' : '-r';
    const include = glob ? `--include="${glob}"` : '';
    const cmd = `grep ${flags} ${include} -n --max-count=5 -E "${pattern.replace(/"/g, '\\"')}" "${abs}" 2>/dev/null | head -200`;
    rawGrep = execSync(cmd, { timeout: 10_000, maxBuffer: 1024 * 1024 }).toString();
    if (!rawGrep.trim()) return { success: true, output: 'No matches found' };
  } catch (err: unknown) {
    if (typeof err === 'object' && err !== null && 'status' in err && (err as NodeJS.ErrnoException & { status?: number }).status === 1) {
      return { success: true, output: 'No matches found' };
    }
    return { success: false, output: `grep error: ${err}` };
  }

  if (rawGrep.length > GREP_CHAR_BUDGET) {
    const lines = rawGrep.split('\n');
    const kept: string[] = [];
    let used = 0;
    for (const ln of lines) {
      if (used + ln.length + 1 > GREP_CHAR_BUDGET) break;
      kept.push(ln);
      used += ln.length + 1;
    }
    const omitted = lines.length - kept.length;
    return {
      success: true,
      output: kept.join('\n') +
        `\n\n[DISCOVERY BUDGET: output truncated — showing ${kept.length} of ${lines.length} lines ` +
        `(${omitted} omitted, ${rawGrep.length} chars total). Refine your pattern or add a <path> or <glob> filter.]`,
    };
  }

  return { success: true, output: rawGrep.trim() };
}

// ─── get_symbol_map ──────────────────────────────────────────────────────────

function _extractSymbols(filePath: string, lang: string): string[] {
  try {
    const src = fs.readFileSync(filePath, 'utf8');
    const lines = src.split('\n');
    const symbols: string[] = [];
    const ext = path.extname(filePath).toLowerCase();
    const isPy = lang === 'python' || ext === '.py';
    const isJS = lang === 'javascript' || lang === 'typescript' || ['.js', '.ts', '.jsx', '.tsx'].includes(ext);

    lines.forEach((line, i) => {
      const ln = i + 1;
      if (isPy) {
        const cls = line.match(/^(\s*)class\s+(\w+)/);
        if (cls) symbols.push(`L${ln}: class ${cls[2]}`);
        const fn = line.match(/^(\s*)(?:async\s+)?def\s+(\w+)\s*\(/);
        if (fn) symbols.push(`L${ln}: def ${fn[2]}`);
      } else if (isJS) {
        const cls = line.match(/(?:^|\s)class\s+(\w+)/);
        if (cls) symbols.push(`L${ln}: class ${cls[1]}`);
        const fn = line.match(/(?:function\s+(\w+)|(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?(?:function|\())/);
        if (fn) symbols.push(`L${ln}: fn ${fn[1] ?? fn[2]}`);
        const method = line.match(/^\s+(?:async\s+)?(\w+)\s*\([^)]*\)\s*\{/);
        if (method && !['if', 'for', 'while', 'switch'].includes(method[1])) {
          symbols.push(`L${ln}: method ${method[1]}`);
        }
      } else {
        const m = line.match(/^\s*(?:func|fn|sub|proc|def|void|int|string|public|private|protected|static)\s+(\w+)/);
        if (m) symbols.push(`L${ln}: ${m[1]}`);
      }
    });
    return symbols;
  } catch (err) { return [`Error: ${err}`]; }
}

const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', 'dist', 'build', '.mypy_cache']);

export function executeGetSymbolMap(targetPath: string, lang = 'auto'): ToolResult {
  const abs = _resolveAndGuard(targetPath || '.', _wsRoot());
  if (!abs) return { success: false, output: `Error: path traversal rejected for: ${targetPath}` };

  try {
    const stat = fs.statSync(abs);
    if (stat.isFile()) {
      const syms = _extractSymbols(abs, lang);
      return { success: true, output: path.basename(abs) + ':\n' + (syms.join('\n') || 'No symbols found') };
    }

    const exts = lang === 'python' ? ['.py']
      : lang === 'javascript' ? ['.js', '.jsx']
      : lang === 'typescript' ? ['.ts', '.tsx']
      : ['.py', '.js', '.ts', '.jsx', '.tsx', '.go', '.rs', '.java', '.c', '.cpp', '.cs'];

    const lines: string[] = [];
    const walk = (dir: string, depth: number) => {
      if (depth > 4) return;
      fs.readdirSync(dir, { withFileTypes: true }).forEach(e => {
        if (SKIP_DIRS.has(e.name)) return;
        if (e.isDirectory()) walk(path.join(dir, e.name), depth + 1);
        else if (exts.includes(path.extname(e.name).toLowerCase())) {
          const fp = path.join(dir, e.name);
          const syms = _extractSymbols(fp, lang);
          if (syms.length) lines.push(path.relative(abs, fp) + ':\n  ' + syms.join('\n  '));
        }
      });
    };
    walk(abs, 0);
    const output = lines.join('\n\n').slice(0, 20_000) || 'No symbols found';
    return { success: true, output };
  } catch (err) { return { success: false, output: `Error: ${err}` }; }
}

// ─── undo_last_write ─────────────────────────────────────────────────────────

export function executeUndoLastWrite(filePath?: string): ToolResult {
  try {
    if (!fs.existsSync(BACKUP_DIR)) return { success: false, output: 'No backups found (cs_backups dir missing)' };

    const wsRoot = _wsRoot();
    const target = filePath ? _resolveAndGuard(filePath, wsRoot) : null;
    const files = fs.readdirSync(BACKUP_DIR).sort().reverse();

    let match: string | undefined;
    if (target) {
      const safe = target.replace(/[/\\:*?"<>|]/g, '_').slice(-80);
      match = files.find(f => f.endsWith('_' + safe));
    } else {
      match = files[0];
    }

    if (!match) return { success: false, output: `No backup found${filePath ? ' for ' + filePath : ''}` };

    const bakPath = path.join(BACKUP_DIR, match);
    let restoreTo = target;
    if (!restoreTo) {
      const safePart = match.replace(/^\d+_/, '');
      restoreTo = path.join(wsRoot || process.cwd(), safePart.split('_').pop() ?? safePart);
    }
    fs.copyFileSync(bakPath, restoreTo);
    fs.unlinkSync(bakPath);
    return { success: true, output: `Restored ${path.basename(restoreTo)} from backup (${match})` };
  } catch (err) { return { success: false, output: `undo failed: ${err}` }; }
}

// ─── run_command_capture ─────────────────────────────────────────────────────
// Variant that returns structured exit_code/stdout/stderr output.

const BASH_NOISE_RE = /\.bashrc.*No such file or directory|snap\/code\/\d+\/.+\/env.*No such file/;

export function executeCommandCapture(cmd: string, cwd?: string, timeout = 30_000): ToolResult {
  if (!cmd?.trim()) return { success: false, output: 'Error: command is required' };
  const cwdAbs = cwd ? (path.isAbsolute(cwd) ? cwd : path.join(_wsRoot() || process.cwd(), cwd)) : (_wsRoot() || process.cwd());
  try {
    const r = spawnSync('/bin/bash', ['-c', cmd], { cwd: cwdAbs, timeout, maxBuffer: 2 * 1024 * 1024, env: process.env });
    const stdout = (r.stdout ?? Buffer.alloc(0)).toString().slice(0, 15_000);
    const stderr = (r.stderr ?? Buffer.alloc(0)).toString()
      .split('\n').filter(l => !BASH_NOISE_RE.test(l)).join('\n').trim().slice(0, 5_000);
    const exitCode = r.status !== null ? r.status : 1;
    const output = `exit_code: ${exitCode}\nstdout:\n${stdout}${stderr ? '\nstderr:\n' + stderr : ''}`.trim();
    return { success: exitCode === 0, output };
  } catch (err) { return { success: false, output: `Error: ${err}` }; }
}
