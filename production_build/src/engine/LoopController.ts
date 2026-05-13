import { Logger, LogLevel } from '../utils/Logger';

const log = new Logger('LoopController', LogLevel.INFO);

export interface LoopState {
  iteration: number;
  readOnlyStreak: number;
  noToolStreak: number;
  done: boolean;
  reason: string;
}

export const LOOP_LIMITS = {
  maxIterations: 40,
  maxReadOnlyStreak: 8,
  maxNoToolStreak: 3,
} as const;

export function createLoopState(): LoopState {
  return { iteration: 0, readOnlyStreak: 0, noToolStreak: 0, done: false, reason: '' };
}

export function checkLoopLimits(state: LoopState): boolean {
  if (state.iteration >= LOOP_LIMITS.maxIterations) {
    state.done = true;
    state.reason = `Max iterations (${LOOP_LIMITS.maxIterations}) reached`;
    log.warn(state.reason);
    return true;
  }
  if (state.readOnlyStreak >= LOOP_LIMITS.maxReadOnlyStreak) {
    state.done = true;
    state.reason = `Read-only streak (${LOOP_LIMITS.maxReadOnlyStreak}) — agent is stuck`;
    log.warn(state.reason);
    return true;
  }
  if (state.noToolStreak >= LOOP_LIMITS.maxNoToolStreak) {
    state.done = true;
    state.reason = `No-tool streak (${LOOP_LIMITS.maxNoToolStreak}) — retries exhausted`;
    log.warn(state.reason);
    return true;
  }
  return false;
}

export function recordToolCall(state: LoopState, isWriteTool: boolean): void {
  state.iteration++;
  state.noToolStreak = 0;
  if (isWriteTool) {
    state.readOnlyStreak = 0;
  } else {
    state.readOnlyStreak++;
  }
}

export function recordNoTool(state: LoopState): void {
  state.iteration++;
  state.noToolStreak++;
}
