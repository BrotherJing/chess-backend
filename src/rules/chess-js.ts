import { Chess, DEFAULT_POSITION, type Move, type Square } from 'chess.js';
import { cannotMateAfterForcedLine, isForcedDeadPosition } from './dead-position';
import { chessFromFen } from './fen';
import { RuleError, type ChessColor, type ChessResult, type ChessState, type DrawClaim,
  type MoveInput, type MoveRecord, type PgnReplay, type Promotion, type RulesAdapter } from './types';

export const INITIAL_FEN = DEFAULT_POSITION;
const opposite = (color: ChessColor): ChessColor => color === 'w' ? 'b' : 'w';
const positionKey = (fen: string): string => fen.split(' ').slice(0, 4).join(' ');
function repetitionCount(chess: Chess, initialFen: string, moves: MoveRecord[]): number {
  const key = positionKey(chess.fen());
  return [initialFen, ...moves.map(move => move.after)].filter(fen => positionKey(fen) === key).length;
}
function record(move: Move, ply: number): MoveRecord {
  return { from: move.from, to: move.to, ...(move.promotion ? { promotion: move.promotion as Promotion } : {}),
    ply, color: move.color, san: move.san, before: move.before, after: move.after };
}
function input(move: MoveInput | Move): MoveInput {
  return { from: move.from, to: move.to, ...(move.promotion ? { promotion: move.promotion as Promotion } : {}) };
}
function moveOn(chess: Chess, move: MoveInput): Move {
  if (!/^[a-h][1-8]$/.test(move.from) || !/^[a-h][1-8]$/.test(move.to)
    || (move.promotion !== undefined && !['q', 'r', 'b', 'n'].includes(move.promotion))) {
    throw new RuleError('ILLEGAL_MOVE', '棋格或升变选择不合法');
  }
  const options = chess.moves({ square: move.from as Square, verbose: true }).filter(item => item.to === move.to);
  if (options.some(item => item.promotion) && !move.promotion) throw new RuleError('PROMOTION_REQUIRED', '请选择升变为后、车、象或马');
  if (!options.some(item => item.promotion === move.promotion)) throw new RuleError('ILLEGAL_MOVE', '这一步不合法，请重新选择');
  try { return chess.move(input(move)); }
  catch { throw new RuleError('ILLEGAL_MOVE', '这一步不合法，请重新选择'); }
}
function live(state: ChessState, actor?: ChessColor): void {
  if (state.result) throw new RuleError('GAME_OVER', '棋局已结束，不能继续操作');
  if (actor !== undefined && state.turn !== actor) throw new RuleError('WRONG_TURN', '尚未轮到这一方走棋');
}
function restore(state: ChessState): Chess {
  const chess = chessFromFen(state.initialFen);
  for (const [index, move] of state.moves.entries()) {
    const actual = record(moveOn(chess, move), index + 1);
    if (actual.san !== move.san || actual.before !== move.before || actual.after !== move.after
      || actual.color !== move.color || actual.ply !== move.ply) throw new RuleError('INVALID_POSITION', '棋谱记录不一致');
  }
  if (chess.fen() !== state.fen || chess.turn() !== state.turn) throw new RuleError('INVALID_POSITION', '棋谱与局面不一致');
  return chess;
}
function snapshot(chess: Chess, initialFen: string, moves: MoveRecord[],
  explicit: ChessResult | null = null, drawOffer: ChessColor | null = null): ChessState {
  const repetitions = repetitionCount(chess, initialFen, moves);
  const halfmoves = Number(chess.fen().split(' ')[4]);
  let result = explicit;
  // Do NOT use isGameOver/isDraw: chess.js includes claim-only threefold/50-move draws.
  if (!result && chess.isCheckmate()) result = { winner: opposite(chess.turn()), reason: 'checkmate' };
  if (!result && chess.isStalemate()) result = { winner: null, reason: 'stalemate' };
  if (!result && chess.isInsufficientMaterial()) result = { winner: null, reason: 'insufficient_material' };
  if (!result && isForcedDeadPosition(chess)) result = { winner: null, reason: 'dead_position' };
  if (!result && repetitions >= 5) result = { winner: null, reason: 'fivefold' };
  if (!result && halfmoves >= 150) result = { winner: null, reason: 'seventy_five_moves' };
  chess.setHeader('Event', 'M2 Local Chess');
  chess.setHeader('Result', result ? (result.winner === 'w' ? '1-0' : result.winner === 'b' ? '0-1' : '1/2-1/2') : '*');
  if (result) chess.setHeader('Termination', result.reason);
  return { initialFen, fen: chess.fen(), pgn: chess.pgn(), turn: chess.turn(), inCheck: chess.isCheck(),
    moves, result, drawOffer: result ? null : drawOffer, repetitions, halfmoves,
    claimable: { threefold: !result && repetitions >= 3, fiftyMoves: !result && halfmoves >= 100 } };
}

