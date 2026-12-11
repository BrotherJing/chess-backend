import { randomInt } from 'node:crypto';
import type { GameConfig, GameStatus, PieceColor } from './domain';
import type { Agreement, Outcome } from './contracts/m3';
import type { ChessColor, ChessState, DrawClaim, MoveInput } from './rules';
import { boolean, requireThat, string } from './input';
import { parseMoveInput, rules } from './shared';
import { newClock, stopClock, type Clock } from './clock';

export type Seat = 'creator' | 'guest';
export const seats: readonly Seat[] = ['creator', 'guest'];
export const other = (seat: Seat): Seat => seat === 'creator' ? 'guest' : 'creator';
export interface Readiness {
  online: boolean;
  synced: boolean;
  color: PieceColor | null;
  confirmed: boolean;
  agreements: Agreement[];
}
export interface Match {
  players: Record<Seat, Readiness>;
  colorVersion: number;
  confirmationRound: number;
  swap: { seat: Seat; round: number } | null;
  startedAt: number | null;
  chess: ChessState | null;
  clock: Clock;
  outcome: Outcome | null;
  voidSeat: Seat | null;
}
export interface MatchRoom { config: GameConfig; status: GameStatus; match: Match }
export const terminal = (status: GameStatus): boolean => ['completed', 'voided', 'terminated'].includes(status);
export const both = (match: Match): boolean => seats.every(seat => present(match.players[seat]));
const present = (player: Readiness): boolean => player.online && player.synced;
const readiness = (): Readiness => ({ online: false, synced: false, color: null, confirmed: false, agreements: [] });
export function newMatch(control: GameConfig['timeControl']): Match {
  return { players: { creator: readiness(), guest: readiness() }, colorVersion: 0,
    confirmationRound: 0, swap: null, startedAt: null, chess: null, clock: newClock(control), outcome: null, voidSeat: null };
}
export function invalidate(room: MatchRoom, at: number): void {
  if (room.status === 'color_confirmation') {
    room.match.confirmationRound++;
    for (const seat of seats) room.match.players[seat].confirmed = false;
  }
  if (room.status === 'running' && room.match.chess) {
    stopClock(room.match.clock, room.match.chess.turn, at);
    room.status = 'paused';
  }
}
export function advance(room: MatchRoom, at: number, chooseWhite = (): Seat => seats[randomInt(2)]!): void {
  const match = room.match;
  if (!both(match)) return;
  if (room.status === 'preparing' && (room.config.agreementMode === 'none' ||
    seats.every(seat => match.players[seat].agreements.length > 0))) {
    const white = chooseWhite();
    match.players[white].color = 'white';
    match.players[other(white)].color = 'black';
    match.colorVersion++;
    room.status = 'color_confirmation';
  }
  if (room.status === 'color_confirmation' && !match.swap && seats.every(seat => match.players[seat].confirmed)) {
    room.status = 'running';
    match.startedAt = at;
    match.chess = rules.create();
    match.clock.runningSince = at;
  }
  if (room.status === 'paused' && !match.voidSeat) {
    room.status = 'running';
    match.clock.runningSince = at;
  }
}
export function colorAction(room: MatchRoom, seat: Seat, type: 'confirm' | 'request-swap' | 'resolve-swap',
  colorVersion: number, accept: boolean): void {
  const { match } = room;
  const player = match.players[seat];
  requireThat(room.status === 'color_confirmation', 409, 'INVALID_STATE', '当前不处于执色确认阶段');
  requireThat(colorVersion === match.colorVersion, 409, 'STALE_COLOR_VERSION', '执色已更新，请重新确认');
  requireThat(present(player), 409, 'PRESENCE_REQUIRED', '请先进入房间并完成同步');
  if (type === 'confirm') {
    requireThat(both(match) && !match.swap, 409, 'PRESENCE_REQUIRED', '请等待双方同步并处理换边申请');
    player.confirmed = true;
  } else if (type === 'request-swap') {
    requireThat(!match.swap, 409, 'SWAP_PENDING', '已有待处理换边申请');
    player.confirmed = false;
    match.swap = { seat, round: match.confirmationRound };
  } else {
    const swap = match.swap;
    requireThat(swap && swap.seat !== seat, 403, 'FORBIDDEN', '仅对方可处理换边申请');
    if (accept) {
      const peer = match.players[other(seat)];
      [player.color, peer.color] = [peer.color, player.color];
      match.colorVersion++;
      player.confirmed = peer.confirmed = swap.round === match.confirmationRound && both(match);
    }
    match.swap = null;
  }
}

export function finish(room: MatchRoom, winner: Outcome['winner'], reason: Outcome['reason'], at: number): void {
  const { clock, chess } = room.match;
  if (chess) stopClock(clock, chess.turn, at);
  room.match.outcome = { winner, reason, endedAt: at, activeMs: reason === 'voided' ? 0 : clock.activeMs };
  room.match.voidSeat = null;
  room.status = reason === 'voided' ? 'voided' : 'completed';
  for (const seat of seats) {
    room.match.players[seat].online = room.match.players[seat].synced = false;
  }
}

export function endAction(room: MatchRoom, seat: Seat, raw: Record<string, unknown>, at: number): void {
  const { match } = room;
  const { chess } = match;
  requireThat(chess && ['running', 'paused'].includes(room.status), 409, 'INVALID_STATE', '当前棋局不能执行此操作');
  const side: ChessColor = match.players[seat].color === 'white' ? 'w' : 'b';
  switch (raw.type) {
    case 'request-void':
      requireThat(!match.voidSeat, 409, 'VOID_PENDING', '已有待处理的作废申请');
      match.voidSeat = seat;
      stopClock(match.clock, chess.turn, at);
      room.status = 'paused';
      return;
    case 'withdraw-void':
      requireThat(match.voidSeat === seat, 403, 'FORBIDDEN', '仅申请人可以撤回');
      match.voidSeat = null;
      return;
    case 'resolve-void':
      requireThat(match.voidSeat && match.voidSeat !== seat, 403, 'FORBIDDEN', '仅对方可以处理作废申请');
      if (boolean(raw.accept)) finish(room, null, 'voided', at);
      else match.voidSeat = null;
      return;
    case 'resign':
      match.chess = rules.resign(chess, side);
      break;
    default:
      requireThat(room.status === 'running' && both(match), 409, 'INVALID_STATE', '请恢复对局后再操作');
      if (raw.type === 'offer-draw') match.chess = rules.offerDraw(chess, side);
      else if (raw.type === 'resolve-draw') match.chess = rules.respondDraw(chess, side, boolean(raw.accept));
      else {
        const kind = string(raw.kind, /^(threefold|fifty_moves)$/) as DrawClaim;
        const intended: MoveInput | undefined = raw.intended === undefined ? undefined : parseMoveInput(raw.intended);
        match.chess = rules.claimDraw(chess, side, kind, intended);
      }
  }
  const result = match.chess.result;
  if (result) finish(room, result.winner, result.reason, at);
}
