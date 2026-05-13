import * as vscode from 'vscode';
import { Logger, LogLevel } from '../utils/Logger';
import { streamActResponse } from '../server/ProtocolHandler';
import { executeWriteFile, executeReadFile, executeCommand } from './ToolExecutor';
import { createLoopState, checkLoopLimits, recordToolCall, recordNoTool } from './LoopController';
import { memStore } from '../memory/SemanticMemory';

const log = new Logger('AgentEngine', LogLevel.INFO);

export const XML_TOOL_NAMES = [
  'write_to_file', 'read_file', 'execute_command', 'list_directory',
  'attempt_completion', 'ask_followup_question', 'search_files',
];

/**
 * Alias map: model may emit alternate tool names.
 * Maps FROM model output name TO canonical XML_TOOL_NAMES name.
 */
const TOOL_ALIAS: Record<string, string> = {
  write_file:          'write_to_file',
  run_shell:           'execute_command',
  run_command:         'execute_command',
  run_command_capture: 'execute_command',
  list_files:          'list_directory',
  grep_files:          'search_files',
};

/**
 * When model omits inner param tags, use the tool body text as this param.
 * e.g. <read_file>/path/to/file</read_file> → params.path = "/path/to/file"
 */
const PRIMARY_PARAM: Record<string, string> = {
  execute_command:     'command',
  run_shell:           'command',
  run_command_capture: 'command',
  read_file:           'path',
  write_to_file:       'content',
  list_directory:      'path',
  search_files:        'regex',
  fetch_url:           'url',
};

export interface ParsedTool {
  name: string;
  params: Record<string, string>;
  full: string;   // the verbatim text of the tool call (for logging)
  index: number;  // byte offset in the original text
}

function _resolveToolName(raw: string): string | null {
  const n = raw.replace(/-/g, '_');
  if (XML_TOOL_NAMES.includes(n)) return n;
  return TOOL_ALIAS[n] ?? null;
}

function _extractParams(body: string): Record<string, string> {
  const params: Record<string, string> = {};
  const re = /<(\w+)>([\s\S]*?)<\/\1>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) { params[m[1]] = m[2].trim(); }
  return params;
}

/**
 * Full multi-format XML tool parser — ported from extension.js with all
 * battle-tested fixes applied.
 *
 * Handles in priority order:
 *  1. Clean XML  <tool_name><param>val</param></tool_name>
 *  2. Gemma wrapper  <tool_name>write_to_file</tool_name><path>...</path>
 *  3. Qwen/Gemma2 call:name{json}  (with brace-depth walker + 3-stage JSON)
 *  4. Hybrid  call:name><params>...</params></name>
 *
 * Pre-processing strips <think> blocks and code fences on every input.
 */
