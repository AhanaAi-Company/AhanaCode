"use strict";
/**
 * ChatClient.ts — Non-streaming HTTP client for Nova LLM server.
 * Mirrors callChat / callChatContinued / callChatWithRetry from extension.js.
 *
 * Nova server invariants:
 *   URL   : http://127.0.0.1:8089
 *   model : gemma4-teacher
 *   tools : always [] (empty — we use XML-in-prompt tool calling)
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
exports.setUsageCallback = setUsageCallback;
exports.callChat = callChat;
exports.callChatContinued = callChatContinued;
exports.callChatWithRetry = callChatWithRetry;
const http = __importStar(require("http"));
const https = __importStar(require("https"));
// ── Configuration helpers (mirrors cfg() from extension.js) ──────────────────
const NOVA_URL = 'http://127.0.0.1:8089';
const NOVA_MODEL = 'gemma4-teacher';
const MAX_TOKENS = 32768;
const TEMPERATURE = 0.7;
/** Optional usage callback — set by extension host to forward stats to token bar. */
let _usageCallback = null;
function setUsageCallback(cb) {
    _usageCallback = cb;
}
// ── Core non-streaming request ────────────────────────────────────────────────
/**
 * callChat — single non-streaming POST to /v1/chat/completions.
 * Timeout: 120 s. Resolves with the parsed JSON response.
 */
function callChat(messages, _tools = []) {
    return new Promise((resolve, reject) => {
        const u = new URL(NOVA_URL);
        const tpt = u.protocol === 'https:' ? https : http;
        const payload = {
            model: NOVA_MODEL,
            messages,
            max_tokens: MAX_TOKENS,
            temperature: TEMPERATURE,
            stream: false,
        };
        // Nova invariant: tools array is always empty — XML tool calling is used instead.
        // We intentionally never set payload.tools to avoid confusing the model.
        const body = JSON.stringify(payload);
        const hdrs = {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
        };
        // API key from environment only — never hard-coded
        const apiKey = process.env['NOVA_API_KEY'];
        if (apiKey) {
            hdrs['Authorization'] = `Bearer ${apiKey}`;
        }
        const req = tpt.request({
            hostname: u.hostname,
            port: parseInt(u.port || (u.protocol === 'https:' ? '443' : '80'), 10),
            path: '/v1/chat/completions',
            method: 'POST',
            headers: hdrs,
            timeout: 120000,
        }, (res) => {
            let raw = '';
            res.on('data', (c) => { raw += c.toString(); });
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(raw);
                    if (parsed.usage && _usageCallback) {
                        _usageCallback(parsed.usage);
                    }
                    resolve(parsed);
                }
                catch (_) {
                    reject(new Error(`Bad JSON from Nova: ${raw.slice(0, 200)}`));
                }
            });
        });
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
async function callChatContinued(messages, tools = [], maxContinuations = 4, callFn = callChat) {
    let resp = await callFn(messages, tools);
    let choice = resp.choices?.[0];
    if (!choice) {
        return resp;
    }
    let fullContent = choice.message?.content ?? '';
    let continuations = 0;
    while (choice.finish_reason === 'length' && continuations++ < maxContinuations) {
        const extended = [
            ...messages,
            { role: 'assistant', content: fullContent },
            { role: 'user', content: 'Continue' },
        ];
        resp = await callFn(extended, tools);
        choice = resp.choices?.[0];
        if (!choice) {
            break;
        }
        fullContent += choice.message?.content ?? '';
    }
    return {
        ...resp,
        choices: [{
                ...resp.choices?.[0],
                message: { role: 'assistant', content: fullContent },
                finish_reason: choice?.finish_reason ?? null,
            }],
    };
}
// ── Retry wrapper on transient network/server errors ─────────────────────────
const RETRY_DELAYS_MS = [1000, 2000, 4000];
const RETRYABLE_PATTERN = /timeout|ECONNRESET|ECONNREFUSED|503|429|ETIMEDOUT/i;
/**
 * callChatWithRetry — wraps callChat with exponential backoff on transient errors.
 * Retries up to `maxRetries` times. Non-retryable errors are thrown immediately.
 */
async function callChatWithRetry(messages, tools = [], maxRetries = 3, callFn = callChat) {
    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            return await callFn(messages, tools);
        }
        catch (e) {
            lastErr = e;
            const msg = e instanceof Error ? e.message : String(e);
            if (!RETRYABLE_PATTERN.test(msg) || attempt >= maxRetries) {
                break;
            }
            await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt] ?? 4000));
        }
    }
    throw lastErr;
}
