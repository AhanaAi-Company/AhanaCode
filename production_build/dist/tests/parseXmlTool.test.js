"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const AgentEngine_1 = require("../src/engine/AgentEngine");
// ── helpers ────────────────────────────────────────────────────────────────
function tool(input) { return (0, AgentEngine_1.parseXmlTool)(input); }
// ══════════════════════════════════════════════════════════════════════════
// NULL / no-match cases
// ══════════════════════════════════════════════════════════════════════════
describe('parseXmlTool — null cases', () => {
    it('returns null for plain text', () => expect(tool('Hello world')).toBeNull());
    it('returns null for empty string', () => expect(tool('')).toBeNull());
    it('returns null for unrecognised tag', () => expect(tool('<unknown_tool><path>x</path></unknown_tool>')).toBeNull());
    it('returns null when close tag absent', () => expect(tool('<write_to_file><path>foo</path>')).toBeNull());
});
// ══════════════════════════════════════════════════════════════════════════
// Pass 1 — clean XML
// ══════════════════════════════════════════════════════════════════════════
describe('parseXmlTool — clean XML', () => {
    it('parses write_to_file with path and content', () => {
        const r = tool('<write_to_file><path>src/a.ts</path><content>export const x = 1;</content></write_to_file>');
        expect(r?.name).toBe('write_to_file');
        expect(r?.params.path).toBe('src/a.ts');
        expect(r?.params.content).toBe('export const x = 1;');
    });
    it('parses read_file', () => {
        const r = tool('<read_file><path>README.md</path></read_file>');
        expect(r?.name).toBe('read_file');
        expect(r?.params.path).toBe('README.md');
    });
    it('parses execute_command with cwd param', () => {
        const r = tool('<execute_command><command>npm test</command><cwd>/tmp</cwd></execute_command>');
        expect(r?.name).toBe('execute_command');
        expect(r?.params.command).toBe('npm test');
        expect(r?.params.cwd).toBe('/tmp');
    });
    it('parses attempt_completion', () => {
        const r = tool('<attempt_completion><result>Done.</result></attempt_completion>');
        expect(r?.name).toBe('attempt_completion');
        expect(r?.params.result).toBe('Done.');
    });
    it('handles multiline content param', () => {
        const content = 'line1\nline2\nline3';
        const r = tool(`<write_to_file><path>out.txt</path><content>${content}</content></write_to_file>`);
        expect(r?.params.content).toBe(content);
    });
    it('trims param values', () => {
        const r = tool('<read_file><path>  spaces.txt  </path></read_file>');
        expect(r?.params.path).toBe('spaces.txt');
    });
    it('uses body text as primary param when no inner tags', () => {
        const r = tool('<read_file>/absolute/path.ts</read_file>');
        expect(r?.name).toBe('read_file');
        expect(r?.params.path).toBe('/absolute/path.ts');
    });
    it('ignores preamble text before tool tag', () => {
        const r = tool('Sure, I will do that.\n<read_file><path>a.ts</path></read_file>');
        expect(r?.name).toBe('read_file');
        expect(r?.params.path).toBe('a.ts');
    });
    it('returns first matching tool by XML_TOOL_NAMES order', () => {
        const r = tool('<write_to_file><path>a.ts</path><content>x</content></write_to_file>\n<read_file><path>b.ts</path></read_file>');
        expect(r?.name).toBe('write_to_file');
    });
    it('populates full and index fields', () => {
        const text = 'Before\n<read_file><path>f.ts</path></read_file>';
        const r = tool(text);
        expect(r?.full).toContain('<read_file>');
        expect(r?.index).toBeGreaterThan(0);
    });
});
// ══════════════════════════════════════════════════════════════════════════
// Pre-processing: <think> stripping + code fences
// ══════════════════════════════════════════════════════════════════════════
describe('parseXmlTool — pre-processing', () => {
    it('strips <think> block before parsing', () => {
        const r = tool('<think>I should read the file first.</think>\n<read_file><path>a.ts</path></read_file>');
        expect(r?.name).toBe('read_file');
        expect(r?.params.path).toBe('a.ts');
    });
    it('strips multiline <think> block', () => {
        const r = tool('<think>\nReasoning...\nMore reasoning.\n</think>\n<execute_command><command>ls</command></execute_command>');
        expect(r?.name).toBe('execute_command');
        expect(r?.params.command).toBe('ls');
    });
    it('strips ```xml code fence', () => {
        const r = tool('```xml\n<read_file><path>b.ts</path></read_file>\n```');
        expect(r?.name).toBe('read_file');
    });
    it('strips plain ``` code fence', () => {
        const r = tool('```\n<read_file><path>c.ts</path></read_file>\n```');
        expect(r?.name).toBe('read_file');
    });
    it('handles think + code fence combined', () => {
        const r = tool('<think>plan</think>\n```xml\n<read_file><path>d.ts</path></read_file>\n```');
        expect(r?.name).toBe('read_file');
        expect(r?.params.path).toBe('d.ts');
    });
});
// ══════════════════════════════════════════════════════════════════════════
// Pass 2 — <tool_name> wrapper (Gemma format)
// ══════════════════════════════════════════════════════════════════════════
describe('parseXmlTool — tool_name wrapper', () => {
    it('parses Gemma <tool_name> wrapper format', () => {
        const r = tool('<tool_name>read_file</tool_name><path>src/app.ts</path>');
        expect(r?.name).toBe('read_file');
        expect(r?.params.path).toBe('src/app.ts');
    });
    it('resolves alias in tool_name wrapper', () => {
        const r = tool('<tool_name>write_file</tool_name><path>a.ts</path><content>hello</content>');
        expect(r?.name).toBe('write_to_file');
    });
    it('returns null for unknown tool in wrapper', () => {
        // tool_name wrapper with unrecognised name should fall through all passes
        const r = tool('<tool_name>nonexistent_tool</tool_name><path>a.ts</path>');
        expect(r).toBeNull();
    });
});
// ══════════════════════════════════════════════════════════════════════════
// Pass 3 — call:name{json} format
// ══════════════════════════════════════════════════════════════════════════
describe('parseXmlTool — call:name{json}', () => {
    it('parses strict JSON payload', () => {
        const r = tool('call:read_file{"path":"src/main.ts"}');
        expect(r?.name).toBe('read_file');
        expect(r?.params.path).toBe('src/main.ts');
    });
    it('parses bare-key JSON (Stage 2 normalisation)', () => {
        const r = tool('call:execute_command{command:"npm install"}');
        expect(r?.name).toBe('execute_command');
        expect(r?.params.command).toBe('npm install');
    });
    it('handles space before { (the session fix)', () => {
        const r = tool('call:read_file {"path":"a.ts"}');
        expect(r?.name).toBe('read_file');
        expect(r?.params.path).toBe('a.ts');
    });
    it('parses multiline JSON payload', () => {
        const r = tool('call:write_to_file{\n  "path": "out.ts",\n  "content": "export default 42;"\n}');
        expect(r?.name).toBe('write_to_file');
        expect(r?.params.path).toBe('out.ts');
        expect(r?.params.content).toBe('export default 42;');
    });
    it('handles content with braces via brace-depth walker', () => {
        const r = tool('call:write_to_file{"path":"a.ts","content":"const obj = { x: 1, y: { z: 2 } };"}');
        expect(r?.name).toBe('write_to_file');
        expect(r?.params.content).toBe('const obj = { x: 1, y: { z: 2 } };');
    });
    it('falls back to Stage 3 regex for heavily malformed JSON', () => {
        // Missing outer braces closing — regex KV fallback
        const r = tool('call:read_file{"path":"src/utils.ts"');
        expect(r?.name).toBe('read_file');
        expect(r?.params.path).toBe('src/utils.ts');
    });
    it('resolves alias name in call: format', () => {
        const r = tool('call:write_file{"path":"f.ts","content":"hello"}');
        expect(r?.name).toBe('write_to_file');
    });
    it('returns null for unrecognised name in call: format', () => {
        const r = tool('call:unknown_tool{"arg":"value"}');
        expect(r).toBeNull();
    });
    it('normalises all values to strings', () => {
        const r = tool('call:execute_command{"command":"ls","timeout":5000}');
        expect(typeof r?.params.timeout).toBe('string');
        expect(r?.params.timeout).toBe('5000');
    });
});
// ══════════════════════════════════════════════════════════════════════════
// Pass 4 — call:name><params> hybrid
// ══════════════════════════════════════════════════════════════════════════
describe('parseXmlTool — call:name><params> hybrid', () => {
    it('parses hybrid format', () => {
        const r = tool('call:read_file>\n<path>backend/app.py</path>\n</read_file>');
        expect(r?.name).toBe('read_file');
        expect(r?.params.path).toBe('backend/app.py');
    });
    it('resolves alias in hybrid format', () => {
        const r = tool('call:list_files>\n<path>/src</path>\n</list_files>');
        expect(r?.name).toBe('list_directory');
        expect(r?.params.path).toBe('/src');
    });
});