export function parseXmlTool(text: string): ParsedTool | null {
  // Strip code fences — model may wrap tool call in ```xml ... ```
  const stripped = text.replace(/```(?:xml)?\s*([\s\S]*?)```/g, '$1');
  // Strip <think> blocks — reasoning traces must not interfere with parsing
  const clean = stripped.replace(/<think>[\s\S]*?<\/think>/g, '');

  // ── Pass 1: clean XML scan ─────────────────────────────────────────────
  for (const toolName of XML_TOOL_NAMES) {
    const openTag = `<${toolName}>`;
    const closeTag = `</${toolName}>`;
    const start = clean.indexOf(openTag);
    const end = clean.indexOf(closeTag);
    if (start < 0 || end < 0 || end < start) continue;
    const body = clean.slice(start + openTag.length, end);
    let params = _extractParams(body);
    if (Object.keys(params).length === 0 && body.trim()) {
      if (PRIMARY_PARAM[toolName]) params[PRIMARY_PARAM[toolName]] = body.trim();
    }
    const full = clean.slice(start, end + closeTag.length);
    const origIdx = text.indexOf(full);
    return { name: toolName, params, full, index: origIdx >= 0 ? origIdx : 0 };
  }

  // ── Pass 2: <tool_name>TOOLNAME</tool_name> wrapper (Gemma format) ──────
  const wrapMatch = clean.match(/<tool_name>([\s\S]*?)<\/tool_name>/);
  if (wrapMatch) {
    const innerName = _resolveToolName(wrapMatch[1].trim());
    if (innerName) {
      const afterWrapper = clean.slice(
        clean.indexOf('</tool_name>') + '</tool_name>'.length,
      );
      const params = _extractParams(afterWrapper);
      const origIdx = text.indexOf(wrapMatch[0]);
      return { name: innerName, params, full: wrapMatch[0], index: origIdx >= 0 ? origIdx : 0 };
    }
  }

  // ── Pass 3: call:name{json} format ────────────────────────────────────
  const callNameMatch = clean.match(/call:([-\w:]+)\s*\{/);
  if (callNameMatch) {
    const callStart = clean.indexOf(callNameMatch[0]);
    const braceStart = callStart + callNameMatch[0].length - 1; // points at {

    // Brace-depth walker — correctly handles nested objects / strings with braces
    let depth = 0, inStr = false, escaped = false, braceEnd = -1;
    for (let ci = braceStart; ci < clean.length; ci++) {
      const ch = clean[ci];
      if (escaped)        { escaped = false; continue; }
      if (ch === '\\' && inStr) { escaped = true;  continue; }
      if (ch === '"')     { inStr = !inStr;  continue; }
      if (inStr)          { continue; }
      if (ch === '{')     { depth++; }
      else if (ch === '}') { depth--; if (depth === 0) { braceEnd = ci; break; } }
    }

    const jsonBody = braceEnd >= 0
      ? clean.slice(braceStart, braceEnd + 1)
      : clean.slice(braceStart);

    const rawName = (callNameMatch[1].replace(/-/g, '_').split(':').pop() ?? '');
    const name = _resolveToolName(rawName);

    if (name) {
      let rawParams: Record<string, unknown> = {};

      // Stage 1: strict JSON
      try { rawParams = JSON.parse(jsonBody) as Record<string, unknown>; }
      catch {
        // Stage 2: normalize bare keys — {key:"val"} → {"key":"val"}
        try {
          const normalized = jsonBody.replace(/([{,])\s*(\w+)\s*:/g, '$1"$2":');
          rawParams = JSON.parse(normalized) as Record<string, unknown>;
        } catch {
          // Stage 3: regex KV extraction — last resort for heavily malformed JSON
          const kvRe = /["']?(\w+)["']?\s*:\s*"((?:[^"\\]|\\.)*)"/g;
          let km: RegExpExecArray | null;
          while ((km = kvRe.exec(jsonBody)) !== null) {
            rawParams[km[1]] = km[2]
              .replace(/\\n/g, '\n').replace(/\\r/g, '\r')
              .replace(/\\t/g, '\t').replace(/\\"/g, '"')
              .replace(/\\\\/g, '\\');
          }
        }
      }

      // Normalise all values to strings
      const params: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawParams)) { params[k] = String(v); }

      const origIdx = text.indexOf(callNameMatch[0]);
      return {
        name,
        params,
        full: callNameMatch[0] + jsonBody.slice(1),
        index: origIdx >= 0 ? origIdx : 0,
      };
    }
  }

  // ── Pass 4: call:name><params>...</params></name> hybrid ───────────────
  const callXmlMatch = clean.match(/call:([-\w]+)>([\s\S]*?)<\/\1>/);
  if (callXmlMatch) {
    const name = _resolveToolName(callXmlMatch[1]);
    if (name) {
      const body = callXmlMatch[2];
      let params = _extractParams(body);
      if (Object.keys(params).length === 0 && body.trim()) {
        if (PRIMARY_PARAM[name]) params[PRIMARY_PARAM[name]] = body.trim();
      }
      const origIdx = text.indexOf(callXmlMatch[0]);
      return { name, params, full: callXmlMatch[0], index: origIdx >= 0 ? origIdx : 0 };
    }
  }

  return null;
}

export async function runActLoop(
  task: string,
  outputChannel: vscode.OutputChannel,
  onToken: (t: string) => void,
  isAborted?: () => boolean,
): Promise<void> {
  const state = createLoopState();
  const msgs: Array<{ role: string; content: string }> = [
    { role: 'system', content: 'You are an expert coding agent. Use XML tool calls to complete tasks.' },
    { role: 'user', content: task },
  ];

  while (!state.done) {
    if (checkLoopLimits(state)) break;
    if (isAborted?.()) { log.info('runActLoop: aborted'); break; }

    let response: string;
    try {
      response = await streamActResponse(msgs, onToken, XML_TOOL_NAMES, isAborted);
    } catch (err) {
      log.error(`streamActResponse failed: ${err}`);
      outputChannel.appendLine(`\n❌ Stream error: ${err}`);
      break;
    }

    if (isAborted?.()) { log.info('runActLoop: aborted after stream'); break; }

    msgs.push({ role: 'assistant', content: response });

    const tool = parseXmlTool(response);
    if (!tool) {
      recordNoTool(state);
      log.warn(`No tool called (streak: ${state.noToolStreak})`);
      if (state.noToolStreak < 3) {
        msgs.push({ role: 'user', content: 'You did not call a tool. Call a tool to continue.' });
      }
      continue;
    }

    if (tool.name === 'attempt_completion') {
      state.done = true;
      state.reason = 'attempt_completion';
      await memStore('decisions', 'task_complete', tool.params['result'] ?? 'done');
      outputChannel.appendLine('\n✅ Task complete: ' + (tool.params['result'] ?? ''));
      break;
    }

    let result = '';
    let isWrite = false;

    if (tool.name === 'write_to_file') {
      isWrite = true;
      const r = await executeWriteFile(tool.params['path'] ?? '', tool.params['content'] ?? '');
      result = r.output;
    } else if (tool.name === 'read_file') {
      const r = await executeReadFile(tool.params['path'] ?? '');
      result = r.output;
    } else if (tool.name === 'execute_command') {
      const r = await executeCommand(tool.params['command'] ?? '', tool.params['cwd']);
      result = r.output;
    } else {
      result = `[tool ${tool.name} not yet implemented]`;
    }

    recordToolCall(state, isWrite);
    msgs.push({ role: 'user', content: `<tool_result>\n${result}\n</tool_result>` });
  }
}
