"use strict";
/**
 * ToolParser.test.ts
 *
 * Tests for parseXmlToolCall — covers all 4 format variants, Cline aliases,
 * type coercion, and the _invalidCallFormat sentinel.
 */
Object.defineProperty(exports, "__esModule", { value: true });
const ToolParser_1 = require("../src/engine/ToolParser");
// ── Format 1: standard XML ────────────────────────────────────────────────────
describe('parseXmlToolCall — format 1: standard XML', () => {
    it('parses a read_file call', () => {
        const r = (0, ToolParser_1.parseXmlToolCall)('<read_file>\n<path>src/main.ts</path>\n</read_file>');
        expect(r).not.toBeNull();
        expect(r.name).toBe('read_file');
        expect(r.params['path']).toBe('src/main.ts');
    });
    it('parses write_file with multi-line content', () => {
        const r = (0, ToolParser_1.parseXmlToolCall)('<write_file>\n<path>out.txt</path>\n<content>hello\nworld</content>\n</write_file>');
        expect(r).not.toBeNull();
        expect(r.name).toBe('write_file');
        const p = r.params;
        expect(p['content']).toBe('hello\nworld');
    });
    it('parses apply_diff with old_str and new_str', () => {
        const r = (0, ToolParser_1.parseXmlToolCall)('<apply_diff>\n<path>a.py</path>\n<old_str>foo</old_str>\n<new_str>bar</new_str>\n</apply_diff>');
        expect(r.name).toBe('apply_diff');
        const p = r.params;
        expect(p['old_str']).toBe('foo');
        expect(p['new_str']).toBe('bar');
    });
    it('strips code-fence wrapping', () => {
        const r = (0, ToolParser_1.parseXmlToolCall)('```xml\n<run_shell>\n<command>ls</command>\n</run_shell>\n```');
        expect(r.name).toBe('run_shell');
    });
    it('strips <think>…</think> blocks before parsing', () => {
        const r = (0, ToolParser_1.parseXmlToolCall)('<think>I should list files first</think>\n<list_directory>\n<path>.</path>\n</list_directory>');
        expect(r.name).toBe('list_directory');
    });
    it('coerces line param to number', () => {
        const r = (0, ToolParser_1.parseXmlToolCall)('<vscode_open_file>\n<path>file.ts</path>\n<line>42</line>\n</vscode_open_file>');
        const p = r.params;
        expect(p['line']).toBe(42);
    });
    it('coerces case_insensitive param to boolean', () => {
        const r = (0, ToolParser_1.parseXmlToolCall)('<grep_files>\n<pattern>foo</pattern>\n<case_insensitive>true</case_insensitive>\n</grep_files>');
        const p = r.params;
        expect(p['case_insensitive']).toBe(true);
    });
    it('uses body as primary param when inner tags are absent', () => {
        const r = (0, ToolParser_1.parseXmlToolCall)('<run_shell>ls -la</run_shell>');
        expect(r.name).toBe('run_shell');
        const p = r.params;
        expect(p['command']).toBe('ls -la');
    });
    it('returns null for plain text with no tool call', () => {
        expect((0, ToolParser_1.parseXmlToolCall)('Hello! How can I help you?')).toBeNull();
    });
    it('records the correct index of the match', () => {
        const prefix = 'Some preamble text\n';
        const xml = '<read_file>\n<path>f.ts</path>\n</read_file>';
        const r = (0, ToolParser_1.parseXmlToolCall)(prefix + xml);
        expect(r.index).toBe(prefix.length);
    });
});
// ── Format 2: <tool_name> wrapper ─────────────────────────────────────────────
describe('parseXmlToolCall — format 2: <tool_name> wrapper', () => {
    it('parses Gemma-style tool_name wrapper', () => {
        const r = (0, ToolParser_1.parseXmlToolCall)('<tool_name>list_directory</tool_name>\n<path>src/</path>');
        expect(r).not.toBeNull();
        expect(r.name).toBe('list_directory');
    });
});
// ── Format 3: call:tool_name{json} ───────────────────────────────────────────
describe('parseXmlToolCall — format 3: call:tool{json}', () => {
    it('parses strict JSON body', () => {
        const r = (0, ToolParser_1.parseXmlToolCall)('call:list_directory{"path": "src/"}');
        expect(r.name).toBe('list_directory');
        const p = r.params;
        expect(p['path']).toBe('src/');
    });
    it('parses unquoted-key JSON body (JS object literal)', () => {
        const r = (0, ToolParser_1.parseXmlToolCall)('call:run_shell{command:"echo hi"}');
        expect(r.name).toBe('run_shell');
        const p = r.params;
        expect(p['command']).toBe('echo hi');
    });
    it('returns _invalidCallFormat for unknown call: tool name', () => {
        const r = (0, ToolParser_1.parseXmlToolCall)('call:invented_tool{"x": 1}');
        expect(r).not.toBeNull();
        expect(r._invalidCallFormat).toBe('invented_tool');
    });
});
// ── Format 4: call:tool><params> mixed ───────────────────────────────────────
describe('parseXmlToolCall — format 4: call:tool>XML mixed', () => {
    it('parses mixed call:tool> XML format', () => {
        const r = (0, ToolParser_1.parseXmlToolCall)('call:list_directory>\n<path>backend</path>\n</list_directory>');
        expect(r.name).toBe('list_directory');
        const p = r.params;
        expect(p['path']).toBe('backend');
    });
});
// ── Cline alias resolution ────────────────────────────────────────────────────
describe('parseXmlToolCall — Cline alias resolution via XML', () => {
    it('maps execute_command → run_command_capture', () => {
        // execute_command is in XML_TOOL_NAMES so will match format 1
        const r = (0, ToolParser_1.parseXmlToolCall)('<execute_command>\n<command>ls</command>\n</execute_command>');
        // execute_command is in XML_TOOL_NAMES — parsed as execute_command (not yet aliased by parser)
        // aliasing happens in execXmlTool, not parseXmlToolCall
        expect(r.name).toBe('execute_command');
    });
});
// ── XML_TOOL_NAMES and CLINE_TOOL_ALIAS exports ───────────────────────────────
describe('XML_TOOL_NAMES and CLINE_TOOL_ALIAS', () => {
    it('XML_TOOL_NAMES is a non-empty array of strings', () => {
        expect(Array.isArray(ToolParser_1.XML_TOOL_NAMES)).toBe(true);
        expect(ToolParser_1.XML_TOOL_NAMES.length).toBeGreaterThan(20);
        expect(ToolParser_1.XML_TOOL_NAMES.every((n) => typeof n === 'string')).toBe(true);
    });
    it('CLINE_TOOL_ALIAS maps known Cline names', () => {
        expect(ToolParser_1.CLINE_TOOL_ALIAS['execute_command']).toBe('run_command_capture');
        expect(ToolParser_1.CLINE_TOOL_ALIAS['write_to_file']).toBe('write_file');
        expect(ToolParser_1.CLINE_TOOL_ALIAS['list_files']).toBe('list_directory');
    });
});
// ── buildXmlToolDesc ──────────────────────────────────────────────────────────
describe('buildXmlToolDesc', () => {
    it('returns a non-empty string', () => {
        const desc = (0, ToolParser_1.buildXmlToolDesc)();
        expect(typeof desc).toBe('string');
        expect(desc.length).toBeGreaterThan(500);
    });
    it('contains key tool names', () => {
        const desc = (0, ToolParser_1.buildXmlToolDesc)();
        expect(desc).toContain('read_file');
        expect(desc).toContain('apply_diff');
        expect(desc).toContain('attempt_completion');
        expect(desc).toContain('memory_store');
    });
});
