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
const ContextBuilder_1 = require("../src/engine/ContextBuilder");
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const os = __importStar(require("os"));
// ══════════════════════════════════════════════════════════════════════════
// pruneHistory
// ══════════════════════════════════════════════════════════════════════════
describe('pruneHistory', () => {
    const make = (n) => Array.from({ length: n }, (_, i) => ({ role: 'user', content: `msg${i}` }));
    it('returns history unchanged when <= 20 messages', () => {
        const h = make(10);
        expect((0, ContextBuilder_1.pruneHistory)(h)).toBe(h); // same reference
    });
    it('returns exactly 20 messages when history is exactly 20', () => {
        const h = make(20);
        expect((0, ContextBuilder_1.pruneHistory)(h)).toBe(h);
    });
    it('always keeps the last 20 verbatim when over 20', () => {
        const h = make(30);
        const pruned = (0, ContextBuilder_1.pruneHistory)(h);
        expect(pruned.length).toBe(30); // all 30 returned (no budget breach yet)
        // Last 20 are verbatim (same content, not compressed)
        for (let i = pruned.length - 20; i < pruned.length; i++) {
            expect(pruned[i].content).toBe(h[i + (30 - pruned.length)].content);
        }
    });
    it('compresses old messages that exceed maxChars', () => {
        const big = Array.from({ length: 30 }, (_, i) => ({
            role: 'user',
            content: 'x'.repeat(5000), // 150_000 chars total
        }));
        const pruned = (0, ContextBuilder_1.pruneHistory)(big, 80000);
        // Some messages must have been dropped (budget exceeded)
        expect(pruned.length).toBeLessThan(30);
    });
    it('compresses old messages over 300 chars to 200+suffix', () => {
        const old = { role: 'user', content: 'a'.repeat(1000) };
        const history = [old, ...Array.from({ length: 20 }, () => ({ role: 'user', content: 'short' }))];
        const pruned = (0, ContextBuilder_1.pruneHistory)(history, 80000);
        const first = pruned.find(m => m.content.includes('[800 chars pruned]'));
        expect(first).toBeDefined();
    });
});
// ══════════════════════════════════════════════════════════════════════════
// getWorkspaceTree
// ══════════════════════════════════════════════════════════════════════════
describe('getWorkspaceTree', () => {
    let tmpDir;
    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tree-test-'));
        fs.mkdirSync(path.join(tmpDir, 'src'));
        fs.writeFileSync(path.join(tmpDir, 'src', 'app.ts'), '');
        fs.writeFileSync(path.join(tmpDir, 'README.md'), '');
        fs.mkdirSync(path.join(tmpDir, 'node_modules')); // should be skipped
        fs.writeFileSync(path.join(tmpDir, 'node_modules', 'pkg.js'), '');
    });
    afterEach(() => fs.rmSync(tmpDir, { recursive: true }));
    it('includes source files and dirs', () => {
        const tree = (0, ContextBuilder_1.getWorkspaceTree)(tmpDir);
        expect(tree).toContain('src/');
        expect(tree).toContain('app.ts');
        expect(tree).toContain('README.md');
    });
    it('skips node_modules', () => {
        const tree = (0, ContextBuilder_1.getWorkspaceTree)(tmpDir);
        expect(tree).not.toContain('node_modules');
        expect(tree).not.toContain('pkg.js');
    });
    it('starts with the root dir name', () => {
        const tree = (0, ContextBuilder_1.getWorkspaceTree)(tmpDir);
        expect(tree.split('\n')[0]).toMatch(/\/$/);
    });
});
// ══════════════════════════════════════════════════════════════════════════
// classifyIntent
// ══════════════════════════════════════════════════════════════════════════
describe('classifyIntent', () => {
    // Conversational
    it('classifies "how do I fix this?" as conversational', () => expect((0, ContextBuilder_1.classifyIntent)('how do I fix this?')).toBe('conversational'));
    it('classifies "can you explain closures?" as conversational', () => expect((0, ContextBuilder_1.classifyIntent)('can you explain closures?')).toBe('conversational'));
    it('classifies "what is the best way to structure this?" as conversational', () => expect((0, ContextBuilder_1.classifyIntent)("what's the best way to structure this?")).toBe('conversational'));
    // Lookup
    it('classifies "what does the LoginHandler class do?" as lookup', () => expect((0, ContextBuilder_1.classifyIntent)('what does the LoginHandler class do?')).toBe('lookup'));
    it('classifies "where is the auth function defined?" as lookup', () => expect((0, ContextBuilder_1.classifyIntent)('where is the auth function defined?')).toBe('lookup'));
    it('classifies "explain app.ts to me" as lookup', () => expect((0, ContextBuilder_1.classifyIntent)('explain app.ts to me')).toBe('lookup'));
    it('classifies "show me the error handler" as lookup', () => expect((0, ContextBuilder_1.classifyIntent)('show me the error handler')).toBe('lookup'));
    it('classifies "what does the parseXmlTool function do?" as lookup', () => expect((0, ContextBuilder_1.classifyIntent)('what does the parseXmlTool function do?')).toBe('lookup'));
    // Agentic
    it('classifies "fix the login bug" as agentic', () => expect((0, ContextBuilder_1.classifyIntent)('fix the login bug')).toBe('agentic'));
    it('classifies "add rate limiting" as agentic', () => expect((0, ContextBuilder_1.classifyIntent)('add rate limiting')).toBe('agentic'));
    it('classifies "refactor the auth module" as agentic', () => expect((0, ContextBuilder_1.classifyIntent)('refactor the auth module')).toBe('agentic'));
    it('classifies "rewrite this in TypeScript" as agentic', () => expect((0, ContextBuilder_1.classifyIntent)('rewrite this in TypeScript')).toBe('agentic'));
    it('classifies "implement JWT authentication" as agentic', () => expect((0, ContextBuilder_1.classifyIntent)('implement JWT authentication')).toBe('agentic'));
});
// ══════════════════════════════════════════════════════════════════════════
// detectFramework
// ══════════════════════════════════════════════════════════════════════════
describe('detectFramework', () => {
    let tmpDir;
    beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw-test-')); });
    afterEach(() => fs.rmSync(tmpDir, { recursive: true }));
    it('detects Rust from Cargo.toml', () => {
        fs.writeFileSync(path.join(tmpDir, 'Cargo.toml'), '');
        expect((0, ContextBuilder_1.detectFramework)(tmpDir)).toBe('Rust');
    });
    it('detects Go from go.mod', () => {
        fs.writeFileSync(path.join(tmpDir, 'go.mod'), '');
        expect((0, ContextBuilder_1.detectFramework)(tmpDir)).toBe('Go');
    });
    it('detects TypeScript/Node from tsconfig.json + package.json', () => {
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"dependencies":{}}');
        fs.writeFileSync(path.join(tmpDir, 'tsconfig.json'), '{}');
        expect((0, ContextBuilder_1.detectFramework)(tmpDir)).toBe('TypeScript/Node');
    });
    it('detects Python/FastAPI from requirements.txt', () => {
        fs.writeFileSync(path.join(tmpDir, 'requirements.txt'), 'fastapi>=0.100\n');
        expect((0, ContextBuilder_1.detectFramework)(tmpDir)).toBe('Python/FastAPI');
    });
    it('returns empty string for unknown project', () => {
        expect((0, ContextBuilder_1.detectFramework)(tmpDir)).toBe('');
    });
});
// ══════════════════════════════════════════════════════════════════════════
// getFrameworkHints
// ══════════════════════════════════════════════════════════════════════════
describe('getFrameworkHints', () => {
    it('returns non-empty hint for Rust', () => expect((0, ContextBuilder_1.getFrameworkHints)('Rust').length).toBeGreaterThan(0));
    it('returns non-empty hint for TypeScript/React', () => expect((0, ContextBuilder_1.getFrameworkHints)('TypeScript/React').length).toBeGreaterThan(0));
    it('returns empty string for unknown framework', () => expect((0, ContextBuilder_1.getFrameworkHints)('COBOL')).toBe(''));
});
// ══════════════════════════════════════════════════════════════════════════
// buildActSystemPrompt / buildChatSystemPrompt structure tests
// ══════════════════════════════════════════════════════════════════════════
describe('buildActSystemPrompt', () => {
    it('includes workspace and prime directive', () => {
        const p = (0, ContextBuilder_1.buildActSystemPrompt)('/ws', '', 'tools');
        expect(p).toContain('/ws');
        expect(p).toContain('PRIME DIRECTIVE');
        expect(p).toContain('attempt_completion');
    });
    it('includes task summary when provided', () => {
        const p = (0, ContextBuilder_1.buildActSystemPrompt)('/ws', '', 'tools', 'Fix the auth bug');
        expect(p).toContain('Fix the auth bug');
    });
    it('includes workspace tree when provided', () => {
        const p = (0, ContextBuilder_1.buildActSystemPrompt)('/ws', '', 'tools', undefined, 'ws/\n└── src/');
        expect(p).toContain('ws/');
    });
    it('includes memory when provided', () => {
        const p = (0, ContextBuilder_1.buildActSystemPrompt)('/ws', 'past memory here', 'tools');
        expect(p).toContain('past memory here');
    });
});
describe('buildChatSystemPrompt', () => {
    it('includes workspace in prompt', () => {
        const p = (0, ContextBuilder_1.buildChatSystemPrompt)('/ws', '');
        expect(p).toContain('/ws');
    });
    it('includes active editor context when provided', () => {
        const p = (0, ContextBuilder_1.buildChatSystemPrompt)('/ws', '', 'src/app.ts:10: const x = 1;');
        expect(p).toContain('ACTIVE EDITOR');
        expect(p).toContain('src/app.ts');
    });
});
const ContextBuilder_2 = require("../src/engine/ContextBuilder");
describe('buildAgentSystemPrompt', () => {
    it('uses generic role when agentContent is empty', () => {
        const p = (0, ContextBuilder_2.buildAgentSystemPrompt)('', 'worker', '/ws', '', 'tools');
        expect(p).toContain('specialized autonomous worker');
        expect(p).toContain('/ws');
        expect(p).toContain('attempt_completion');
    });
    it('uses custom agentContent when provided', () => {
        const p = (0, ContextBuilder_2.buildAgentSystemPrompt)('You are a Rust expert.', 'rustbot', '/ws', '', 'tools');
        expect(p).toContain('You are a Rust expert.');
        expect(p).not.toContain('specialized autonomous worker');
    });
    it('includes workspace tree block when rootTree is provided', () => {
        const p = (0, ContextBuilder_2.buildAgentSystemPrompt)('', 'worker', '/ws', '', 'tools', 'ws/\n└── src/');
        expect(p).toContain('WORKSPACE STRUCTURE');
        expect(p).toContain('ws/');
    });
    it('includes memory context when provided', () => {
        const p = (0, ContextBuilder_2.buildAgentSystemPrompt)('', 'worker', '/ws', 'learned: use apply_diff', 'tools');
        expect(p).toContain('learned: use apply_diff');
    });
    it('includes toolDesc in prompt', () => {
        const p = (0, ContextBuilder_2.buildAgentSystemPrompt)('', 'worker', '/ws', '', 'TOOL_DESC_MARKER');
        expect(p).toContain('TOOL_DESC_MARKER');
    });
});
