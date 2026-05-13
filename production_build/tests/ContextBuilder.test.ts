import {
  pruneHistory, getWorkspaceTree, getGitContext,
  detectFramework, getFrameworkHints, classifyIntent,
  buildChatSystemPrompt, buildPlanSystemPrompt,
  buildLookupSystemPrompt, buildActSystemPrompt,
  ChatMessage,
} from '../src/engine/ContextBuilder';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

// ══════════════════════════════════════════════════════════════════════════
// pruneHistory
// ══════════════════════════════════════════════════════════════════════════
describe('pruneHistory', () => {
  const make = (n: number): ChatMessage[] =>
    Array.from({ length: n }, (_, i) => ({ role: 'user' as const, content: `msg${i}` }));

  it('returns history unchanged when <= 20 messages', () => {
    const h = make(10);
    expect(pruneHistory(h)).toBe(h); // same reference
  });

  it('returns exactly 20 messages when history is exactly 20', () => {
    const h = make(20);
    expect(pruneHistory(h)).toBe(h);
  });

  it('always keeps the last 20 verbatim when over 20', () => {
    const h = make(30);
    const pruned = pruneHistory(h);
    expect(pruned.length).toBe(30); // all 30 returned (no budget breach yet)
    // Last 20 are verbatim (same content, not compressed)
    for (let i = pruned.length - 20; i < pruned.length; i++) {
      expect(pruned[i].content).toBe(h[i + (30 - pruned.length)].content);
    }
  });

  it('compresses old messages that exceed maxChars', () => {
    const big = Array.from({ length: 30 }, (_, i) => ({
      role: 'user' as const,
      content: 'x'.repeat(5000), // 150_000 chars total
    }));
    const pruned = pruneHistory(big, 80_000);
    // Some messages must have been dropped (budget exceeded)
    expect(pruned.length).toBeLessThan(30);
  });

  it('compresses old messages over 300 chars to 200+suffix', () => {
    const old: ChatMessage = { role: 'user', content: 'a'.repeat(1000) };
    const history: ChatMessage[] = [old, ...Array.from({ length: 20 }, () => ({ role: 'user' as const, content: 'short' }))];
    const pruned = pruneHistory(history, 80_000);
    const first = pruned.find(m => m.content.includes('[800 chars pruned]'));
    expect(first).toBeDefined();
  });
});

// ══════════════════════════════════════════════════════════════════════════
// getWorkspaceTree
// ══════════════════════════════════════════════════════════════════════════
describe('getWorkspaceTree', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tree-test-'));
    fs.mkdirSync(path.join(tmpDir, 'src'));
    fs.writeFileSync(path.join(tmpDir, 'src', 'app.ts'), '');
    fs.writeFileSync(path.join(tmpDir, 'README.md'), '');
    fs.mkdirSync(path.join(tmpDir, 'node_modules'));  // should be skipped
    fs.writeFileSync(path.join(tmpDir, 'node_modules', 'pkg.js'), '');
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true }));

  it('includes source files and dirs', () => {
    const tree = getWorkspaceTree(tmpDir);
    expect(tree).toContain('src/');
    expect(tree).toContain('app.ts');
    expect(tree).toContain('README.md');
  });

  it('skips node_modules', () => {
    const tree = getWorkspaceTree(tmpDir);
    expect(tree).not.toContain('node_modules');
    expect(tree).not.toContain('pkg.js');
  });

  it('starts with the root dir name', () => {
    const tree = getWorkspaceTree(tmpDir);
    expect(tree.split('\n')[0]).toMatch(/\/$/);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// classifyIntent
// ══════════════════════════════════════════════════════════════════════════
describe('classifyIntent', () => {
  // Conversational
  it('classifies "how do I fix this?" as conversational', () => expect(classifyIntent('how do I fix this?')).toBe('conversational'));
  it('classifies "can you explain closures?" as conversational', () => expect(classifyIntent('can you explain closures?')).toBe('conversational'));
  it('classifies "what is the best way to structure this?" as conversational', () => expect(classifyIntent("what's the best way to structure this?")).toBe('conversational'));

  // Lookup
  it('classifies "what does the LoginHandler class do?" as lookup', () => expect(classifyIntent('what does the LoginHandler class do?')).toBe('lookup'));
  it('classifies "where is the auth function defined?" as lookup', () => expect(classifyIntent('where is the auth function defined?')).toBe('lookup'));
  it('classifies "explain app.ts to me" as lookup', () => expect(classifyIntent('explain app.ts to me')).toBe('lookup'));
  it('classifies "show me the error handler" as lookup', () => expect(classifyIntent('show me the error handler')).toBe('lookup'));
  it('classifies "what does the parseXmlTool function do?" as lookup', () => expect(classifyIntent('what does the parseXmlTool function do?')).toBe('lookup'));

  // Agentic
  it('classifies "fix the login bug" as agentic', () => expect(classifyIntent('fix the login bug')).toBe('agentic'));
  it('classifies "add rate limiting" as agentic', () => expect(classifyIntent('add rate limiting')).toBe('agentic'));
  it('classifies "refactor the auth module" as agentic', () => expect(classifyIntent('refactor the auth module')).toBe('agentic'));
  it('classifies "rewrite this in TypeScript" as agentic', () => expect(classifyIntent('rewrite this in TypeScript')).toBe('agentic'));
  it('classifies "implement JWT authentication" as agentic', () => expect(classifyIntent('implement JWT authentication')).toBe('agentic'));
});

// ══════════════════════════════════════════════════════════════════════════
// detectFramework
// ══════════════════════════════════════════════════════════════════════════
describe('detectFramework', () => {
  let tmpDir: string;
  beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw-test-')); });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true }));

  it('detects Rust from Cargo.toml', () => {
    fs.writeFileSync(path.join(tmpDir, 'Cargo.toml'), '');
    expect(detectFramework(tmpDir)).toBe('Rust');
  });

  it('detects Go from go.mod', () => {
    fs.writeFileSync(path.join(tmpDir, 'go.mod'), '');
    expect(detectFramework(tmpDir)).toBe('Go');
  });

  it('detects TypeScript/Node from tsconfig.json + package.json', () => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"dependencies":{}}');
    fs.writeFileSync(path.join(tmpDir, 'tsconfig.json'), '{}');
    expect(detectFramework(tmpDir)).toBe('TypeScript/Node');
  });

  it('detects Python/FastAPI from requirements.txt', () => {
    fs.writeFileSync(path.join(tmpDir, 'requirements.txt'), 'fastapi>=0.100\n');
    expect(detectFramework(tmpDir)).toBe('Python/FastAPI');
  });

  it('returns empty string for unknown project', () => {
    expect(detectFramework(tmpDir)).toBe('');
  });
});

