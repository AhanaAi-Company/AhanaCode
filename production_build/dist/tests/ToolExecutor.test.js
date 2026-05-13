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
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const ToolExecutor_1 = require("../src/engine/ToolExecutor");
// vscode is mocked via tests/__mocks__/vscode.ts → workspace root = /tmp
describe('executeWriteFile', () => {
    const target = path.join('/tmp', 'toolexec-test-write.txt');
    afterEach(() => { try {
        fs.unlinkSync(target);
    }
    catch { /**/ } });
    it('writes a file within the workspace root', async () => {
        const r = await (0, ToolExecutor_1.executeWriteFile)('toolexec-test-write.txt', 'hello world');
        expect(r.success).toBe(true);
        expect(fs.readFileSync(target, 'utf8')).toBe('hello world');
    });
    it('returns success=false for empty filePath', async () => {
        const r = await (0, ToolExecutor_1.executeWriteFile)('', 'content');
        expect(r.success).toBe(false);
        expect(r.output).toMatch(/filePath is required/);
    });
    it('rejects path traversal attempt (../../etc/passwd)', async () => {
        const r = await (0, ToolExecutor_1.executeWriteFile)('../../etc/passwd', 'bad');
        expect(r.success).toBe(false);
        expect(r.output).toMatch(/path traversal/i);
    });
    it('rejects path traversal via absolute path outside workspace', async () => {
        const r = await (0, ToolExecutor_1.executeWriteFile)('/etc/passwd', 'bad');
        expect(r.success).toBe(false);
        expect(r.output).toMatch(/path traversal/i);
    });
    it('rejects content containing embedded call: syntax (corruption guard)', async () => {
        const r = await (0, ToolExecutor_1.executeWriteFile)('toolexec-test-write.txt', 'good line\ncall:read_file{"path":"x"}\nmore');
        expect(r.success).toBe(false);
        expect(r.output).toMatch(/REJECTED/);
        expect(r.output).toMatch(/call:/i);
    });
    it('allows content with "call:" not at start of line', async () => {
        const safeContent = 'const x = "call:something()"; // not at line start';
        const r = await (0, ToolExecutor_1.executeWriteFile)('toolexec-test-write.txt', safeContent);
        expect(r.success).toBe(true);
    });
    it('reports byte count in success output', async () => {
        const r = await (0, ToolExecutor_1.executeWriteFile)('toolexec-test-write.txt', 'abc');
        expect(r.output).toMatch(/3 bytes/);
    });
});
describe('executeReadFile', () => {
    const target = path.join('/tmp', 'toolexec-test-read.txt');
    beforeEach(() => { fs.writeFileSync(target, 'file content here', 'utf8'); });
    afterEach(() => { try {
        fs.unlinkSync(target);
    }
    catch { /**/ } });
    it('reads a file within the workspace root', async () => {
        const r = await (0, ToolExecutor_1.executeReadFile)('toolexec-test-read.txt');
        expect(r.success).toBe(true);
        expect(r.output).toBe('file content here');
    });
    it('returns success=false for empty filePath', async () => {
        const r = await (0, ToolExecutor_1.executeReadFile)('');
        expect(r.success).toBe(false);
    });
    it('rejects path traversal attempt', async () => {
        const r = await (0, ToolExecutor_1.executeReadFile)('../../etc/hosts');
        expect(r.success).toBe(false);
        expect(r.output).toMatch(/path traversal/i);
    });
    it('returns error for non-existent file', async () => {
        const r = await (0, ToolExecutor_1.executeReadFile)('does-not-exist.txt');
        expect(r.success).toBe(false);
        expect(r.output).toMatch(/Error reading/);
    });
});
describe('executeCommand', () => {
    it('runs a simple command and returns stdout', async () => {
        const r = await (0, ToolExecutor_1.executeCommand)('echo hello');
        expect(r.success).toBe(true);
        expect(r.output.trim()).toBe('hello');
    });
    it('returns success=false for empty command', async () => {
        const r = await (0, ToolExecutor_1.executeCommand)('');
        expect(r.success).toBe(false);
        expect(r.output).toMatch(/command is required/);
    });
    it('returns success=false when command fails', async () => {
        const r = await (0, ToolExecutor_1.executeCommand)('false'); // always exits 1
        expect(r.success).toBe(false);
    });
    it('captures stderr in output on failure', async () => {
        const r = await (0, ToolExecutor_1.executeCommand)('ls /nonexistent-path-xyz');
        expect(r.success).toBe(false);
        expect(r.output.length).toBeGreaterThan(0);
    });
    it('returns success=true for whitespace-only command', async () => {
        const r = await (0, ToolExecutor_1.executeCommand)('   ');
        expect(r.success).toBe(false);
        expect(r.output).toMatch(/command is required/);
    });
});
// ══════════════════════════════════════════════════════════════════════════
// executeListDirectory
// ══════════════════════════════════════════════════════════════════════════
const ToolExecutor_2 = require("../src/engine/ToolExecutor");
describe('executeListDirectory', () => {
    it('lists files in /tmp', () => {
        const r = (0, ToolExecutor_2.executeListDirectory)('/tmp');
        expect(r.success).toBe(true);
        expect(r.output.length).toBeGreaterThan(0);
    });
    it('rejects path traversal', () => {
        const r = (0, ToolExecutor_2.executeListDirectory)('../../etc');
        expect(r.success).toBe(false);
        expect(r.output).toMatch(/path traversal/i);
    });
});
// ══════════════════════════════════════════════════════════════════════════
// executeApplyDiff
// ══════════════════════════════════════════════════════════════════════════
describe('executeApplyDiff', () => {
    const file = path.join('/tmp', 'applytest.txt');
    beforeEach(() => fs.writeFileSync(file, 'hello world\nfoo bar\n', 'utf8'));
    afterEach(() => { try {
        fs.unlinkSync(file);
    }
    catch { /**/ } });
    it('applies a single-hunk diff', () => {
        const r = (0, ToolExecutor_2.executeApplyDiff)({ path: 'applytest.txt', old_str: 'hello world', new_str: 'goodbye world' });
        expect(r.success).toBe(true);
        expect(fs.readFileSync(file, 'utf8')).toContain('goodbye world');
    });
    it('returns error when old_str not found', () => {
        const r = (0, ToolExecutor_2.executeApplyDiff)({ path: 'applytest.txt', old_str: 'nonexistent string', new_str: 'x' });
        expect(r.success).toBe(false);
        expect(r.output).toMatch(/old_str not found/);
    });
    it('returns error when old_str appears more than once', () => {
        fs.writeFileSync(file, 'ab\nab\ncd\n', 'utf8');
        const r = (0, ToolExecutor_2.executeApplyDiff)({ path: 'applytest.txt', old_str: 'ab', new_str: 'xy' });
        expect(r.success).toBe(false);
        expect(r.output).toMatch(/appears \d+ times/);
    });
    it('rejects missing path param', () => {
        const r = (0, ToolExecutor_2.executeApplyDiff)({ path: '', old_str: 'x', new_str: 'y' });
        expect(r.success).toBe(false);
    });
    it('applies multi-hunk diff', () => {
        const r = (0, ToolExecutor_2.executeApplyDiff)({
            path: 'applytest.txt',
            _hunks: [
                { old_str: 'hello world', new_str: 'hi world' },
                { old_str: 'foo bar', new_str: 'baz qux' },
            ],
        });
        expect(r.success).toBe(true);
        const out = fs.readFileSync(file, 'utf8');
        expect(out).toContain('hi world');
        expect(out).toContain('baz qux');
    });
});
// ══════════════════════════════════════════════════════════════════════════
// executeGrepFiles
// ══════════════════════════════════════════════════════════════════════════
describe('executeGrepFiles', () => {
    let grepDir;
    beforeEach(() => {
        grepDir = fs.mkdtempSync(path.join('/tmp', 'greptest-'));
        fs.writeFileSync(path.join(grepDir, 'hello.txt'), 'hello grep world\n');
        fs.writeFileSync(path.join(grepDir, 'other.txt'), 'unrelated content\n');
    });
    afterEach(() => fs.rmSync(grepDir, { recursive: true }));
    it('finds matches in a known directory', () => {
        const r = (0, ToolExecutor_2.executeGrepFiles)('hello grep world', grepDir);
        expect(r.success).toBe(true);
        expect(r.output).toContain('hello');
    });
    it('returns no-match message when pattern not found', () => {
        const r = (0, ToolExecutor_2.executeGrepFiles)('xzqwerty_unlikely_pattern_12345', grepDir);
        expect(r.success).toBe(true);
        expect(r.output).toMatch(/No matches found/i);
    });
    it('returns error when pattern is empty', () => {
        const r = (0, ToolExecutor_2.executeGrepFiles)('', grepDir);
        expect(r.success).toBe(false);
        expect(r.output).toMatch(/pattern.*required/i);
    });
});
// ══════════════════════════════════════════════════════════════════════════
// executeGetSymbolMap
// ══════════════════════════════════════════════════════════════════════════
describe('executeGetSymbolMap', () => {
    const file = path.join('/tmp', 'symbols_test.ts');
    beforeEach(() => {
        fs.writeFileSync(file, [
            'export class MyClass {',
            '  async doSomething() {',
            '    return 42;',
            '  }',
            '}',
            'function helperFn() { return 1; }',
            'const arrowFn = () => 2;',
        ].join('\n'), 'utf8');
    });
    afterEach(() => { try {
        fs.unlinkSync(file);
    }
    catch { /**/ } });
    it('extracts class and function symbols from a TS file', () => {
        const r = (0, ToolExecutor_2.executeGetSymbolMap)('symbols_test.ts', 'typescript');
        expect(r.success).toBe(true);
        expect(r.output).toContain('MyClass');
        expect(r.output).toContain('helperFn');
    });
    it('returns error for path traversal', () => {
        const r = (0, ToolExecutor_2.executeGetSymbolMap)('../../etc/passwd');
        expect(r.success).toBe(false);
        expect(r.output).toMatch(/path traversal/i);
    });
});
