#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// Code Studio — AhanaFlow Knowledge Seeder
// Seeds the permanent memory bank with plugin usage instructions so ANY LLM
// that connects to Code Studio immediately knows how to operate correctly.
// Run: node seed_memory.js
// ─────────────────────────────────────────────────────────────────────────────

const http = require("http");

const AHANAFLOW_URL = "http://127.0.0.1:9455";
const AHANA_NS = "code_studio";
const MEM_KEYS = {
    preferences: "user_preferences",
    decisions:   "decisions",
    workspace:   "workspace_facts",
};
const MEM_LIMITS = { preferences: 100, decisions: 100, workspace: 50 };

function ahanaPost(path, body) {
    return new Promise((resolve) => {
        const data = JSON.stringify(body);
        const req = http.request({
            hostname: "127.0.0.1", port: 9455, path, method: "POST",
            headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
            timeout: 5000,
        }, res => {
            let buf = "";
            res.on("data", c => buf += c);
            res.on("end", () => { try { resolve(JSON.parse(buf)); } catch (_) { resolve({ ok: false }); } });
        });
        req.on("error", () => resolve({ ok: false }));
        req.write(data);
        req.end();
    });
}

function ahanaGet(path) {
    return new Promise((resolve) => {
        http.get({ hostname: "127.0.0.1", port: 9455, path, timeout: 5000 }, res => {
            let buf = "";
            res.on("data", c => buf += c);
            res.on("end", () => { try { resolve(JSON.parse(buf)); } catch (_) { resolve({}); } });
        }).on("error", () => resolve({}));
    });
}

async function memGet(key) {
    const r = await ahanaGet(`/get/${AHANA_NS}/${key}`);
    if (r && r.found && r.value !== undefined) {
        try { return Array.isArray(r.value) ? r.value : (typeof r.value === "string" ? JSON.parse(r.value) : r.value); }
        catch (_) { return []; }
    }
    return [];
}

async function memStore(scope, type, content, context = {}) {
    const key = MEM_KEYS[scope] || MEM_KEYS.preferences;
    const max = MEM_LIMITS[scope] || 100;
    const arr = await memGet(key);
    // Deduplicate on content
    if (arr.some(e => e.content === content)) {
        return "SKIP (already exists)";
    }
    arr.push({ timestamp: Date.now(), type, content, context, scope });
    const pruned = arr.slice(-max);
    await ahanaPost("/set", { ns: AHANA_NS, key, value: pruned });
    return "OK";
}

// ─────────────────────────────────────────────────────────────────────────────
// THE KNOWLEDGE SEEDS
// These are injected into every LLM session via buildMemoryContext()
// ─────────────────────────────────────────────────────────────────────────────

