"use strict";
/**
 * ToolDispatcher.ts
 *
 * Permission middleware + tool dispatch layer.
 * Mirrors execXmlTool() and execBuiltin() from extension.js lines 1241-1782.
 *
 * Accepts workspaceDir explicitly (never uses VS Code API) so it can be
 * tested without a VS Code environment.
 *
 * Built-in tools are implemented inline — not delegated to ToolExecutor.ts —
 * because ToolExecutor binds to VS Code's workspace root via the vscode API,
 * whereas this dispatcher accepts an explicit workspaceDir parameter.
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
exports.BUILTIN_TOOLS = exports.DEFAULT_PERMS = void 0;
exports.execXmlTool = execXmlTool;
const cp = __importStar(require("child_process"));
const fs = __importStar(require("fs"));
const os = __importStar(require("os"));
const path = __importStar(require("path"));
const ToolParser_1 = require("./ToolParser");
exports.DEFAULT_PERMS = {
    allowFileWrite: true,
    allowRunCommand: true,
    allowWebSearch: true,
    allowMemoryWrite: true,
};
// ── Security: dangerous shell command patterns ────────────────────────────────
const DANGEROUS_CMD_PATTERNS = Object.freeze([
    /\brm\s+(-[rRf]+\s+)?\//, // rm -rf / (root-relative)
    /\bmkfs\b/, // reformat filesystem
    /\bdd\b.*\bof=\/dev\//, // write to block device
    /\bsudo\s+rm\s+-rf\s+[^.]/, // sudo rm -rf <non-relative>
    />\s*\/dev\/sd[a-z]/, // redirect to disk device
    /\bshutdown\b|\breboot\b|\bhalt\b/, // system power commands
    /\bcrontab\s+-r\b/, // delete all cron jobs
    /\bchmod\s+777\s+\//, // chmod 777 on root-level paths
]);
// ── Security: binary/data extension guard ────────────────────────────────────
const BINARY_EXT_RE = /\.(dcm|dicom|stl|obj|fbx|gguf|bin|safetensors|pt|pth|onnx|npy|npz|pkl|h5|hdf5|parquet|arrow|avro|wav|mp3|mp4|avi|mov|iso|dmg|exe|dll|so|dylib)$/;
// ── Permission sets ───────────────────────────────────────────────────────────
const FILE_WRITE_TOOLS = new Set(['write_file', 'apply_diff', 'create_file', 'delete_file', 'rename_file']);
const RUN_CMD_TOOLS = new Set(['run_shell', 'run_command_capture', 'execute_command']);
const WEB_TOOLS = new Set(['web_search', 'fetch_url', 'http_request']);
const MEM_WRITE_TOOLS = new Set(['memory_store']);
const MEMORY_TOOLS = new Set(['memory_store', 'memory_recall', 'memory_search']);
// ── Backup helper ─────────────────────────────────────────────────────────────
function _backup(filePath) {
    const BACKUP_DIR = path.join(os.tmpdir(), 'cs_backups');
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const safe = filePath.replace(/[/\\:*?"<>|]/g, '_').slice(-80);
    const dest = path.join(BACKUP_DIR, `${Date.now()}_${safe}`);
    if (fs.existsSync(filePath))
        fs.copyFileSync(filePath, dest);
    return dest;
}
// ── Inline built-in tool implementations ─────────────────────────────────────
const CORRUPTION_PATTERN = /^call:[a-z_:-]+[\s{]/m;
const GREP_CHAR_BUDGET = 8000;
function _grepFiles(pattern, searchPath, glob, caseInsensitive) {
    const flags = caseInsensitive ? '-rl' : '-rl'; // find matching files
    const grepArgs = [caseInsensitive ? '-ri' : '-r', '--include=' + (glob || '*')];
    // Actually use grep with -n for line numbers
    const args = ['-rn', '--include=' + (glob || '*'), caseInsensitive ? '-i' : '', pattern, searchPath]
        .filter(Boolean);
    const r = cp.spawnSync('grep', args, {
        cwd: searchPath, timeout: 15000, maxBuffer: 4 * 1024 * 1024, env: process.env,
    });
    return (r.stdout?.toString() ?? '').trim();
}
function _execBuiltin(name, params, workspaceDir) {
    const rp = (p) => path.isAbsolute(p) ? p : path.join(workspaceDir || process.cwd(), p);
    if (name === 'get_workspace') {
        return { result: workspaceDir || process.cwd() };
    }
    if (name === 'read_file') {
        const filePath = String(params['path'] ?? '');
        if (!filePath)
            return { error: 'read_file requires a <path> parameter' };
        try {
            const content = fs.readFileSync(rp(filePath), 'utf8');
            return { result: content.slice(0, 50000) + (content.length > 50000 ? '\n[truncated]' : '') };
        }
        catch (e) {
            return { error: e.message };
        }
    }
    if (name === 'write_file') {
        const filePath = String(params['path'] ?? '');
        if (!filePath)
            return { error: 'write_file requires a <path> parameter' };
        const content = params['content'];
        if (content === undefined || content === null)
            return { error: 'write_file requires a <content> parameter' };
        try {
            const f = rp(filePath);
            const bakPath = _backup(f);
            fs.mkdirSync(path.dirname(f), { recursive: true });
            const contentStr = String(content);
            if (CORRUPTION_PATTERN.test(contentStr)) {
                fs.writeFileSync(f, '', 'utf8');
                return { error: `write_file REJECTED: content contains embedded tool-call syntax — write clean file content only.` };
            }
            fs.writeFileSync(f, contentStr, 'utf8');
            return { result: `Written ${contentStr.length} chars to ${f}`, _writtenPath: f, _backupPath: bakPath };
        }
        catch (e) {
            return { error: e.message };
        }
    }
    if (name === 'list_directory') {
        const ldPath = String(params['path'] ?? '.') || '.';
        try {
            const entries = fs.readdirSync(rp(ldPath), { withFileTypes: true });
            return { result: entries.map(e => e.isDirectory() ? e.name + '/' : e.name).join('\n') };
        }
        catch (e) {
            return { error: e.message };
        }
    }
    if (name === 'run_shell') {
        const cmd = String(params['command'] ?? '');
        if (!cmd)
            return { error: 'run_shell requires a <command> parameter' };
        try {
            const cwd = params['cwd'] ? rp(String(params['cwd'])) : (workspaceDir || process.cwd());
            const out = cp.execSync(cmd, { cwd, timeout: 15000, maxBuffer: 1024 * 1024, env: process.env, shell: '/bin/bash' });
            return { result: out.toString().slice(0, 20000) };
        }
        catch (e) {
            const err = e;
            return { error: (err.stdout?.toString() ?? '') + (err.stderr?.toString() ?? '') + err.message };
        }
    }
    if (name === 'run_command_capture') {
        const cmd = String(params['command'] ?? '');
        if (!cmd)
            return { error: 'run_command_capture requires a <command> parameter' };
        try {
            const cwd = params['cwd'] ? rp(String(params['cwd'])) : (workspaceDir || process.cwd());
            const timeout = Number(params['timeout'] ?? 30000);
            const r = cp.spawnSync('/bin/bash', ['-c', cmd], { cwd, timeout, maxBuffer: 2 * 1024 * 1024, env: process.env });
            const stdout = (r.stdout ?? Buffer.alloc(0)).toString().slice(0, 15000);
            const rawErr = (r.stderr ?? Buffer.alloc(0)).toString();
            const stderr = rawErr
                .split('\n')
                .filter(l => !/\.bashrc.*No such file or directory/.test(l) && !/snap\/code\/\d+\/.+\/env.*No such file/.test(l))
                .join('\n').trim().slice(0, 5000);
            const exitCode = r.status ?? 1;
            return { result: `exit_code: ${exitCode}\nstdout:\n${stdout}${stderr ? '\nstderr:\n' + stderr : ''}`.trim() };
        }
        catch (e) {
            return { error: e.message };
        }
    }
    if (name === 'grep_files' || name === 'codebase_search') {
        const searchPath = params['path'] ? rp(String(params['path'])) : (workspaceDir || process.cwd());
        const pat = String(params['query'] ?? params['pattern'] ?? '');
        if (!pat)
            return { error: 'pattern/query required' };
        const raw = _grepFiles(pat, searchPath, params['glob'] ? String(params['glob']) : undefined, Boolean(params['case_insensitive']));
        if (raw.length > GREP_CHAR_BUDGET) {
            const lines = raw.split('\n');
            const kept = [];
            let used = 0;
            for (const ln of lines) {
                if (used + ln.length + 1 > GREP_CHAR_BUDGET)
                    break;
                kept.push(ln);
                used += ln.length + 1;
            }
            const omitted = lines.length - kept.length;
            return { result: kept.join('\n') + `\n\n[DISCOVERY BUDGET: truncated — ${kept.length} of ${lines.length} lines shown (${omitted} omitted). Add a <path> or <glob> filter to narrow results.]` };
        }
        return { result: raw || '(no matches)' };
    }
    if (name === 'apply_diff') {
        const filePath = String(params['path'] ?? '');
        if (!filePath)
            return { error: 'apply_diff requires a <path> parameter' };
        const hunks = params['_hunks'];
        if (hunks) {
            try {
                const f = rp(filePath);
                let src = fs.readFileSync(f, 'utf8');
                const bak = _backup(f);
                let applied = 0;
                for (const h of hunks) {
                    if (!src.includes(h.old_str))
                        return { error: `Hunk ${applied + 1}: old_str not found. Check exact whitespace.` };
                    const cnt = src.split(h.old_str).length - 1;
                    if (cnt > 1)
                        return { error: `Hunk ${applied + 1}: old_str appears ${cnt} times. Make it more specific.` };
                    src = src.replace(h.old_str, h.new_str);
                    applied++;
                }
                fs.writeFileSync(f, src, 'utf8');
                return { result: `Applied ${applied} hunks to ${filePath}`, _backupPath: bak, _writtenPath: f };
            }
            catch (e) {
                return { error: e.message };
            }
        }
        const oldStr = params['old_str'];
        const newStr = params['new_str'];
        if (!oldStr && oldStr !== ' ')
            return { error: 'apply_diff requires an <old_str> parameter' };
        if (newStr === undefined)
            return { error: 'apply_diff requires a <new_str> parameter' };
        try {
            const f = rp(filePath);
            const src = fs.readFileSync(f, 'utf8');
            if (!src.includes(String(oldStr)))
                return { error: `old_str not found in ${filePath}. Check exact whitespace.` };
            const cnt = src.split(String(oldStr)).length - 1;
            if (cnt > 1)
                return { error: `old_str appears ${cnt} times in ${filePath}. Make it more specific.` };
            const bak = _backup(f);
            const updated = src.replace(String(oldStr), String(newStr));
            fs.writeFileSync(f, updated, 'utf8');
            return { result: `Applied diff to ${filePath}`, _backupPath: bak, _writtenPath: f };
        }
        catch (e) {
            return { error: e.message };
        }
    }
    if (name === 'undo_last_write') {
        try {
            const backupDir = path.join(os.tmpdir(), 'cs_backups');
            if (!fs.existsSync(backupDir))
                return { error: 'No backups found (cs_backups dir missing)' };
            const target = params['path'] ? rp(String(params['path'])) : null;
            const files = fs.readdirSync(backupDir).sort().reverse();
            let match = null;
            if (target) {
                const safe = target.replace(/[/\\:*?"<>|]/g, '_').slice(-80);
                match = files.find(f => f.endsWith('_' + safe)) ?? null;
            }
            else {
                match = files[0] ?? null;
            }
            if (!match)
                return { error: `No backup found${target ? ' for ' + String(params['path']) : ''}` };
            const bakPath = path.join(backupDir, match);
            const restoreTo = target ?? path.join(workspaceDir || process.cwd(), match.replace(/^\d+_/, '').split('_').pop());
            fs.copyFileSync(bakPath, restoreTo);
            fs.unlinkSync(bakPath);
            return { result: `Restored ${path.basename(restoreTo)} from backup (${match})` };
        }
        catch (e) {
            return { error: 'undo failed: ' + e.message };
        }
    }
    if (name === 'get_symbol_map') {
        // Delegate to the already-ported executeGetSymbolMap logic via shell (avoids re-implementing extractSymbols)
        const targetPath = rp(String(params['path'] ?? '.'));
        const lang = String(params['language'] ?? 'auto');
        try {
            const exts = {
                python: ['.py'], javascript: ['.js', '.jsx'], typescript: ['.ts', '.tsx'],
                auto: ['.py', '.js', '.ts', '.jsx', '.tsx', '.go', '.rs', '.java', '.c', '.cpp'],
            };
            const allowed = exts[lang] ?? exts['auto'];
            const stat = fs.statSync(targetPath);
            const files = [];
            if (stat.isFile()) {
                files.push(targetPath);
            }
            else {
                const walk = (dir, depth) => {
                    if (depth > 4)
                        return;
                    const SKIP = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', 'dist', 'build']);
                    fs.readdirSync(dir, { withFileTypes: true }).forEach(e => {
                        if (SKIP.has(e.name))
                            return;
                        if (e.isDirectory())
                            walk(path.join(dir, e.name), depth + 1);
                        else if (allowed.includes(path.extname(e.name).toLowerCase()))
                            files.push(path.join(dir, e.name));
                    });
                };
                walk(targetPath, 0);
            }
            const SYMBOL_RE = /(?:^|\n)((?:export\s+)?(?:async\s+)?(?:class|function|def|fn\s+)\s+(\w+)[^\n]*)/g;
            const results = [];
            for (const fp of files.slice(0, 50)) {
                try {
                    const src = fs.readFileSync(fp, 'utf8');
                    const syms = [];
                    let m;
                    while ((m = SYMBOL_RE.exec(src)) !== null) {
                        syms.push(m[1].trim());
                    }
                    SYMBOL_RE.lastIndex = 0;
                    if (syms.length > 0)
                        results.push(path.relative(targetPath, fp) + ':\n  ' + syms.join('\n  '));
                }
                catch { /* skip unreadable files */ }
            }
            return { result: results.join('\n\n').slice(0, 20000) || 'No symbols found' };
        }
        catch (e) {
            return { error: e.message };
        }
    }
    if (name === 'take_screenshot') {
        try {
            const tmpFile = `/tmp/cs_screenshot_${Date.now()}.png`;
            cp.execSync(`import -window root ${tmpFile}`, { timeout: 10000, env: process.env });
            const buf = fs.readFileSync(tmpFile);
            fs.unlinkSync(tmpFile);
            return { result: 'Screenshot captured', _imageBase64: buf.toString('base64'), _imageMime: 'image/png' };
        }
        catch (e) {
            return { error: 'Screenshot failed: ' + e.message };
        }
    }
    if (name === 'vscode_read_terminal') {
        try {
            const out = fs.existsSync('/tmp/cs_term_last.txt')
                ? fs.readFileSync('/tmp/cs_term_last.txt', 'utf8')
                : '(no terminal output captured yet)';
            return { result: out.slice(-200000) };
        }
        catch (e) {
            return { error: e.message };
        }
    }
    if (name === 'web_search') {
        const q = String(params['query'] ?? params['q'] ?? '').trim();
        if (!q)
            return { error: 'query required' };
        try {
            const env = { ...process.env, _Q: q };
            const out = cp.execSync(`python3 -c "import urllib.request,urllib.parse,os,re,html as h; q=urllib.parse.quote(os.environ['_Q']); req=urllib.request.Request('https://lite.duckduckgo.com/lite/?q='+q,headers={'User-Agent':'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36'}); r=urllib.request.urlopen(req,timeout=15); raw=r.read(300000).decode('utf-8','ignore'); txt=h.unescape(re.sub('<[^>]+>',' ',raw)); lines=[l.strip() for l in txt.split(chr(10)) if l.strip() and len(l.strip())>10]; print(chr(10).join(lines[:150]))"`, { timeout: 20000, maxBuffer: 2 * 1024 * 1024, env });
            return { result: out.toString().slice(0, 8000) || '(no results)' };
        }
        catch (e) {
            return { error: 'web_search failed: ' + e.message };
        }
    }
    if (name === 'fetch_url') {
        const url = String(params['url'] ?? params['href'] ?? params['uri'] ?? '').trim();
        if (!url)
            return { error: 'url required' };
        if (!url.startsWith('http://') && !url.startsWith('https://'))
            return { error: 'url must start with http:// or https://' };
        const rendered = params['rendered'] === 'true' || params['rendered'] === true;
        try {
            const env = { ...process.env, _URL: url };
            const cmd = rendered
                ? `python3 -c "import subprocess,os,re,html as h; u=os.environ['_URL']; r=subprocess.run(['google-chrome','--headless=new','--no-sandbox','--disable-gpu','--dump-dom',u],capture_output=True,text=True,timeout=30); txt=h.unescape(re.sub('<[^>]+>',' ',r.stdout)); print(chr(10).join(l.strip() for l in txt.split(chr(10)) if l.strip())[:12000])"`
                : `python3 -c "import urllib.request,os,re,html as h; u=os.environ['_URL']; req=urllib.request.Request(u,headers={'User-Agent':'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36'}); r=urllib.request.urlopen(req,timeout=20); txt=h.unescape(re.sub('<[^>]+>',' ',r.read(500000).decode('utf-8','ignore'))); print(chr(10).join(l.strip() for l in txt.split(chr(10)) if l.strip())[:12000])"`;
            const out = cp.execSync(cmd, { timeout: 30000, maxBuffer: 4 * 1024 * 1024, env });
            return { result: out.toString().slice(0, 12000) || '(empty page)' };
        }
        catch (e) {
            return { error: 'fetch_url failed: ' + e.message };
        }
    }
    return { error: `Unknown tool: '${name}'` };
}
// ── Main entry point ──────────────────────────────────────────────────────────
/**
 * execXmlTool — Executes a parsed tool call.
 *
 * Enforces permission middleware, security guards, and Cline alias
 * normalization before dispatching to memory/vscode/builtin handlers.
 *
 * @param rawName      Tool name as returned by parseXmlToolCall
 * @param params       Tool parameters
 * @param workspaceDir Absolute path to workspace root
 * @param vscodeTool   VS Code-specific tool handler (returns null if not applicable)
 * @param memoryTool   AhanaFlow memory handler
 * @param perms        Permission flags (default: all enabled)
 */
