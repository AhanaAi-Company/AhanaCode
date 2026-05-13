"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.streamRequest = streamRequest;
const http_1 = __importDefault(require("http"));
const NOVA_URL = 'http://127.0.0.1:8089';
const REQUEST_TIMEOUT_MS = 30000;
/**
 * Streams a chat-completion request to the Nova server (port 8089).
 * Calls onToken for every SSE delta. Returns the full accumulated text and
 * whether the stream was aborted early via isAborted().
 *
 * isAborted is checked on every data chunk — when it returns true the
 * underlying TCP connection is destroyed immediately.
 */
function streamRequest(payload, onToken, isAborted) {
    return new Promise((resolve, reject) => {
        const body = JSON.stringify({ ...payload, stream: true });
        const req = http_1.default.request(`${NOVA_URL}/v1/chat/completions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
            },
            timeout: REQUEST_TIMEOUT_MS,
        }, (res) => {
            let buf = '';
            let full = '';
            res.on('data', (chunk) => {
                // Check abort on every incoming chunk — destroy conn immediately
                if (isAborted?.()) {
                    req.destroy();
                    resolve({ full, aborted: true });
                    return;
                }
                buf += chunk.toString();
                const lines = buf.split('\n');
                buf = lines.pop() ?? '';
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed.startsWith('data:'))
                        continue;
                    const data = trimmed.slice(5).trim();
                    if (data === '[DONE]')
                        continue;
                    try {
                        const parsed = JSON.parse(data);
                        const delta = parsed?.choices?.[0]?.delta?.content ?? '';
                        const finishReason = parsed?.choices?.[0]?.finish_reason ?? null;
                        full += delta;
                        onToken({ token: delta, finishReason });
                    }
                    catch { /* malformed SSE line — skip */ }
                }
            });
            res.on('end', () => resolve({ full, aborted: false }));
            res.on('error', reject);
        });
        req.on('error', reject);
        req.on('timeout', () => {
            req.destroy();
            reject(new Error(`Nova request timed out after ${REQUEST_TIMEOUT_MS}ms`));
        });
        req.write(body);
        req.end();
    });
}