/** Platform-independent adapter. A production server must own its state and actor identity. */
export class ChessJsRules implements RulesAdapter {
  create(fen = INITIAL_FEN): ChessState {
    const chess = chessFromFen(fen);
    return snapshot(chess, chess.fen(), []);
  }
  legalMoves(state: ChessState, from: string): MoveInput[] {
    if (state.result || !/^[a-h][1-8]$/.test(from)) return [];
    return restore(state).moves({ square: from as Square, verbose: true }).map(input);
  }
  play(state: ChessState, actor: ChessColor, move: MoveInput): ChessState {
    live(state, actor);
    const chess = restore(state);
    const played = record(moveOn(chess, move), state.moves.length + 1);
    // A move by the recipient declines an outstanding offer. The offerer's move preserves it.
    return snapshot(chess, state.initialFen, [...state.moves, played], null,
      state.drawOffer === actor ? state.drawOffer : null);
  }
  claimDraw(state: ChessState, actor: ChessColor, kind: DrawClaim, intended?: MoveInput): ChessState {
    live(state, actor);
    const probe = restore(state);
    const moves = [...state.moves];
    if (intended) moves.push(record(moveOn(probe, intended), moves.length + 1));
    const valid = kind === 'threefold' ? repetitionCount(probe, state.initialFen, moves) >= 3
      : kind === 'fifty_moves' && Number(probe.fen().split(' ')[4]) >= 100;
    if (!valid) throw new RuleError('DRAW_NOT_CLAIMABLE', '未满足该和棋条件，局面未改变');
    // A correct claim by intended move ends before that move is executed (FIDE 9.2/9.3).
    return snapshot(restore(state), state.initialFen, [...state.moves],
      { winner: null, reason: kind, ...(intended ? { claimedMove: input(intended) } : {}) });
  }
  resign(state: ChessState, actor: ChessColor): ChessState {
    live(state);
    const chess = restore(state), winner = opposite(actor);
    return snapshot(chess, state.initialFen, [...state.moves], cannotMateAfterForcedLine(chess, winner)
      ? { winner: null, reason: 'resignation_no_mating_material' } : { winner, reason: 'resignation' });
  }
  offerDraw(state: ChessState, actor: ChessColor): ChessState {
    live(state);
    if (state.drawOffer) throw new RuleError('INVALID_DRAW_OFFER', '已有待处理提和');
    return snapshot(restore(state), state.initialFen, [...state.moves], null, actor);
  }
  respondDraw(state: ChessState, actor: ChessColor, accept: boolean): ChessState {
    live(state);
    if (!state.drawOffer || state.drawOffer === actor) throw new RuleError('INVALID_DRAW_OFFER', '只能由另一方处理提和');
    if (accept && !(['w', 'b'] as const).every(color => state.moves.some(move => move.color === color))) {
      throw new RuleError('INVALID_DRAW_OFFER', '双方至少各走一步后才能协议和棋');
    }
    return snapshot(restore(state), state.initialFen, [...state.moves], accept ? { winner: null, reason: 'agreement' } : null);
  }
  replayPgn(pgn: string): PgnReplay {
    try {
      if (pgn.length > 200000) throw new Error('PGN too large');
      const imported = new Chess();
      imported.loadPgn(pgn, { strict: true });
      const headers = imported.getHeaders();
      let state = this.create(headers['FEN'] ?? INITIAL_FEN);
      const positions = [state.fen];
      for (const move of imported.history({ verbose: true })) {
        state = this.play(state, state.turn, input(move));
        positions.push(state.fen);
      }
      return { initialFen: state.initialFen, fen: state.fen, moves: state.moves, positions,
        declaredResult: headers['Result'] ?? '*', computedResult: state.result };
    } catch { throw new RuleError('INVALID_POSITION', 'PGN 无效、含非法走法或在自动终局后继续走棋'); }
  }
}
export const rules: RulesAdapter = new ChessJsRules();