async function execXmlTool(rawName, params, workspaceDir, vscodeTool, memoryTool, perms = exports.DEFAULT_PERMS) {
    // Normalize Cline aliases → our tool names
    const name = ToolParser_1.CLINE_TOOL_ALIAS[rawName] ?? rawName;
    // ── 1. Permission checks ────────────────────────────────────────────────────
    if (FILE_WRITE_TOOLS.has(name) && !perms.allowFileWrite)
        return { error: `Permission denied: file writes are disabled. Enable 'Allow file writes' in Settings → Tool Permissions.` };
    if (RUN_CMD_TOOLS.has(name) && !perms.allowRunCommand)
        return { error: `Permission denied: shell execution is disabled. Enable 'Allow shell execution' in Settings → Tool Permissions.` };
    if (WEB_TOOLS.has(name) && !perms.allowWebSearch)
        return { error: `Permission denied: web access is disabled. Enable 'Allow web access' in Settings → Tool Permissions.` };
    if (MEM_WRITE_TOOLS.has(name) && !perms.allowMemoryWrite)
        return { error: `Permission denied: memory writes are disabled. Enable 'Allow memory writes' in Settings → Tool Permissions.` };
    // ── 2. Path traversal guard ─────────────────────────────────────────────────
    if ((FILE_WRITE_TOOLS.has(name) || name === 'read_file') && workspaceDir) {
        const rawPath = String(params['path'] ?? params['target_path'] ?? '');
        if (rawPath) {
            const absPath = path.resolve(workspaceDir, rawPath);
            const wsRoot = path.resolve(workspaceDir);
            if (!absPath.startsWith(wsRoot) && !absPath.startsWith(os.tmpdir())) {
                return { error: `Permission denied: path '${rawPath}' escapes workspace root '${wsRoot}'.` };
            }
        }
    }
    // ── 3. Dangerous command blocklist ──────────────────────────────────────────
    if (RUN_CMD_TOOLS.has(name) && params['command']) {
        const cmd = String(params['command']).trim();
        for (const pat of DANGEROUS_CMD_PATTERNS) {
            if (pat.test(cmd)) {
                return { error: `Permission denied: command matches dangerous pattern (${pat.source.slice(0, 40)}). Blocked by safety layer.` };
            }
        }
    }
    // ── 4. Binary extension guard ───────────────────────────────────────────────
    if (FILE_WRITE_TOOLS.has(name) && name !== 'delete_file' && name !== 'rename_file') {
        const writePath = String(params['path'] ?? params['target_path'] ?? '').toLowerCase();
        if (BINARY_EXT_RE.test(writePath)) {
            return { error: `Hallucination guard: writing binary/data files (${path.basename(writePath)}) is not allowed in code workspaces.` };
        }
    }
    // ── Completion sentinels ────────────────────────────────────────────────────
    if (name === 'attempt_completion')
        return { result: String(params['result'] ?? 'Task complete.'), _done: true };
    if (name === 'ask_followup_question')
        return { result: `[AUTO-ANSWER] No questions in work mode. Question: ${String(params['question'] ?? '...')}`, _autoAnswered: true };
    // ── Cline diff format (SEARCH/REPLACE blocks) ───────────────────────────────
    if (name === 'apply_diff' && !params['old_str'] && params['diff']) {
        const RE = /<<<<<<< SEARCH\n([\s\S]*?)\n=======\n([\s\S]*?)\n>>>>>>> REPLACE/g;
        const hunks = [];
        let m;
        while ((m = RE.exec(String(params['diff']))) !== null) {
            hunks.push({ old_str: m[1], new_str: m[2] });
        }
        if (hunks.length === 1)
            params = { ...params, old_str: hunks[0].old_str, new_str: hunks[0].new_str };
        else if (hunks.length > 1)
            params = { ...params, _hunks: hunks };
    }
    // grep_files param normalization
    if (name === 'grep_files') {
        if (params['regex'] && !params['pattern'])
            params = { ...params, pattern: params['regex'] };
        if (params['file_pattern'] && !params['glob'])
            params = { ...params, glob: params['file_pattern'] };
    }
    // ── Memory dispatch ─────────────────────────────────────────────────────────
    if (MEMORY_TOOLS.has(name))
        return memoryTool(name, params);
    // ── VS Code dispatch ────────────────────────────────────────────────────────
    const vsResult = await vscodeTool(name, params, workspaceDir);
    if (vsResult !== null)
        return vsResult;
    // ── Built-in dispatch ───────────────────────────────────────────────────────
    return _execBuiltin(name, params, workspaceDir);
}
// ── OpenAI function-format tool descriptors ───────────────────────────────────
// eslint-disable-next-line @typescript-eslint/no-explicit-any
exports.BUILTIN_TOOLS = Object.freeze([
    { type: 'function', function: { name: 'read_file', description: 'Read file contents', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
    { type: 'function', function: { name: 'write_file', description: 'Write content to a file (creates/overwrites).', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } } },
    { type: 'function', function: { name: 'list_directory', description: 'List files in a directory', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
    { type: 'function', function: { name: 'run_shell', description: 'Run a shell command (max 15s).', parameters: { type: 'object', properties: { command: { type: 'string' }, cwd: { type: 'string' } }, required: ['command'] } } },
    { type: 'function', function: { name: 'run_command_capture', description: 'Run a shell command and return stdout, stderr, exit_code.', parameters: { type: 'object', properties: { command: { type: 'string' }, cwd: { type: 'string' }, timeout: { type: 'number' } }, required: ['command'] } } },
    { type: 'function', function: { name: 'apply_diff', description: 'Replace an exact string in a file.', parameters: { type: 'object', properties: { path: { type: 'string' }, old_str: { type: 'string' }, new_str: { type: 'string' } }, required: ['path', 'old_str', 'new_str'] } } },
    { type: 'function', function: { name: 'grep_files', description: 'Search file contents by regex.', parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' }, glob: { type: 'string' }, case_insensitive: { type: 'boolean' } }, required: ['pattern'] } } },
    { type: 'function', function: { name: 'get_symbol_map', description: 'Extract class/function definitions with line numbers.', parameters: { type: 'object', properties: { path: { type: 'string' }, language: { type: 'string', description: 'python|javascript|typescript|auto' } }, required: ['path'] } } },
    { type: 'function', function: { name: 'get_workspace', description: 'Get current VS Code workspace folder path', parameters: { type: 'object', properties: {} } } },
    { type: 'function', function: { name: 'undo_last_write', description: 'Restore a file from its most recent backup.', parameters: { type: 'object', properties: { path: { type: 'string' } } } } },
    { type: 'function', function: { name: 'web_search', description: 'Search the web.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } },
    { type: 'function', function: { name: 'fetch_url', description: 'Fetch the content of a URL.', parameters: { type: 'object', properties: { url: { type: 'string' }, rendered: { type: 'boolean' } }, required: ['url'] } } },
    { type: 'function', function: { name: 'take_screenshot', description: 'Take a screenshot of the entire screen.', parameters: { type: 'object', properties: { name: { type: 'string', description: 'Optional label' } } } } },
    { type: 'function', function: { name: 'memory_store', description: 'Store a fact, decision, or bug-fix in AhanaFlow memory.', parameters: { type: 'object', properties: { scope: { type: 'string' }, type: { type: 'string' }, content: { type: 'string' } }, required: ['scope', 'type', 'content'] } } },
    { type: 'function', function: { name: 'memory_recall', description: 'Retrieve memory entries by scope.', parameters: { type: 'object', properties: { scope: { type: 'string' } }, required: ['scope'] } } },
    { type: 'function', function: { name: 'memory_search', description: 'Semantic search across all memory entries.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } },
]);
