"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MODEL = void 0;
exports.streamActResponse = streamActResponse;
const CommunicationLayer_1 = require("./CommunicationLayer");
const Logger_1 = require("../utils/Logger");
const log = new Logger_1.Logger('ProtocolHandler', Logger_1.LogLevel.INFO);
exports.MODEL = 'gemma4-teacher';
const MAX_CONTINUATIONS = 5;
/**
 * Streams a single act-mode response from the Nova model.
 * Auto-continues when finish_reason==="length" (token-limit cut-off),
 * with a context-aware prompt that avoids restarting open XML tags.
 *
 * isAborted() is checked per-chunk and propagated to the TCP layer —
 * calling it destroys the connection immediately.
 */
async function streamActResponse(msgs, onToken, xmlToolNames, isAborted) {
    let fullBuf = '';
    let currentMsgs = [...msgs];
    let continuations = 0;
    while (true) {
        let finishReason = null;
        const payload = {
            model: exports.MODEL,
            messages: currentMsgs,
            tools: [],
            stream: true,
        };
        try {
            const { aborted } = await (0, CommunicationLayer_1.streamRequest)(payload, (chunk) => {
                fullBuf += chunk.token;
                onToken(chunk.token);
                if (chunk.finishReason)
                    finishReason = chunk.finishReason;
            }, isAborted);
            if (aborted) {
                log.info('streamActResponse: aborted by caller');
                return fullBuf;
            }
        }
        catch (err) {
            log.error(`streamRequest failed: ${err}`);
            throw new Error(`Nova stream error: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (finishReason === 'length' && continuations++ < MAX_CONTINUATIONS) {
            const openTag = xmlToolNames.find((n) => fullBuf.includes(`<${n}>`) && !fullBuf.includes(`</${n}>`));
            const continueMsg = openTag
                ? `[CONTINUE TOOL] You were cut off mid <${openTag}>. Continue ONLY from where you stopped. ` +
                    `Do NOT repeat the opening tag. Output remaining content then close with </${openTag}>.`
                : '[CONTINUE] Your response was cut off. Continue exactly where you left off, no preamble.';
            currentMsgs = [
                ...currentMsgs,
                { role: 'assistant', content: fullBuf },
                { role: 'user', content: continueMsg },
            ];
            onToken('\n[continued]\n');
            continue;
        }
        return fullBuf;
    }
}
