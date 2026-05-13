import http from 'http';

export interface RequestPayload {
  model: string;
  messages: Array<{ role: string; content: string }>;
  tools?: unknown[];
  stream?: boolean;
  max_tokens?: number;
}

export interface StreamChunk {
  token: string;
  finishReason: string | null;
}

export interface StreamResult {
  full: string;
  aborted: boolean;
}

const NOVA_URL = 'http://127.0.0.1:8089';
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Streams a chat-completion request to the Nova server (port 8089).
 * Calls onToken for every SSE delta. Returns the full accumulated text and
 * whether the stream was aborted early via isAborted().
 *
 * isAborted is checked on every data chunk — when it returns true the
 * underlying TCP connection is destroyed immediately.
 */
export function streamRequest(
  payload: RequestPayload,
  onToken: (chunk: StreamChunk) => void,
  isAborted?: () => boolean,
): Promise<StreamResult> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ ...payload, stream: true });
    const req = http.request(
      `${NOVA_URL}/v1/chat/completions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: REQUEST_TIMEOUT_MS,
      },
      (res) => {
        let buf = '';
        let full = '';

        res.on('data', (chunk: Buffer) => {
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
            if (!trimmed.startsWith('data:')) continue;
            const data = trimmed.slice(5).trim();
            if (data === '[DONE]') continue;
            try {
              const parsed = JSON.parse(data);
              const delta = parsed?.choices?.[0]?.delta?.content ?? '';
              const finishReason = parsed?.choices?.[0]?.finish_reason ?? null;
              full += delta;
              onToken({ token: delta, finishReason });
            } catch { /* malformed SSE line — skip */ }
          }
        });

        res.on('end', () => resolve({ full, aborted: false }));
        res.on('error', reject);
      },
    );

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`Nova request timed out after ${REQUEST_TIMEOUT_MS}ms`));
    });

    req.write(body);
    req.end();
  });
}
