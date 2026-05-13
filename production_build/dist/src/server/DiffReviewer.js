"use strict";
/**
 * DiffReviewer.ts — LLM-backed meta-cognition layer for apply_diff safety.
 *
 * Before an apply_diff is committed, _reviewDiff reads ±200 chars of file
 * context around old_str, then asks Nova LLM to approve or warn.
 *
 * Contract:
 *   - ALWAYS fail-open: any error → { ok: true }
 *   - Timeout: 10 s (hard cap via Promise.race)
 *   - Returns: ReviewResult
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
exports.reviewDiff = reviewDiff;
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const ChatClient_1 = require("./ChatClient");
// ── Reviewer system prompt (concise — fits in a single turn) ─────────────────
const REVIEWER_SYSTEM = `You are a surgical code diff safety reviewer. Respond with EXACTLY one line:
- APPROVED
- WARNING: <reason, under 15 words>

Only flag if the replacement CLEARLY removes critical logic unrelated to the change intent, OR introduces an obvious syntax break. Approve borderline cases. Do NOT flag style or formatting.`;
// ── Timeout sentinel ──────────────────────────────────────────────────────────
function createApprovalTimeout(ms) {
    let timer;
    return {
        promise: new Promise((resolve) => {
            timer = setTimeout(() => resolve({ ok: true }), ms);
            timer.unref?.();
        }),
        cancel: () => {
            if (timer) {
                clearTimeout(timer);
                timer = undefined;
            }
        },
    };
}
// ── Public API ────────────────────────────────────────────────────────────────
/**
 * reviewDiff — Ask Nova LLM to sanity-check a pending apply_diff.
 *
 * @param filePath     Path to the file being modified (relative or absolute).
 * @param oldStr       The exact text to be replaced.
 * @param newStr       The replacement text.
 * @param workspaceDir Workspace root (used to resolve relative paths).
 * @returns            `{ ok: true }` or `{ warning: "<reason>" }`.
 *                     Always resolves — never rejects.
 */
async function reviewDiff(filePath, oldStr, newStr, workspaceDir) {
    try {
        const absPath = path.isAbsolute(filePath)
            ? filePath
            : path.resolve(workspaceDir, filePath);
        // If file doesn't exist or old_str isn't present, apply_diff will handle it.
        if (!fs.existsSync(absPath)) {
            return { ok: true };
        }
        const src = fs.readFileSync(absPath, 'utf8');
        if (!src.includes(oldStr)) {
            return { ok: true };
        }
        // Build context block: ±200 chars around old_str
        const idx = src.indexOf(oldStr);
        const before = src.slice(Math.max(0, idx - 200), idx);
        const after = src.slice(idx + oldStr.length, Math.min(src.length, idx + oldStr.length + 200));
        const ctxBlock = `${before}<<<REPLACE_START>>>${oldStr}<<<REPLACE_END>>>${after}`;
        const reviewMsgs = [
            { role: 'system', content: REVIEWER_SYSTEM },
            {
                role: 'user',
                content: [
                    `File: ${filePath}`,
                    '',
                    'Surrounding context (<<<REPLACE_START>>> marks what is being replaced):',
                    ctxBlock.slice(0, 1400),
                    '',
                    'Replacement:',
                    `OLD: ${oldStr.slice(0, 400)}`,
                    `NEW: ${newStr.slice(0, 400)}`,
                    '',
                    'Review:',
                ].join('\n'),
            },
        ];
        // Hard 10 s cap — diff reviewer must not block the main agent loop.
        const timeout = createApprovalTimeout(10000);
        const result = await Promise.race([
            (0, ChatClient_1.callChatWithRetry)(reviewMsgs, [], 1),
            timeout.promise,
        ]);
        timeout.cancel();
        // If the race returned ReviewResult directly (from timeout), short-circuit.
        if ('ok' in result || 'warning' in result) {
            return result;
        }
        // Parse LLM verdict — strip <think>…</think> reasoning blocks first.
        const rawVerdict = (result.choices?.[0]?.message?.content ?? 'APPROVED')
            .replace(/<think>[\s\S]*?<\/think>/g, '')
            .trim()
            .split('\n')[0] ?? 'APPROVED';
        if (/^WARNING:/i.test(rawVerdict)) {
            return { warning: rawVerdict.replace(/^WARNING:\s*/i, '').trim() };
        }
        return { ok: true };
    }
    catch (_) {
        // Fail-open: any error is not a blocker
        return { ok: true };
    }
}
