/**
 * ToolParser.ts
 *
 * Full XML tool-call parser for Code Studio.
 * Mirrors buildXmlToolDesc(), parseXmlToolCall(), XML_TOOL_NAMES,
 * and CLINE_TOOL_ALIAS from extension.js lines 806–1240.
 *
 * Handles four format variants emitted by different models:
 *   1. Standard: <tool_name><param>value</param></tool_name>
 *   2. Wrapper:  <tool_name>TOOLNAME</tool_name><param>...</param>
 *   3. JSON:     call:tool_name{"param": "value"}
 *   4. Mixed:    call:tool_name><params>...</params></tool_name>
 */

// ── Tool name registry ────────────────────────────────────────────────────────

export const XML_TOOL_NAMES: string[] = [
  // Native Code Studio tools
  'read_file', 'write_file', 'list_directory', 'run_shell', 'grep_files',
  'apply_diff', 'get_workspace', 'vscode_get_active_editor', 'vscode_get_diagnostics',
  'vscode_run_terminal', 'vscode_search_files', 'vscode_open_file', 'run_command_capture',
  'get_symbol_map', 'memory_store', 'memory_recall', 'memory_search', 'take_screenshot',
  'codebase_search', 'vscode_show_message', 'vscode_read_terminal', 'vscode_get_extensions',
  'web_search', 'fetch_url', 'undo_last_write',
  // Cline-compatible aliases (Gemma trained on these names)
  'execute_command', 'write_to_file', 'list_files', 'search_files', 'replace_in_file',
  'list_code_definition_names', 'attempt_completion', 'ask_followup_question',
];

/** Maps Cline tool names → our internal tool names. */
export const CLINE_TOOL_ALIAS: Record<string, string> = {
  execute_command:            'run_command_capture',
  write_to_file:              'write_file',
  list_files:                 'list_directory',
  search_files:               'grep_files',
  replace_in_file:            'apply_diff',
  list_code_definition_names: 'get_symbol_map',
};

// ── Parsed result type ────────────────────────────────────────────────────────

export interface ParsedToolCall {
  name  : string;
  params: Record<string, unknown>;
  full  : string;   // verbatim text of the tool-call block (for logging)
  index : number;   // byte offset in the original text where the match starts
}

/** Returned when the model used a recognised call:name{} format but with
 *  an invalid/invented tool name. Lets callers surface a helpful error. */
export interface InvalidCallFormat {
  _invalidCallFormat: string;   // the raw name that was NOT in XML_TOOL_NAMES
  name : null;
  params: Record<string, never>;
  full : string;
  index: number;
}

// ── Primary-param fallback (body text → single param) ────────────────────────

const PRIMARY_PARAM: Record<string, string> = {
  run_shell:           'command',
  run_command_capture: 'command',
  execute_command:     'command',
  vscode_run_terminal: 'command',
  read_file:           'path',
  write_to_file:       'content',
  list_directory:      'path',
  list_files:          'path',
  grep_files:          'pattern',
  search_files:        'regex',
  get_symbol_map:      'path',
  vscode_open_file:    'path',
  vscode_get_diagnostics: 'path',
  web_search:          'query',
  fetch_url:           'url',
  memory_recall:       'scope',
};

// ── Internal helpers ──────────────────────────────────────────────────────────

function _extractParams(body: string): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  const re = /<(\w+)>([\s\S]*?)<\/\1>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) { params[m[1]!] = m[2]!.trim(); }

  // Type-coerce well-known numeric / boolean params
  if (params['line']     !== undefined) { params['line']     = parseInt(String(params['line'])) || undefined; }
  if (params['timeout']  !== undefined) { params['timeout']  = parseInt(String(params['timeout'])) || 30_000; }
  if (params['case_insensitive'] !== undefined) {
    params['case_insensitive'] = params['case_insensitive'] === 'true';
  }
  return params;
}