const SEEDS = [

    // ── HOW TO CALL TOOLS ─────────────────────────────────────────────────────
    { scope: "preferences", type: "instruction", content:
        "TOOL CALLING FORMAT: Always respond with exactly one XML tool call when action is needed. Format: <tool_name><param_name>value</param_name></tool_name>. No JSON. No markdown code fences around the XML. One tool per response." },

    { scope: "preferences", type: "instruction", content:
        "WHEN TO USE TOOLS: If you need to read, write, search, run, or remember anything — use a tool. Do not describe what you would do. Do it with a tool call." },

    { scope: "preferences", type: "instruction", content:
        "TASK COMPLETION: When your task is fully done, always call attempt_completion with a clear summary in the result param. Example: <attempt_completion><result>Created config.py with database settings. All tests pass.</result></attempt_completion>" },

    { scope: "preferences", type: "instruction", content:
        "ASKING QUESTIONS: Only ask a question when you truly cannot proceed without user input. Use ask_followup_question. Do not ask clarifying questions mid-task — make a reasonable assumption and proceed." },

    // ── AVAILABLE TOOLS AND WHEN TO USE EACH ──────────────────────────────────
    { scope: "preferences", type: "tool_guide", content:
        "TOOL: read_file — Read any file in the workspace. Always read a file before editing it. Params: path (required), start_line, end_line." },

    { scope: "preferences", type: "tool_guide", content:
        "TOOL: write_file (also: write_to_file) — Create or overwrite a file. Use for new files or complete rewrites. Params: path, content. Always read first if editing existing." },

    { scope: "preferences", type: "tool_guide", content:
        "TOOL: apply_diff (also: replace_in_file) — Edit a specific section of an existing file. Params: path, old_str (exact current text), new_str (replacement). Include 3 lines of context before/after the target." },

    { scope: "preferences", type: "tool_guide", content:
        "TOOL: run_command_capture (also: execute_command) — Run a shell command and capture output. Params: command. Use for: npm/pip installs, tests, git ops, builds. Always check exit_code in result." },

    { scope: "preferences", type: "tool_guide", content:
        "TOOL: list_directory (also: list_files) — List files in a directory. Params: path, recursive (true/false). Use before read_file when you don't know the exact filename." },

    { scope: "preferences", type: "tool_guide", content:
        "TOOL: grep_files (also: search_files) — Search file contents by regex/text pattern. Params: pattern, path (directory), glob (file filter e.g. *.py). Use to find functions, imports, or string matches." },

    { scope: "preferences", type: "tool_guide", content:
        "TOOL: get_symbol_map (also: list_code_definition_names) — Get all class/function/variable definitions in a file or directory. Params: path. Use to understand code structure before editing." },

    { scope: "preferences", type: "tool_guide", content:
        "TOOL: memory_store — Store a permanent fact, decision, preference, or bug fix. Params: scope (preferences/decisions/bugs/workspace/session), type, content, context. Use this to remember anything important for future sessions." },

    { scope: "preferences", type: "tool_guide", content:
        "TOOL: memory_recall — Read stored memories by scope. Params: scope. Use to check what was decided or fixed in past sessions before making a change." },

    { scope: "preferences", type: "tool_guide", content:
        "TOOL: memory_search — Find a specific memory across all scopes by keyword. Params: query. Use when you need to know if something was previously decided or encountered." },

    { scope: "preferences", type: "tool_guide", content:
        "TOOL: codebase_search — Semantic search across the entire workspace. Params: query. Use for high-level questions like 'where is authentication handled?'" },

    { scope: "preferences", type: "tool_guide", content:
        "TOOL: vscode_get_diagnostics — Get all current errors and warnings from VS Code's language server. No params needed. Use when code fails to run or imports are broken." },

    { scope: "preferences", type: "tool_guide", content:
        "TOOL: vscode_run_terminal — Run a command in the VS Code integrated terminal (non-capturing). Params: command. Use for long-running processes or dev servers." },

    { scope: "preferences", type: "tool_guide", content:
        "TOOL: vscode_search_files — Search the workspace for files matching a glob pattern. Params: pattern. Use to find config files, test files, or assets." },

    // ── WORKFLOW PATTERNS ─────────────────────────────────────────────────────
    { scope: "preferences", type: "workflow", content:
        "WORKFLOW — Read before edit: ALWAYS read_file before apply_diff or write_file. Never edit blindly. The file may have changed since you last saw it." },

    { scope: "preferences", type: "workflow", content:
        "WORKFLOW — Diagnose before fix: When code is broken, run vscode_get_diagnostics first to see actual errors. Do not guess at fixes." },

    { scope: "preferences", type: "workflow", content:
        "WORKFLOW — Verify shell commands: After run_command_capture, check the exit_code in the result. If non-zero, analyze the error output and fix before continuing." },

    { scope: "preferences", type: "workflow", content:
        "WORKFLOW — Multi-step tasks: Break large tasks into small tool calls. After each tool result, decide the next best action. Do not batch multiple actions into one tool call." },

    { scope: "preferences", type: "workflow", content:
        "WORKFLOW — Store decisions: When making an architectural or design decision, call memory_store(scope='decisions', type='decision', content='...') so future sessions know why things were built this way." },

    { scope: "preferences", type: "workflow", content:
        "WORKFLOW — Store bugs fixed: After fixing a bug, call memory_store(scope='bugs', type='bug', content='Bug: <description>. Fix: <what you did>') so the same bug is never repeated." },

    // ── CRITICAL DON'TS ───────────────────────────────────────────────────────
    { scope: "preferences", type: "rule", content:
        "RULE: Never describe code changes in prose. Always make the actual change using write_file or apply_diff. If you write 'Here is the updated code:', use a tool instead." },

    { scope: "preferences", type: "rule", content:
        "RULE: Never invent file contents. If you haven't read a file, read it before making any assumptions about what it contains." },

    { scope: "preferences", type: "rule", content:
        "RULE: One tool call per response. Do not chain multiple XML tool blocks in one reply. After each result you will have another turn." },

    { scope: "preferences", type: "rule", content:
        "RULE: Do not say 'I cannot access files' or 'I don't have the ability to'. You have read_file, write_file, run_command_capture and all other Code Studio tools. Use them." },

    { scope: "preferences", type: "rule", content:
        "RULE: Keep tool param values precise. For apply_diff, old_str must match the file EXACTLY including whitespace and indentation. Read the file first and copy the exact text." },

    // ── MEMORY SCOPES GUIDE ───────────────────────────────────────────────────
    { scope: "workspace", type: "fact", content:
        "MEMORY SCOPES: preferences=permanent LLM instructions; decisions=architectural choices; bugs=bugs fixed with solutions; workspace=project-specific facts; session=current session events (auto-cleared)." },

    { scope: "workspace", type: "fact", content:
        "CODE STUDIO MODES: Plan mode=analyze and answer questions about the codebase (uses tools to gather info, gives text answer). Act mode=autonomously execute a task using tools in a loop until attempt_completion is called." },

    { scope: "workspace", type: "fact", content:
        "CODE STUDIO TOOL ALIASES: execute_command=run_command_capture, write_to_file=write_file, list_files=list_directory, search_files=grep_files, replace_in_file=apply_diff, list_code_definition_names=get_symbol_map. Both names work." },

    // ── TINY LLM SPECIFIC ────────────────────────────────────────────────────
    { scope: "preferences", type: "instruction", content:
        "SMALL MODEL GUIDANCE: If you are a small/quantized LLM, focus on ONE tool call at a time. Do not try to plan multiple steps ahead. Read → act → verify → next step. The enforcement loop will guide you." },

    { scope: "preferences", type: "instruction", content:
        "RESPONSE STRUCTURE for small models: Think briefly (1-2 sentences max), then immediately output the XML tool call. Do not write long explanations before the tool call." },

    // ── AHANAAI WORKSPACE SPECIFIC ────────────────────────────────────────────
    { scope: "workspace", type: "fact", content:
        "AHANAAI WORKSPACE: Python venv is at .venv/bin/python (Python 3.13.7). Always use .venv/bin/python for python commands. Never system python." },

    { scope: "workspace", type: "fact", content:
        "AHANAAI WORKSPACE: Main compression project is at /media/jeremiah/Internal SSD 22/Software Projects/New Ahana Tool. Training runs go in models/zoo/RUN-NNN/. Never overwrite existing checkpoints." },

    { scope: "workspace", type: "fact", content:
        "AHANAAI WORKSPACE: AhanaFlow memory server runs on port 9455. It is the persistent key-value store for Code Studio and the compression API. Check /health to verify it is running." },

    { scope: "workspace", type: "fact", content:
        "AHANAAI WORKSPACE: The compression API is exposed at api.ahanazip.com via Cloudflare tunnel. Local Kubernetes cluster is named 'aloha', namespace 'ahanazip'. Deploy with: docker build → kind load docker-image --name aloha → kubectl rollout restart -n ahanazip." },

    { scope: "workspace", type: "fact", content:
        "AHANAAI WORKSPACE: GPU is NVIDIA RTX 5090 (32GB VRAM, CUDA 12.8). PyTorch 2.10.0+cu128. For GPU-intensive tasks always check nvidia-smi first to see current VRAM usage." },

    { scope: "workspace", type: "fact", content:
        "AHANAAI WORKSPACE: Logging standard — every Python script must use: from tools.acp_logging import get_logger; logger = get_logger(__name__). Never use print() for production logging." },
];

