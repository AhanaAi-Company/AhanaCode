import {
  createLoopState,
  checkLoopLimits,
  recordToolCall,
  recordNoTool,
  LOOP_LIMITS,
  LoopState,
} from '../src/engine/LoopController';

describe('createLoopState', () => {
  it('returns zeroed state with done=false', () => {
    const s = createLoopState();
    expect(s).toEqual({ iteration: 0, readOnlyStreak: 0, noToolStreak: 0, done: false, reason: '' });
  });
});

describe('checkLoopLimits', () => {
  let s: LoopState;
  beforeEach(() => { s = createLoopState(); });

  it('returns false for a fresh state', () => {
    expect(checkLoopLimits(s)).toBe(false);
    expect(s.done).toBe(false);
  });

  it('returns true and sets done when maxIterations reached', () => {
    s.iteration = LOOP_LIMITS.maxIterations;
    expect(checkLoopLimits(s)).toBe(true);
    expect(s.done).toBe(true);
    expect(s.reason).toMatch(/Max iterations/);
  });

  it('returns false one iteration below maxIterations', () => {
    s.iteration = LOOP_LIMITS.maxIterations - 1;
    expect(checkLoopLimits(s)).toBe(false);
  });

  it('returns true when maxReadOnlyStreak reached', () => {
    s.readOnlyStreak = LOOP_LIMITS.maxReadOnlyStreak;
    expect(checkLoopLimits(s)).toBe(true);
    expect(s.done).toBe(true);
    expect(s.reason).toMatch(/Read-only streak/);
  });

  it('returns false one below maxReadOnlyStreak', () => {
    s.readOnlyStreak = LOOP_LIMITS.maxReadOnlyStreak - 1;
    expect(checkLoopLimits(s)).toBe(false);
  });

  it('returns true when maxNoToolStreak reached', () => {
    s.noToolStreak = LOOP_LIMITS.maxNoToolStreak;
    expect(checkLoopLimits(s)).toBe(true);
    expect(s.done).toBe(true);
    expect(s.reason).toMatch(/No-tool streak/);
  });

  it('iteration limit takes priority over streak limits', () => {
    s.iteration = LOOP_LIMITS.maxIterations;
    s.readOnlyStreak = LOOP_LIMITS.maxReadOnlyStreak;
    checkLoopLimits(s);
    expect(s.reason).toMatch(/Max iterations/);
  });
});

describe('recordToolCall', () => {
  let s: LoopState;
  beforeEach(() => { s = createLoopState(); });

  it('increments iteration', () => {
    recordToolCall(s, false);
    expect(s.iteration).toBe(1);
  });

  it('always clears noToolStreak', () => {
    s.noToolStreak = 2;
    recordToolCall(s, false);
    expect(s.noToolStreak).toBe(0);
  });

  it('increments readOnlyStreak for non-write tools', () => {
    recordToolCall(s, false);
    expect(s.readOnlyStreak).toBe(1);
    recordToolCall(s, false);
    expect(s.readOnlyStreak).toBe(2);
  });

  it('clears readOnlyStreak for write tools', () => {
    s.readOnlyStreak = 5;
    recordToolCall(s, true);
    expect(s.readOnlyStreak).toBe(0);
  });

  it('does not modify done or reason', () => {
    recordToolCall(s, true);
    expect(s.done).toBe(false);
    expect(s.reason).toBe('');
  });
});

describe('recordNoTool', () => {
  let s: LoopState;
  beforeEach(() => { s = createLoopState(); });

  it('increments both iteration and noToolStreak', () => {
    recordNoTool(s);
    expect(s.iteration).toBe(1);
    expect(s.noToolStreak).toBe(1);
  });

  it('does not touch readOnlyStreak', () => {
    s.readOnlyStreak = 3;
    recordNoTool(s);
    expect(s.readOnlyStreak).toBe(3);
  });

  it('accumulates across multiple calls', () => {
    recordNoTool(s);
    recordNoTool(s);
    expect(s.noToolStreak).toBe(2);
    expect(s.iteration).toBe(2);
  });
});