function _withPrimaryFallback(
  name  : string,
  params: Record<string, unknown>,
  body  : string,
): Record<string, unknown> {
  if (Object.keys(params).length === 0) {
    const bodyText = body.trim();
    if (bodyText && PRIMARY_PARAM[name]) {
      return { [PRIMARY_PARAM[name]!]: bodyText };
    }
  }
  return params;
}

/** Finds the matching closing `}` accounting for string literals and nesting. */
function _findClosingBrace(text: string, start: number): number {
  let depth = 0, inStr = false, escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (escaped)        { escaped = false; continue; }
    if (ch === '\\' && inStr) { escaped = true; continue; }
    if (ch === '"')     { inStr = !inStr;  continue; }
    if (inStr)          { continue; }
    if (ch === '{')     { depth++; }
    else if (ch === '}') { depth--; if (depth === 0) { return i; } }
  }
  return -1;
}

/** Attempts to parse a JSON body that may use unquoted keys. */
function _parseJsonLax(jsonBody: string): Record<string, unknown> {
  // Stage 1: strict JSON
  try { return JSON.parse(jsonBody) as Record<string, unknown>; } catch (_) { /* fall through */ }

  // Stage 2: quote unquoted keys
  try {
    const norm = jsonBody.replace(/([{,])\s*(\w+)\s*:/g, '$1"$2":');
    return JSON.parse(norm) as Record<string, unknown>;
  } catch (_) { /* fall through */ }

  // Stage 3: regex-extract key:"string-value" pairs
  const out: Record<string, string> = {};
  const kvRe = /["']?(\w+)["']?\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  let km: RegExpExecArray | null;
  while ((km = kvRe.exec(jsonBody)) !== null) {
    out[km[1]!] = km[2]!
      .replace(/\\n/g, '\n').replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t').replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  return out;
}

// ── Main parser ───────────────────────────────────────────────────────────────

/**
 * parseXmlToolCall — extracts the first tool call from model output.
 *
 * Returns:
 *  - `ParsedToolCall` on success
 *  - `InvalidCallFormat` when a `call:name{}` pattern uses an unknown name
 *  - `null` when no tool call is found
 */
export function parseXmlToolCall(
  text: string,
): ParsedToolCall | InvalidCallFormat | null {

  // Normalise: strip code fences and <think> blocks
  const stripped = text.replace(/```(?:xml)?\s*([\s\S]*?)```/g, '$1');
  const clean    = stripped.replace(/<think>[\s\S]*?<\/think>/g, '');

  // ── Format 1: standard XML <tool_name>…</tool_name> ─────────────────────
  for (const name of XML_TOOL_NAMES) {
    const re = new RegExp(`<${name}>([\\s\\S]*?)<\\/${name}>`);
    const m  = clean.match(re);
    if (m) {
      const body   = m[1]!;
      let params   = _extractParams(body);
      params = _withPrimaryFallback(name, params, body);
      const origIdx = text.indexOf(m[0]!);
      return { name, params, full: m[0]!, index: origIdx >= 0 ? origIdx : 0 };
    }
  }

  // ── Format 2: <tool_name>TOOLNAME</tool_name><param>…</param> wrapper ───
  const wrapMatch = clean.match(/<tool_name>([\s\S]*?)<\/tool_name>/);
  if (wrapMatch) {
    const innerName = wrapMatch[1]!.trim();
    if (XML_TOOL_NAMES.includes(innerName) || Object.prototype.hasOwnProperty.call(CLINE_TOOL_ALIAS, innerName)) {
      const afterWrapper = clean.slice(clean.indexOf('</tool_name>') + '</tool_name>'.length);
      const params = _extractParams(afterWrapper);
      const origIdx = text.indexOf(wrapMatch[0]!);
      return { name: innerName, params, full: wrapMatch[0]!, index: origIdx >= 0 ? origIdx : 0 };
    }
  }

  // ── Format 3: call:tool_name{"json": "body"} ─────────────────────────────
  const callNameMatch = clean.match(/call:([-\w:]+)\s*\{/);
  if (callNameMatch) {
    const callStart  = clean.indexOf(callNameMatch[0]!);
    const braceStart = callStart + callNameMatch[0]!.length - 1;
    const braceEnd   = _findClosingBrace(clean, braceStart);
    const jsonBody   = braceEnd >= 0
      ? clean.slice(braceStart, braceEnd + 1)
      : clean.slice(braceStart);

    const rawName = callNameMatch[1]!.replace(/-/g, '_').split(':').pop()!;
    const name    = CLINE_TOOL_ALIAS[rawName]
      ?? (XML_TOOL_NAMES.includes(rawName) ? rawName : null);

    if (name) {
      const params  = _parseJsonLax(jsonBody);
      const origIdx = text.indexOf(callNameMatch[0]!);
      return { name, params, full: callNameMatch[0]! + jsonBody.slice(1), index: origIdx >= 0 ? origIdx : 0 };
    }
    // Recognised the call: format but unknown tool name — return sentinel
    return {
      _invalidCallFormat: callNameMatch[1]!,
      name : null, params: {}, full: callNameMatch[0]!, index: 0,
    };
  }

  // ── Format 4: call:tool_name><params>…</params></tool_name> mixed ────────
  const callXmlMatch = clean.match(/call:([-\w]+)>([\s\S]*?)<\/\1>/);
  if (callXmlMatch) {
    const rawName = callXmlMatch[1]!.replace(/-/g, '_');
    const name    = CLINE_TOOL_ALIAS[rawName]
      ?? (XML_TOOL_NAMES.includes(rawName) ? rawName : null);

    if (name) {
      const body   = callXmlMatch[2]!;
      let params   = _extractParams(body);
      params = _withPrimaryFallback(name, params, body);
      const origIdx = text.indexOf(callXmlMatch[0]!);
      return { name, params, full: callXmlMatch[0]!, index: origIdx >= 0 ? origIdx : 0 };
    }
    return {
      _invalidCallFormat: callXmlMatch[1]!,
      name: null, params: {}, full: callXmlMatch[0]!, index: 0,
    };
  }

  return null;
}

// ── Tool description block ────────────────────────────────────────────────────

/**
 * buildXmlToolDesc — returns the full multi-section tool-reference block
 * injected into every system prompt.
 * Mirrors extension.js line 830 `buildXmlToolDesc()` verbatim.
 */
export function buildXmlToolDesc(): string {
  return `\
# TOOL REFERENCE — Code Studio Extension
You have access to the following tools. Use EXACTLY ONE tool per response by outputting its XML block.
Output ONLY the XML — no text before or after it. After the tool result is injected, you may use another tool or give your final answer.
NEVER invent tool names. NEVER use call:name{} or any other format — only the XML shown below.

═══════════════════════════════════════════════════
## FILE SYSTEM TOOLS
═══════════════════════════════════════════════════

### read_file
Read the full content of a file (up to 50 000 chars; truncated if larger).
<read_file>
<path>relative/or/absolute/path/to/file</path>
</read_file>

### write_file
Write (overwrite) an entire file. A backup is saved automatically.
<write_file>
<path>path/to/file</path>
<content>
full file content here
</content>
</write_file>

### apply_diff
Replace an exact string in an existing file (surgical edit, no full rewrite).
CRITICAL: old_str must be the VERBATIM text from the file.
<apply_diff>
<path>path/to/file</path>
<old_str>exact text to replace (must appear exactly once)</old_str>
<new_str>replacement text</new_str>
</apply_diff>

### list_directory
List files and subdirectories at a path. Directories end with /.
<list_directory>
<path>.</path>
</list_directory>

### grep_files
Search file contents by regex or literal text.
<grep_files>
<pattern>def my_function</pattern>
<path>backend/</path>
<glob>*.py</glob>
</grep_files>

### get_symbol_map
Extract class and function definitions with line numbers from a file or directory.
<get_symbol_map>
<path>backend/app/main.py</path>
<language>python</language>
</get_symbol_map>

### undo_last_write
Restore a file from its most recent backup.
<undo_last_write>
<path>path/to/file (optional)</path>
</undo_last_write>

═══════════════════════════════════════════════════
## COMMAND EXECUTION TOOLS
═══════════════════════════════════════════════════

### run_command_capture
Run a shell command and capture stdout, stderr, and exit_code.
<run_command_capture>
<command>npm test</command>
<cwd>frontend/</cwd>
</run_command_capture>

### run_shell
Run a shell command and return stdout.
<run_shell>
<command>git log --oneline -10</command>
</run_shell>

### vscode_run_terminal
Send a command to the VS Code integrated terminal (visible to user).
<vscode_run_terminal>
<command>npm run dev</command>
<name>Dev Server</name>
</vscode_run_terminal>

### vscode_read_terminal
Read the last output captured from the VS Code terminal.
<vscode_read_terminal>
</vscode_read_terminal>

═══════════════════════════════════════════════════
## VS CODE INTEGRATION TOOLS
═══════════════════════════════════════════════════

### get_workspace
Get the absolute path of the current workspace root.
<get_workspace>
</get_workspace>

### vscode_get_active_editor
Get the file path and visible content of the currently open editor.
<vscode_get_active_editor>
</vscode_get_active_editor>

### vscode_get_diagnostics
Get errors and warnings from the VS Code language server.
<vscode_get_diagnostics>
<path>optional/specific/file.py</path>
</vscode_get_diagnostics>

### vscode_search_files
Search for files by glob pattern in the workspace.
<vscode_search_files>
<pattern>**/*.test.ts</pattern>
</vscode_search_files>

### vscode_open_file
Open a file in the VS Code editor.
<vscode_open_file>
<path>src/components/Button.tsx</path>
<line>42</line>
</vscode_open_file>

### vscode_get_extensions
List all installed VS Code extensions.
<vscode_get_extensions>
</vscode_get_extensions>

### vscode_show_message
Show an information notification popup to the user.
<vscode_show_message>
<message>Build succeeded — 0 errors</message>
</vscode_show_message>

### take_screenshot
Capture a screenshot of the full screen.
<take_screenshot>
<name>optional label</name>
</take_screenshot>

═══════════════════════════════════════════════════
## MEMORY TOOLS (AhanaFlow)
═══════════════════════════════════════════════════

### memory_store
Store a fact, decision, or bug fix in long-term memory.
<memory_store>
<scope>bugs</scope>
<type>fix</type>
<content>Fixed: TypeError in auth.py</content>
</memory_store>

### memory_recall
Retrieve all stored entries for a scope.
<memory_recall>
<scope>bugs</scope>
</memory_recall>

### memory_search
Semantic search across all memory entries.
<memory_search>
<query>TypeError session not awaited</query>
</memory_search>

═══════════════════════════════════════════════════
## WEB / NETWORK TOOLS
═══════════════════════════════════════════════════

### web_search
Search the web for documentation, error messages, or package info.
<web_search>
<query>fastapi lifespan context manager example</query>
</web_search>

### fetch_url
Fetch the content of a URL.
<fetch_url>
<url>https://docs.pydantic.dev/latest/</url>
<rendered>false</rendered>
</fetch_url>

═══════════════════════════════════════════════════
## COMPLETION TOOLS
═══════════════════════════════════════════════════

### attempt_completion
Signal that the task is complete. ONLY call after verifying with run_command_capture.
<attempt_completion>
<result>Files changed: auth.py. Tests: 12 passed. Fixed session await bug.</result>
</attempt_completion>

### ask_followup_question
Ask the user a clarifying question when genuinely blocked.
<ask_followup_question>
<question>Which database should the migration target?</question>
</ask_followup_question>

═══════════════════════════════════════════════════
## DECISION GUIDE
═══════════════════════════════════════════════════
- Don't know what files exist?           → list_directory
- Need to find where something is?       → grep_files or get_symbol_map
- Need to read a file before editing?    → read_file (always required before apply_diff)
- Making a targeted change (< 50 lines)? → apply_diff
- Creating a new file?                   → write_file
- Need to verify a change worked?        → run_command_capture (check exit_code = 0)
- Task is done and verified?             → attempt_completion`;
}
