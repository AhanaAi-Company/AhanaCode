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

import * as fs   from 'fs';
import * as path from 'path';
import { callChatWithRetry, ChatMsg } from './ChatClient';

// ── Types ─────────────────────────────────────────────────────────────────────

export type ReviewResult =
  | { ok: true }
  | { warning: string };

// ── Reviewer system prompt (concise — fits in a single turn) ─────────────────

const REVIEWER_SYSTEM =
  `You are a surgical code diff safety reviewer. Respond with EXACTLY one line:
- APPROVED
- WARNING: <reason, under 15 words>

Only flag if the replacement CLEARLY removes critical logic unrelated to the change intent, OR introduces an obvious syntax break. Approve borderline cases. Do NOT flag style or formatting.`;

// ── Timeout sentinel ──────────────────────────────────────────────────────────

function createApprovalTimeout(ms: number): {
  promise: Promise<ReviewResult>;
  cancel: () => void;
} {
  let timer: NodeJS.Timeout | undefined;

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
export async function reviewDiff(
  filePath    : string,
  oldStr      : string,
  newStr      : string,
  workspaceDir: string,
): Promise<ReviewResult> {
  try {
    const absPath = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(workspaceDir, filePath);

    // If file doesn't exist or old_str isn't present, apply_diff will handle it.
    if (!fs.existsSync(absPath)) { return { ok: true }; }

    const src = fs.readFileSync(absPath, 'utf8');
    if (!src.includes(oldStr)) { return { ok: true }; }

    // Build context block: ±200 chars around old_str
    const idx    = src.indexOf(oldStr);
    const before = src.slice(Math.max(0, idx - 200), idx);
    const after  = src.slice(
      idx + oldStr.length,
      Math.min(src.length, idx + oldStr.length + 200),
    );
    const ctxBlock = `${before}<<<REPLACE_START>>>${oldStr}<<<REPLACE_END>>>${after}`;

    const reviewMsgs: ChatMsg[] = [
      { role: 'system', content: REVIEWER_SYSTEM },
      {
        role   : 'user',
        content: [
          `File: ${filePath}`,
          '',
          'Surrounding context (<<<REPLACE_START>>> marks what is being replaced):',
          ctxBlock.slice(0, 1_400),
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
    const timeout = createApprovalTimeout(10_000);
    const result = await Promise.race([
      callChatWithRetry(reviewMsgs, [], 1),
      timeout.promise,
    ]);
    timeout.cancel();

    // If the race returned ReviewResult directly (from timeout), short-circuit.
    if ('ok' in result || 'warning' in result) {
      return result as ReviewResult;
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

  } catch (_) {
    // Fail-open: any error is not a blocker
    return { ok: true };
  }
}
