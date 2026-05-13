"use strict";
/**
 * DiffReviewer.test.ts — Unit tests for reviewDiff.
 *
 * We mock ChatClient to avoid real HTTP calls.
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
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const os = __importStar(require("os"));
// Mock ChatClient before importing DiffReviewer so DiffReviewer gets the mock.
jest.mock('../src/server/ChatClient', () => ({
    callChatWithRetry: jest.fn(),
}));
const DiffReviewer_1 = require("../src/server/DiffReviewer");
const ChatClient_1 = require("../src/server/ChatClient");
const mockCallChat = ChatClient_1.callChatWithRetry;
// ── Helpers ───────────────────────────────────────────────────────────────────
let tmpDir;
beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'diffrev-'));
    mockCallChat.mockReset();
});
afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true });
});
function writeFile(name, content) {
    const p = path.join(tmpDir, name);
    fs.writeFileSync(p, content, 'utf8');
    return p;
}
// ── Tests ─────────────────────────────────────────────────────────────────────
describe('reviewDiff', () => {
    it('returns { ok: true } when file does not exist', async () => {
        const result = await (0, DiffReviewer_1.reviewDiff)('nonexistent.ts', 'old', 'new', tmpDir);
        expect(result).toEqual({ ok: true });
        expect(mockCallChat).not.toHaveBeenCalled();
    });
    it('returns { ok: true } when old_str is not in file (apply_diff will catch it)', async () => {
        writeFile('app.ts', 'function hello() { return 1; }');
        const result = await (0, DiffReviewer_1.reviewDiff)('app.ts', 'this string is not present', 'new', tmpDir);
        expect(result).toEqual({ ok: true });
        expect(mockCallChat).not.toHaveBeenCalled();
    });
    it('returns { ok: true } when LLM says APPROVED', async () => {
        writeFile('app.ts', 'function hello() { return 1; }');
        mockCallChat.mockResolvedValueOnce({
            choices: [{ message: { role: 'assistant', content: 'APPROVED' }, finish_reason: 'stop' }],
        });
        const result = await (0, DiffReviewer_1.reviewDiff)('app.ts', 'return 1', 'return 2', tmpDir);
        expect(result).toEqual({ ok: true });
    });
    it('returns { warning: "..." } when LLM says WARNING', async () => {
        writeFile('app.ts', 'function authCheck() { return token != null; }');
        mockCallChat.mockResolvedValueOnce({
            choices: [{
                    message: { role: 'assistant', content: 'WARNING: removes authentication check' },
                    finish_reason: 'stop',
                }],
        });
        const result = await (0, DiffReviewer_1.reviewDiff)('app.ts', 'return token != null', 'return true', tmpDir);
        expect('warning' in result).toBe(true);
        if ('warning' in result) {
            expect(result.warning).toContain('removes authentication check');
        }
    });
    it('strips <think>...</think> blocks from LLM verdict', async () => {
        writeFile('app.ts', 'const x = 1;');
        mockCallChat.mockResolvedValueOnce({
            choices: [{
                    message: { role: 'assistant', content: '<think>Some reasoning</think>\nAPPROVED' },
                    finish_reason: 'stop',
                }],
        });
        const result = await (0, DiffReviewer_1.reviewDiff)('app.ts', 'const x = 1', 'const x = 2', tmpDir);
        expect(result).toEqual({ ok: true });
    });
    it('fails open (returns { ok: true }) when callChatWithRetry throws', async () => {
        writeFile('app.ts', 'const x = 1;');
        mockCallChat.mockRejectedValueOnce(new Error('Nova server down'));
        const result = await (0, DiffReviewer_1.reviewDiff)('app.ts', 'const x = 1', 'const x = 2', tmpDir);
        expect(result).toEqual({ ok: true });
    });
    it('uses absolute path when provided', async () => {
        const absPath = writeFile('abs.ts', 'const y = 42;');
        mockCallChat.mockResolvedValueOnce({
            choices: [{ message: { role: 'assistant', content: 'APPROVED' }, finish_reason: 'stop' }],
        });
        const result = await (0, DiffReviewer_1.reviewDiff)(absPath, 'const y = 42', 'const y = 99', tmpDir);
        expect(result).toEqual({ ok: true });
        expect(mockCallChat).toHaveBeenCalled();
    });
});
