"use strict";
/**
 * ChatClient.test.ts
 *
 * callChatContinued and callChatWithRetry accept an optional `callFn`
 * parameter for dependency injection, so we pass a jest.fn() directly
 * — no module-level mocking needed.
 */
Object.defineProperty(exports, "__esModule", { value: true });
const ChatClient_1 = require("../src/server/ChatClient");
afterEach(() => {
    (0, ChatClient_1.setUsageCallback)(null);
    jest.useRealTimers();
});
const MSGS = [{ role: 'user', content: 'hello' }];
const okResp = (content, finish_reason = 'stop') => ({
    choices: [{ message: { role: 'assistant', content }, finish_reason }],
});
// ── callChatContinued ─────────────────────────────────────────────────────────
describe('callChatContinued', () => {
    it('returns directly when finish_reason is stop', async () => {
        const callFn = jest.fn().mockResolvedValueOnce(okResp('done'));
        const r = await (0, ChatClient_1.callChatContinued)(MSGS, [], 4, callFn);
        expect(r.choices?.[0]?.message?.content).toBe('done');
        expect(callFn).toHaveBeenCalledTimes(1);
    });
    it('stitches parts when finish_reason is length', async () => {
        const callFn = jest.fn()
            .mockResolvedValueOnce(okResp('part1 ', 'length'))
            .mockResolvedValueOnce(okResp('part2', 'stop'));
        const r = await (0, ChatClient_1.callChatContinued)(MSGS, [], 4, callFn);
        expect(r.choices?.[0]?.message?.content).toBe('part1 part2');
        expect(callFn).toHaveBeenCalledTimes(2);
    });
    it('stops stitching after maxContinuations', async () => {
        const callFn = jest.fn().mockResolvedValue(okResp('x', 'length'));
        await (0, ChatClient_1.callChatContinued)(MSGS, [], 2, callFn);
        // 1 initial + 2 continuations = 3 calls max
        expect(callFn.mock.calls.length).toBeLessThanOrEqual(3);
    });
    it('returns partial result when callFn returns no choices', async () => {
        const callFn = jest.fn().mockResolvedValueOnce({});
        const r = await (0, ChatClient_1.callChatContinued)(MSGS, [], 4, callFn);
        expect(r).toBeDefined();
    });
});
// ── callChatWithRetry ─────────────────────────────────────────────────────────
describe('callChatWithRetry', () => {
    it('succeeds on first attempt', async () => {
        const callFn = jest.fn().mockResolvedValueOnce(okResp('ok'));
        const r = await (0, ChatClient_1.callChatWithRetry)(MSGS, [], 3, callFn);
        expect(r.choices?.[0]?.message?.content).toBe('ok');
        expect(callFn).toHaveBeenCalledTimes(1);
    });
    it('throws immediately on non-retryable error (no retries)', async () => {
        const callFn = jest.fn().mockRejectedValue(new Error('SYNTAX ERROR not retryable'));
        await expect((0, ChatClient_1.callChatWithRetry)(MSGS, [], 3, callFn)).rejects.toThrow('SYNTAX ERROR');
        expect(callFn).toHaveBeenCalledTimes(1);
    });
    it('retries on ECONNREFUSED and eventually succeeds', async () => {
        const callFn = jest.fn()
            .mockRejectedValueOnce(new Error('ECONNREFUSED'))
            .mockResolvedValueOnce(okResp('recovered'));
        jest.useFakeTimers();
        const promise = (0, ChatClient_1.callChatWithRetry)(MSGS, [], 1, callFn);
        await jest.runAllTimersAsync();
        const r = await promise;
        expect(r.choices?.[0]?.message?.content).toBe('recovered');
        expect(callFn).toHaveBeenCalledTimes(2);
    });
    it('throws after exhausting all retries', async () => {
        // maxRetries=0 → 1 attempt total, no delay, no fake timers needed
        const callFn = jest.fn().mockRejectedValueOnce(new Error('ECONNREFUSED'));
        await expect((0, ChatClient_1.callChatWithRetry)(MSGS, [], 0, callFn)).rejects.toThrow('ECONNREFUSED');
        expect(callFn).toHaveBeenCalledTimes(1);
    });
});
// ── setUsageCallback ──────────────────────────────────────────────────────────
describe('setUsageCallback', () => {
    it('can be set and cleared without throwing', () => {
        expect(() => (0, ChatClient_1.setUsageCallback)(jest.fn())).not.toThrow();
        expect(() => (0, ChatClient_1.setUsageCallback)(null)).not.toThrow();
    });
});
