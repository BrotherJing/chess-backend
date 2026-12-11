import type { TimeControl } from './domain';
import type { ChessColor } from './rules';
import type { Outcome, RoomClock } from './contracts/m3';

export interface Clock {
  remainingMs: Record<ChessColor, number | null>;
  runningSince: number | null;
  activeMs: number;
}

export function newClock(control: TimeControl): Clock {
  const ms = control === 'unlimited' ? null : Number.parseInt(control, 10) * 60_000;
  return { remainingMs: { w: ms, b: ms }, runningSince: null, activeMs: 0 };
}
export function clockView(clock: Clock, side: ChessColor | null, at: number): RoomClock {
  const runningSide = clock.runningSince === null ? null : side;
  const remainingMs = { ...clock.remainingMs };
  if (runningSide && remainingMs[runningSide] !== null)
    remainingMs[runningSide] = Math.max(0, remainingMs[runningSide] - Math.max(0, at - clock.runningSince!));
  return { remainingMs, runningSide, serverAt: at };
}
export function deadline(clock: Clock, side: ChessColor | null): number | null {
  if (clock.runningSince === null || side === null || clock.remainingMs[side] === null) return null;
  return clock.runningSince + clock.remainingMs[side];
}
export function stopClock(clock: Clock, side: ChessColor, at: number): void {
  if (clock.runningSince === null) return;
  const remaining = clock.remainingMs[side];
  const elapsed = Math.min(Math.max(0, at - clock.runningSince), remaining ?? Infinity);
  clock.activeMs += elapsed;
  if (remaining !== null) clock.remainingMs[side] = remaining - elapsed;
  clock.runningSince = null;
}
export function pgnOutcome(pgn: string, outcome: Outcome): string {
  const value = outcome.reason === 'voided' ? '*' : outcome.winner === 'w' ? '1-0' : outcome.winner === 'b' ? '0-1' : '1/2-1/2';
  return pgn.replace(/^\[Result "[^"]+"\]$/m, '[Result "' + value + '"]').replace(/(?:\*|1-0|0-1|1\/2-1\/2)\s*$/, value);
}