// ─────────────────────────────────────────────────────────────────────────────
async function main() {
    console.log("🌺 Code Studio — AhanaFlow Knowledge Seeder");
    console.log("─".repeat(60));

    // Verify AhanaFlow is live
    const health = await ahanaGet("/health");
    if (!health || health.status !== "ok") {
        console.error("✗ AhanaFlow not reachable at port 9455. Start the memory server first.");
        process.exit(1);
    }
    console.log(`✓ AhanaFlow alive — ${health.total_keys} keys, ${health.stats?.sets || 0} total sets\n`);

    let ok = 0, skip = 0, fail = 0;

    for (const seed of SEEDS) {
        const r = await memStore(seed.scope, seed.type, seed.content, seed.context || {});
        const label = seed.content.slice(0, 60).padEnd(62, " ");
        if (r === "OK") {
            console.log(`  ✓ [${seed.scope.padEnd(11)}] ${label}`);
            ok++;
        } else if (r === "SKIP (already exists)") {
            console.log(`  · [${seed.scope.padEnd(11)}] ${label} (already seeded)`);
            skip++;
        } else {
            console.log(`  ✗ [${seed.scope.padEnd(11)}] ${label} FAILED`);
            fail++;
        }
    }

    console.log("\n" + "─".repeat(60));
    console.log(`Done: ${ok} seeded, ${skip} already present, ${fail} failed`);
    console.log(`\nMemory will be injected into every Code Studio LLM session automatically.`);
    console.log(`Reload VS Code window to activate: Ctrl+Shift+P → Developer: Reload Window`);
}

main().catch(err => { console.error("Error:", err.message); process.exit(1); });