// ══════════════════════════════════════════════════════════════════════════
// getFrameworkHints
// ══════════════════════════════════════════════════════════════════════════
describe('getFrameworkHints', () => {
  it('returns non-empty hint for Rust', () => expect(getFrameworkHints('Rust').length).toBeGreaterThan(0));
  it('returns non-empty hint for TypeScript/React', () => expect(getFrameworkHints('TypeScript/React').length).toBeGreaterThan(0));
  it('returns empty string for unknown framework', () => expect(getFrameworkHints('COBOL')).toBe(''));
});

// ══════════════════════════════════════════════════════════════════════════
// buildActSystemPrompt / buildChatSystemPrompt structure tests
// ══════════════════════════════════════════════════════════════════════════
describe('buildActSystemPrompt', () => {
  it('includes workspace and prime directive', () => {
    const p = buildActSystemPrompt('/ws', '', 'tools');
    expect(p).toContain('/ws');
    expect(p).toContain('PRIME DIRECTIVE');
    expect(p).toContain('attempt_completion');
  });

  it('includes task summary when provided', () => {
    const p = buildActSystemPrompt('/ws', '', 'tools', 'Fix the auth bug');
    expect(p).toContain('Fix the auth bug');
  });

  it('includes workspace tree when provided', () => {
    const p = buildActSystemPrompt('/ws', '', 'tools', undefined, 'ws/\n└── src/');
    expect(p).toContain('ws/');
  });

  it('includes memory when provided', () => {
    const p = buildActSystemPrompt('/ws', 'past memory here', 'tools');
    expect(p).toContain('past memory here');
  });
});

describe('buildChatSystemPrompt', () => {
  it('includes workspace in prompt', () => {
    const p = buildChatSystemPrompt('/ws', '');
    expect(p).toContain('/ws');
  });

  it('includes active editor context when provided', () => {
    const p = buildChatSystemPrompt('/ws', '', 'src/app.ts:10: const x = 1;');
    expect(p).toContain('ACTIVE EDITOR');
    expect(p).toContain('src/app.ts');
  });
});

import { buildAgentSystemPrompt } from '../src/engine/ContextBuilder';

describe('buildAgentSystemPrompt', () => {
  it('uses generic role when agentContent is empty', () => {
    const p = buildAgentSystemPrompt('', 'worker', '/ws', '', 'tools');
    expect(p).toContain('specialized autonomous worker');
    expect(p).toContain('/ws');
    expect(p).toContain('attempt_completion');
  });

  it('uses custom agentContent when provided', () => {
    const p = buildAgentSystemPrompt('You are a Rust expert.', 'rustbot', '/ws', '', 'tools');
    expect(p).toContain('You are a Rust expert.');
    expect(p).not.toContain('specialized autonomous worker');
  });

  it('includes workspace tree block when rootTree is provided', () => {
    const p = buildAgentSystemPrompt('', 'worker', '/ws', '', 'tools', 'ws/\n└── src/');
    expect(p).toContain('WORKSPACE STRUCTURE');
    expect(p).toContain('ws/');
  });

  it('includes memory context when provided', () => {
    const p = buildAgentSystemPrompt('', 'worker', '/ws', 'learned: use apply_diff', 'tools');
    expect(p).toContain('learned: use apply_diff');
  });

  it('includes toolDesc in prompt', () => {
    const p = buildAgentSystemPrompt('', 'worker', '/ws', '', 'TOOL_DESC_MARKER');
    expect(p).toContain('TOOL_DESC_MARKER');
  });
});
