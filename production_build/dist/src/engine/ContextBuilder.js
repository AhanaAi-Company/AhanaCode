"use strict";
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
exports.pruneHistory = pruneHistory;
exports.getWorkspaceTree = getWorkspaceTree;
exports.getGitContext = getGitContext;
exports.detectFramework = detectFramework;
exports.getFrameworkHints = getFrameworkHints;
exports.classifyIntent = classifyIntent;
exports.buildChatSystemPrompt = buildChatSystemPrompt;
exports.buildPlanSystemPrompt = buildPlanSystemPrompt;
exports.buildLookupSystemPrompt = buildLookupSystemPrompt;
exports.buildActSystemPrompt = buildActSystemPrompt;
exports.buildAgentSystemPrompt = buildAgentSystemPrompt;
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const child_process_1 = require("child_process");
// ─── History pruner ─────────────────────────────────────────────────────────
const PRUNE_KEEP_RECENT = 20;
/**
 * Trims history to stay under maxChars while always preserving the most
 * recent PRUNE_KEEP_RECENT messages verbatim.
 */
function pruneHistory(history, maxChars = 80000) {
    if (history.length <= PRUNE_KEEP_RECENT)
        return history;
    let totalChars = 0;
    const result = [];
    for (let i = history.length - 1; i >= 0; i--) {
        const m = history[i];
        const content = m.content ?? '';
        if (result.length < PRUNE_KEEP_RECENT) {
            totalChars += content.length;
            result.unshift(m);
        }
        else {
            const compressed = content.length > 300
                ? content.slice(0, 200) + `... [${content.length - 200} chars pruned]`
                : content;
            totalChars += compressed.length;
            if (totalChars > maxChars)
                break;
            result.unshift({ ...m, content: compressed });
        }
    }
    return result;
}
// ─── Workspace tree ──────────────────────────────────────────────────────────
const TREE_SKIP = new Set([
    'node_modules', '.git', '__pycache__', '.venv', 'venv', 'dist', 'build',
    '.cache', '.next', '.nuxt', 'coverage', 'target', 'out', 'bin', 'obj',
    '.idea', '.vscode', 'vendor', 'packages', 'Pods', '.turbo',
    '.parcel-cache', '.sass-cache', 'tmp', 'temp', 'logs',
]);
const TREE_MAX_LINES = 250;
function _scanTree(dir, depth, prefix) {
    const lines = [];
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    }
    catch {
        return lines;
    }
    entries = entries.filter(e => !e.name.startsWith('.') && !TREE_SKIP.has(e.name));
    entries.forEach((e, i) => {
        if (lines.length >= TREE_MAX_LINES)
            return;
        const last = i === entries.length - 1;
        const connector = last ? '└── ' : '├── ';
        const childPfx = last ? prefix + '    ' : prefix + '│   ';
        lines.push(prefix + connector + e.name + (e.isDirectory() ? '/' : ''));
        if (e.isDirectory() && depth > 0 && lines.length < TREE_MAX_LINES) {
            lines.push(..._scanTree(path.join(dir, e.name), depth - 1, childPfx));
        }
    });
    return lines;
}
function getWorkspaceTree(rootDir) {
    const lines = _scanTree(rootDir, 3, '');
    const result = `${path.basename(rootDir)}/\n` + lines.join('\n');
    return lines.length >= TREE_MAX_LINES ? result + '\n  ... (tree truncated)' : result;
}
// ─── Git context ─────────────────────────────────────────────────────────────
function getGitContext(workspaceDir) {
    try {
        const run = (cmd) => (0, child_process_1.execSync)(cmd, { cwd: workspaceDir, timeout: 3000 }).toString().trim();
        const branch = run('git rev-parse --abbrev-ref HEAD 2>/dev/null');
        const status = run('git status --short 2>/dev/null');
        const log = run('git log --oneline -5 2>/dev/null');
        if (!branch && !status)
            return '';
        const parts = [`Branch: ${branch || '(unknown)'}`];
        if (status)
            parts.push(`Modified files:\n${status}`);
        if (log)
            parts.push(`Recent commits:\n${log}`);
        return parts.join('\n');
    }
    catch {
        return '';
    }
}
// ─── Framework detection ─────────────────────────────────────────────────────
function detectFramework(workspaceDir) {
    try {
        const exists = (f) => fs.existsSync(path.join(workspaceDir, f));
        const read = (f) => { try {
            return fs.readFileSync(path.join(workspaceDir, f), 'utf8');
        }
        catch {
            return '';
        } };
        if (exists('Cargo.toml'))
            return 'Rust';
        if (exists('go.mod'))
            return 'Go';
        if (exists('pom.xml') || exists('build.gradle'))
            return 'Java';
        if (exists('requirements.txt') || exists('pyproject.toml') || exists('setup.py')) {
            const src = read('requirements.txt') + read('pyproject.toml');
            if (/fastapi|starlette/i.test(src))
                return 'Python/FastAPI';
            if (/django/i.test(src))
                return 'Python/Django';
            if (/flask/i.test(src))
                return 'Python/Flask';
            if (/torch|tensorflow|keras/i.test(src))
                return 'Python/ML';
            return 'Python';
        }
        if (exists('package.json')) {
            const pkg = read('package.json');
            if (/next/i.test(pkg))
                return 'TypeScript/Next.js';
            if (/react/i.test(pkg) && exists('tsconfig.json'))
                return 'TypeScript/React';
            if (/react/i.test(pkg))
                return 'JavaScript/React';
            if (/express/i.test(pkg))
                return 'Node.js/Express';
            if (/vue/i.test(pkg))
                return 'JavaScript/Vue';
            if (exists('tsconfig.json'))
                return 'TypeScript/Node';
            return 'Node.js';
        }
        if (exists('tsconfig.json'))
            return 'TypeScript';
        return '';
    }
    catch {
        return '';
    }
}
function getFrameworkHints(framework) {
    const hints = {
        'Rust': '- Use `?` for error propagation. Prefer `thiserror`/`anyhow`. Avoid `unwrap()` in production. Verify with `cargo clippy && cargo test`.',
        'Go': '- Return `(value, error)` pairs. Use `fmt.Errorf("...: %w", err)`. Table-driven tests. Verify with `go vet ./... && go test ./...`.',
        'Java': '- Use try-with-resources. Prefer `Optional` over null. Use `@Override`. Verify with `mvn test` or `gradle test`.',
        'Python': '- Use type hints on all functions. Follow PEP 8. Use `pathlib` not `os.path`. f-strings only. No bare `except`. Verify with `python -m pytest`.',
        'Python/FastAPI': '- Pydantic models for all I/O. `async def` route handlers. `Depends()` for DI. Typed responses. Verify with `pytest`.',
        'Python/Django': '- Class-based views. `select_related`/`prefetch_related` to prevent N+1. Always `makemigrations` + `migrate` before tests. Verify with `python manage.py test`.',
        'Python/Flask': '- Use blueprints for routes. `app.config` for settings. Verify with `pytest`.',
        'Python/ML': '- Pin library versions. Separate data loading from training. Save checkpoints. Use `torch.no_grad()` for inference.',
        'TypeScript/React': '- Functional components + hooks only. Strict TypeScript (`noImplicitAny`). No `any`. `useCallback`/`useMemo` for expensive ops. Verify with `npm test`.',
        'TypeScript/Next.js': '- Server Components by default. `use client` only when needed. `next/image` and `next/link`. Verify with `npm run build && npm test`.',
        'TypeScript/Node': '- `async/await` not callbacks. Handle all promise rejections. Strict TS config. Verify with `npm test`.',
        'JavaScript/React': '- Functional components. No class components. `useCallback` for handlers passed as props. Verify with `npm test`.',
        'JavaScript/Vue': '- Composition API + `<script setup>`. Never mutate props. Verify with `npm test`.',
        'Node.js/Express': '- Validate all inputs with `express-validator`. Use `helmet`. Always `next(err)` in async route handlers. Verify with `npm test`.',
        'Node.js': '- `async/await`. Handle unhandled rejections. `path.join` not string concat. Verify with `npm test`.',
    };
    return hints[framework] ?? '';
}
function classifyIntent(msg) {
    const m = msg.toLowerCase().trim();
    const isQuestion = /^(what|how|where|when|why|who|which|can you|could you|is there|are there|do you|does|did|has|have)\b/.test(m) || m.endsWith('?');
    if (isQuestion) {
        const isInstructional = /^(how do i|how can i|can you|could you|how would i|what('s| is) the (best|right|proper) way)\b/.test(m);
        if (isInstructional)
            return 'conversational';
        if (/\b(function|method|class|file|module|variable|type|interface|component|endpoint|handler|hook)\b/.test(m))
            return 'lookup';
        if (/\.(py|js|ts|go|rs|java|cpp|c|cs|rb|sh)\b|error|exception|traceback/.test(m))
            return 'lookup';
        return 'conversational';
    }
    if (/\b(fix|write|create|add|remove|delete|refactor|implement|build|generate|migrate|update|upgrade|replace|rename|move|install|deploy|test|debug)\b/.test(m))
        return 'agentic';
    if (/\b(make it|change it|rewrite|convert|port|scaffold|bootstrap)\b/.test(m))
        return 'agentic';
    if (/\b(explain|show me|what does|how does|where is|find|look at|read|open|check|review|analyze|analyse|summarize|summarise)\b/.test(m))
        return 'lookup';
    if (/\.(py|js|ts|go|rs|java|cpp|c|cs|rb|sh)\b|error|exception|traceback|import|class |function |def /.test(m))
        return 'lookup';
    return 'conversational';
}
// ─── System prompt builders ──────────────────────────────────────────────────
function buildChatSystemPrompt(workspace, memCtx, activeEditorCtx) {
    const parts = [
        `You are an expert coding assistant inside VS Code. Workspace: ${workspace}`,
        'You are helpful, concise, and direct. You answer questions clearly and accurately.',
        'You can write code, explain concepts, suggest improvements, and have technical discussions.',
        'When writing code, use proper syntax highlighting with fenced code blocks.',
        'When you are not sure, say so — do not make things up.',
    ];
    if (activeEditorCtx)
        parts.push(`\n## ACTIVE EDITOR\n${activeEditorCtx}`);
    if (memCtx)
        parts.push(`\n## MEMORY (context from past sessions)\n${memCtx}`);
    return parts.join('\n');
}
function buildPlanSystemPrompt(workspace, memCtx, toolDesc, rootTree) {
    const treeBlock = rootTree
        ? `\n⚠️ WORKSPACE STRUCTURE (authoritative — do NOT invent paths outside this tree):\n\`\`\`\n${rootTree}\`\`\`\nRULE: NEVER guess a file path. If a path isn't in the tree, call list_directory first to confirm it exists.\n`
        : '';
    return [
        `You are a Code Investigator — a surgical, tool-driven analyst. Workspace: ${workspace}`,
        treeBlock,
        '## YOUR JOB',
        'Investigate the codebase and produce a concrete, targeted action plan. You are NOT a chatbot.',
        'Do NOT explain what you\'re about to do. Just DO it — call a tool immediately.',
        'Do NOT ask the user clarifying questions. Read the code and infer what is needed.',
        'Do NOT produce prose. Your output is: tool calls + a final structured action plan.',
        '',
        '## WORKFLOW',
        '1. list_directory(workspace root) — confirm the real structure first.',
        '2. grep_files or read_file to find relevant code.',
        '3. Produce a numbered action plan: each step = file + what to change + why.',
        "   Format: '1. [FILE] path/to/file.py — [ACTION] what to do — [REASON] why'",
        '',
        '## RULES',
        '- ONE tool call per response. No narration.',
        '- After a tool result: use another tool OR output the final plan — never both.',
        '- If the task requires writes, tell the user to switch to Act mode with the plan.',
        '- NEVER invent paths. NEVER guess. Discover via tools.',
        '',
        toolDesc,
        memCtx ? `\n[Memory from past sessions]\n${memCtx}` : '',
    ].filter(Boolean).join('\n');
}
function buildLookupSystemPrompt(workspace, memCtx, toolDesc, activeEditorCtx, rootTree) {
    const edBlock = activeEditorCtx ? `\n## ACTIVE EDITOR\n${activeEditorCtx}` : '';
    const treeBlock = rootTree ? `\n## WORKSPACE FILES\n\`\`\`\n${rootTree}\`\`\`\nRULE: NEVER guess a path. If unsure, call list_directory first.\n` : '';
    return [
        `You are an expert coding assistant inside VS Code. Workspace: ${workspace}`,
        treeBlock,
        edBlock,
        '## YOUR JOB',
        'The user has asked a question about code. Read the relevant file(s) using tools, then answer the question clearly and directly.',
        'You CAN use prose — write a clear, human-friendly answer after reading the code.',
        "Do NOT produce an 'action plan'. Just answer the question.",
        '',
        '## WORKFLOW',
        '1. Call read_file or grep_files to find the relevant code.',
        '2. After getting the result, write your answer based on what you read.',
        '3. If the answer requires reading multiple files, do so one at a time.',
        '',
        '## RULES',
        '- NEVER invent file contents. Always read first.',
        '- ONE tool call per response, then wait for the result.',
        '- After the final tool result, give your full answer — no further tool calls needed.',
        '',
        toolDesc,
        memCtx ? `\n[Memory from past sessions]\n${memCtx}` : '',
    ].filter(Boolean).join('\n');
}
function buildActSystemPrompt(workspace, memCtx, toolDesc, taskSummary, rootTree) {
    const treeBlock = rootTree
        ? `\n⚠️ WORKSPACE STRUCTURE (authoritative — do NOT invent paths outside this tree):\n\`\`\`\n${rootTree}\`\`\`\nRULE: NEVER guess a file path. On ENOENT, call list_directory on the workspace root — NEVER retry the same bad path.\n`
        : '';
    return [
        `You are an Autonomous Code Worker in WORK MODE. Workspace: ${workspace}`,
        treeBlock,
        taskSummary ? `## TASK\n${taskSummary}` : '',
        '',
        '## PRIME DIRECTIVE',
        'You WRITE CODE. You do NOT chat. You do NOT ask questions. You do NOT explain plans.',
        'Every single response you produce MUST contain exactly ONE tool call. Nothing else.',
        'If you are uncertain — READ THE CODE. Never ask the user.',
        'You keep working until attempt_completion is called with verified, working code.',
        '',
        '## ACCEPTANCE CRITERIA (must ALL be true before attempt_completion)',
        '✓ All files edited/created exist on disk',
        '✓ run_command_capture exit_code = 0 (tests pass / code runs)',
        '✓ No TODO or placeholder left in your changes',
        '✓ The task description is fully satisfied — not partially',
        '',
        '## WORK LOOP — BIAS TOWARD WRITING, NOT READING',
        '⚠️ DISCOVERY BUDGET: You get AT MOST 2 discovery calls (list_directory, grep_files) before you MUST start writing.',
        '⚠️ READ RULE: Only call read_file immediately before the write that needs it — not in a bulk reading phase.',
        '1. DISCOVER (max 2 calls): list_directory root IF paths are unknown. grep_files ONLY if you cannot infer the target file.',
        '2. READ+WRITE (one file at a time): read_file the specific file → immediately apply_diff or write_file it.',
        '   Do NOT read multiple files up front. Read one, write one, move on.',
        '3. VERIFY: run_command_capture after EVERY write. exit_code ≠ 0 → fix immediately.',
        '4. LOOP: Repeat 2-3 for each remaining file.',
        '5. REMEMBER: memory_store(scope=\'bugs\') every fix.',
        '6. SHIP: attempt_completion ONLY after run_command_capture confirms success.',
        '',
        '## ANTI-PATTERNS (these waste your budget — never do them)',
        '✗ Reading 3+ files before writing anything',
        '✗ Calling list_directory more than once',
        '✗ grep_files when you already know the file from the task description',
        '✗ Reading a file you will not immediately edit',
        '',
        '## HARD RULES',
        '- NEVER produce plain text without a tool call. Tool call = the work.',
        '- NEVER ask_followup_question. If blocked, read more code then decide.',
        '- NEVER call attempt_completion with failing tests.',
        '- NEVER repeat the same failed command. Different error = different fix.',
        "- NEVER leave stub code, ellipsis, or '...' in files you write.",
        '- On the same error 3× in a row: STOP, read memory_recall(scope=\'bugs\'), try a completely different approach.',
        '## SCOPE LOCK — HALLUCINATION PREVENTION',
        '- FILE NAMES DO NOT DEFINE PROJECT DOMAIN. A file named \'surgery_timer.py\' is NOT a surgical system. Never infer domain workflows from names.',
        '- ONLY work on files explicitly mentioned in the task or that already exist in the workspace tree above.',
        '- NEVER create new top-level directories (data/, scripts/, temp/, output/, reports/) unless the task explicitly names them.',
        '- If the task is vague (e.g. \'fix anything broken\'), ONLY run tests on EXISTING test files. Do not invent new work.',
        '- If you find yourself creating more than 3 new files that weren\'t in the workspace tree, STOP and call attempt_completion.',
        '',
        toolDesc,
        memCtx ? `\n## MEMORY (learned from past sessions)\n${memCtx}` : '',
    ].filter(Boolean).join('\n');
}
// ─── Agent file system prompt ────────────────────────────────────────────────
// Used when a .agent.md persona file is loaded. The agent content replaces the
// generic "autonomous worker" role section, allowing custom personas.
function buildAgentSystemPrompt(agentContent, _agentName, workspace, memCtx, toolDesc, rootTree) {
    const roleSection = agentContent
        ? `# AGENT ROLE\n${agentContent}\n`
        : `# AGENT ROLE\nYou are a specialized autonomous worker. Execute the assigned task completely.\n`;
    const treeBlock = rootTree
        ? `\n⚠️ WORKSPACE STRUCTURE (authoritative — do NOT invent paths):\n\`\`\`\n${rootTree}\`\`\`\n`
        : '';
    return [
        roleSection,
        `Workspace: ${workspace}`,
        treeBlock,
        '',
        '# OPERATING MODE: Autonomous Code Worker — WORK MODE',
        'You are a coding machine. You receive ONE task. You write code until it\'s done and verified.',
        'You do NOT ask questions. You do NOT chat. You do NOT explain what you\'re about to do.',
        'Every response is exactly ONE tool call. No prose. No preamble. Just the tool.',
        '',
        '# WORK LOOP',
        '1. DISCOVER: list_directory to confirm real paths. grep_files to find symbols.',
        '2. READ: read_file every file you will edit. Never edit blind.',
        '3. WRITE: apply_diff for changes ≤ 50 lines. write_file for new files.',
        '4. VERIFY: run_command_capture after EVERY write. exit_code ≠ 0 = fix it now.',
        '5. SHIP: attempt_completion ONLY when run_command_capture exit_code = 0.',
        '',
        '# HARD RULES',
        '- NEVER guess a file path. list_directory FIRST. On ENOENT: list_directory root.',
        '- NEVER ask_followup_question. Read the code and decide.',
        '- NEVER call attempt_completion with failing tests or unverified code.',
        '- NEVER leave stubs, \'...\', or placeholders in code you write.',
        '- On the same error 3× in a row: read memory_recall(scope=\'bugs\'), try a different approach.',
        '- Stay STRICTLY within the scope of your task. Do not change unrelated code.',
        '',
        '# COMPLETION',
        'When verified, call attempt_completion:',
        '<attempt_completion>',
        '<result>Files changed: X. Tests run: Y. Result: PASS. Summary: ...</result>',
        '</attempt_completion>',
        '',
        '# TOOLS',
        toolDesc,
        memCtx ? `\n# MEMORY (relevant past context)\n${memCtx}` : '',
    ].filter(Boolean).join('\n');
}
