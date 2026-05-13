/**
 * ChatClient.ts — Non-streaming HTTP client for Nova LLM server.
 * Mirrors callChat / callChatContinued / callChatWithRetry from extension.js.
 *
 * Nova server invariants:
 *   URL   : http://127.0.0.1:8089
 *   model : gemma4-teacher
 *   tools : always [] (empty — we use XML-in-prompt tool calling)
 */

import * as http from 'http';
import * as https from 'https';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface ChatMsg {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
}

export interface ChatChoice {
  message: { role: string; content: string };
  finish_reason: string | null;
}

export interface ChatUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface ChatResponse {
  choices?: ChatChoice[];
  usage?: ChatUsage;
  error?: { message: string };
}

// ── Configuration helpers (mirrors cfg() from extension.js) ──────────────────

const NOVA_URL   = 'http://127.0.0.1:8089';
const NOVA_MODEL = 'gemma4-teacher';
const MAX_TOKENS  = 32_768;
const TEMPERATURE = 0.7;

/** Optional usage callback — set by extension host to forward stats to token bar. */
let _usageCallback: ((usage: ChatUsage) => void) | null = null;
export function setUsageCallback(cb: ((usage: ChatUsage) => void) | null): void {
  _usageCallback = cb;
}

// ── Core non-streaming request ────────────────────────────────────────────────

/**
 * callChat — single non-streaming POST to /v1/chat/completions.
 * Timeout: 120 s. Resolves with the parsed JSON response.
 */
export function callChat(messages: ChatMsg[], _tools: unknown[] = []): Promise<ChatResponse> {
  return new Promise((resolve, reject) => {
    const u = new URL(NOVA_URL);
    const tpt = u.protocol === 'https:' ? https : http;

    const payload: Record<string, unknown> = {
      model      : NOVA_MODEL,
      messages,
      max_tokens : MAX_TOKENS,
      temperature: TEMPERATURE,
      stream     : false,
    };
    // Nova invariant: tools array is always empty — XML tool calling is used instead.
    // We intentionally never set payload.tools to avoid confusing the model.

    const body = JSON.stringify(payload);
    const hdrs: Record<string, string | number> = {
      'Content-Type'  : 'application/json',
      'Content-Length': Buffer.byteLength(body),
    };
    // API key from environment only — never hard-coded
    const apiKey = process.env['NOVA_API_KEY'];
    if (apiKey) { hdrs['Authorization'] = `Bearer ${apiKey}`; }

    const req = tpt.request(
      {
        hostname: u.hostname,
        port    : parseInt(u.port || (u.protocol === 'https:' ? '443' : '80'), 10),
        path    : '/v1/chat/completions',
        method  : 'POST',
        headers : hdrs,
        timeout : 120_000,
      },
      (res) => {
        let raw = '';
        res.on('data', (c: Buffer) => { raw += c.toString(); });
        res.on('end', () => {
          try {
            const parsed: ChatResponse = JSON.parse(raw) as ChatResponse;
            if (parsed.usage && _usageCallback) { _usageCallback(parsed.usage); }
            resolve(parsed);
          } catch (_) {
            reject(new Error(`Bad JSON from Nova: ${raw.slice(0, 200)}`));
          }
        });
      },
    );

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('callChat: Nova request timed out after 120 s'));
    });
    req.write(body);
    req.end();
  });
}

// ── Auto-continuation on finish_reason === "length" ───────────────────────────

/**
 * callChatContinued — wraps callChat; when the model is cut off by max_tokens,
 * injects a "Continue" user turn and stitches the responses together.
 * Repeats up to `maxContinuations` times.
 */
export async function callChatContinued(
  messages         : ChatMsg[],
  tools            : unknown[] = [],
  maxContinuations   = 4,
  callFn           : typeof callChat = callChat,
): Promise<ChatResponse> {
  let resp   = await callFn(messages, tools);
  let choice = resp.choices?.[0];
  if (!choice) { return resp; }

  let fullContent  = choice.message?.content ?? '';
  let continuations = 0;

  while (choice.finish_reason === 'length' && continuations++ < maxContinuations) {
    const extended: ChatMsg[] = [
      ...messages,
      { role: 'assistant', content: fullContent },
      { role: 'user',      content: 'Continue'   },
    ];
    resp   = await callFn(extended, tools);
    choice = resp.choices?.[0];
    if (!choice) { break; }
    fullContent += choice.message?.content ?? '';
  }

  return {
    ...resp,
    choices: [{
      ...resp.choices?.[0],
      message     : { role: 'assistant', content: fullContent },
      finish_reason: choice?.finish_reason ?? null,
    }],
  };
}

// ── Retry wrapper on transient network/server errors ─────────────────────────

const RETRY_DELAYS_MS = [1_000, 2_000, 4_000];
const RETRYABLE_PATTERN = /timeout|ECONNRESET|ECONNREFUSED|503|429|ETIMEDOUT/i;

/**
 * callChatWithRetry — wraps callChat with exponential backoff on transient errors.
 * Retries up to `maxRetries` times. Non-retryable errors are thrown immediately.
 */
export async function callChatWithRetry(
  messages  : ChatMsg[],
  tools     : unknown[] = [],
  maxRetries = 3,
  callFn    : typeof callChat = callChat,
): Promise<ChatResponse> {
  let lastErr: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await callFn(messages, tools);
    } catch (e) {
      lastErr = e;
      const msg = e instanceof Error ? e.message : String(e);
      if (!RETRYABLE_PATTERN.test(msg) || attempt >= maxRetries) { break; }
      await new Promise<void>((r) => setTimeout(r, RETRY_DELAYS_MS[attempt] ?? 4_000));
    }
  }

  throw lastErr;
}
