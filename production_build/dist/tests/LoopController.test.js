"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const LoopController_1 = require("../src/engine/LoopController");
describe('createLoopState', () => {
    it('returns zeroed state with done=false', () => {
        const s = (0, LoopController_1.createLoopState)();
        expect(s).toEqual({ iteration: 0, readOnlyStreak: 0, noToolStreak: 0, done: false, reason: '' });
    });
});
describe('checkLoopLimits', () => {
    let s;
    beforeEach(() => { s = (0, LoopController_1.createLoopState)(); });
    it('returns false for a fresh state', () => {
        expect((0, LoopController_1.checkLoopLimits)(s)).toBe(false);
        expect(s.done).toBe(false);
    });
    it('returns true and sets done when maxIterations reached', () => {
        s.iteration = LoopController_1.LOOP_LIMITS.maxIterations;
        expect((0, LoopController_1.checkLoopLimits)(s)).toBe(true);
        expect(s.done).toBe(true);
        expect(s.reason).toMatch(/Max iterations/);
    });
    it('returns false one iteration below maxIterations', () => {
        s.iteration = LoopController_1.LOOP_LIMITS.maxIterations - 1;
        expect((0, LoopController_1.checkLoopLimits)(s)).toBe(false);
    });
    it('returns true when maxReadOnlyStreak reached', () => {
        s.readOnlyStreak = LoopController_1.LOOP_LIMITS.maxReadOnlyStreak;
        expect((0, LoopController_1.checkLoopLimits)(s)).toBe(true);
        expect(s.done).toBe(true);
        expect(s.reason).toMatch(/Read-only streak/);
    });
    it('returns false one below maxReadOnlyStreak', () => {
        s.readOnlyStreak = LoopController_1.LOOP_LIMITS.maxReadOnlyStreak - 1;
        expect((0, LoopController_1.checkLoopLimits)(s)).toBe(false);
    });
    it('returns true when maxNoToolStreak reached', () => {
        s.noToolStreak = LoopController_1.LOOP_LIMITS.maxNoToolStreak;
        expect((0, LoopController_1.checkLoopLimits)(s)).toBe(true);
        expect(s.done).toBe(true);
        expect(s.reason).toMatch(/No-tool streak/);
    });
    it('iteration limit takes priority over streak limits', () => {
        s.iteration = LoopController_1.LOOP_LIMITS.maxIterations;
        s.readOnlyStreak = LoopController_1.LOOP_LIMITS.maxReadOnlyStreak;
        (0, LoopController_1.checkLoopLimits)(s);
        expect(s.reason).toMatch(/Max iterations/);
    });
});
describe('recordToolCall', () => {
    let s;
    beforeEach(() => { s = (0, LoopController_1.createLoopState)(); });
    it('increments iteration', () => {
        (0, LoopController_1.recordToolCall)(s, false);
        expect(s.iteration).toBe(1);
    });
    it('always clears noToolStreak', () => {
        s.noToolStreak = 2;
        (0, LoopController_1.recordToolCall)(s, false);
        expect(s.noToolStreak).toBe(0);
    });
    it('increments readOnlyStreak for non-write tools', () => {
        (0, LoopController_1.recordToolCall)(s, false);
        expect(s.readOnlyStreak).toBe(1);
        (0, LoopController_1.recordToolCall)(s, false);
        expect(s.readOnlyStreak).toBe(2);
    });
    it('clears readOnlyStreak for write tools', () => {
        s.readOnlyStreak = 5;
        (0, LoopController_1.recordToolCall)(s, true);
        expect(s.readOnlyStreak).toBe(0);
    });
    it('does not modify done or reason', () => {
        (0, LoopController_1.recordToolCall)(s, true);
        expect(s.done).toBe(false);
        expect(s.reason).toBe('');
    });
});
describe('recordNoTool', () => {
    let s;
    beforeEach(() => { s = (0, LoopController_1.createLoopState)(); });
    it('increments both iteration and noToolStreak', () => {
        (0, LoopController_1.recordNoTool)(s);
        expect(s.iteration).toBe(1);
        expect(s.noToolStreak).toBe(1);
    });
    it('does not touch readOnlyStreak', () => {
        s.readOnlyStreak = 3;
        (0, LoopController_1.recordNoTool)(s);
        expect(s.readOnlyStreak).toBe(3);
    });
    it('accumulates across multiple calls', () => {
        (0, LoopController_1.recordNoTool)(s);
        (0, LoopController_1.recordNoTool)(s);
        expect(s.noToolStreak).toBe(2);
        expect(s.iteration).toBe(2);
    });
});
