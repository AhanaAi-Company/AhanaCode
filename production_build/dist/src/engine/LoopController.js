"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.LOOP_LIMITS = void 0;
exports.createLoopState = createLoopState;
exports.checkLoopLimits = checkLoopLimits;
exports.recordToolCall = recordToolCall;
exports.recordNoTool = recordNoTool;
const Logger_1 = require("../utils/Logger");
const log = new Logger_1.Logger('LoopController', Logger_1.LogLevel.INFO);
exports.LOOP_LIMITS = {
    maxIterations: 40,
    maxReadOnlyStreak: 8,
    maxNoToolStreak: 3,
};
function createLoopState() {
    return { iteration: 0, readOnlyStreak: 0, noToolStreak: 0, done: false, reason: '' };
}
function checkLoopLimits(state) {
    if (state.iteration >= exports.LOOP_LIMITS.maxIterations) {
        state.done = true;
        state.reason = `Max iterations (${exports.LOOP_LIMITS.maxIterations}) reached`;
        log.warn(state.reason);
        return true;
    }
    if (state.readOnlyStreak >= exports.LOOP_LIMITS.maxReadOnlyStreak) {
        state.done = true;
        state.reason = `Read-only streak (${exports.LOOP_LIMITS.maxReadOnlyStreak}) — agent is stuck`;
        log.warn(state.reason);
        return true;
    }
    if (state.noToolStreak >= exports.LOOP_LIMITS.maxNoToolStreak) {
        state.done = true;
        state.reason = `No-tool streak (${exports.LOOP_LIMITS.maxNoToolStreak}) — retries exhausted`;
        log.warn(state.reason);
        return true;
    }
    return false;
}
function recordToolCall(state, isWriteTool) {
    state.iteration++;
    state.noToolStreak = 0;
    if (isWriteTool) {
        state.readOnlyStreak = 0;
    }
    else {
        state.readOnlyStreak++;
    }
}
function recordNoTool(state) {
    state.iteration++;
    state.noToolStreak++;
}
