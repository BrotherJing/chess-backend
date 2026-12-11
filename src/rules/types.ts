export type ChessColor = 'w' | 'b';
export type Promotion = 'q' | 'r' | 'b' | 'n';
export type DrawClaim = 'threefold' | 'fifty_moves';
export interface MoveInput { from: string; to: string; promotion?: Promotion }
export interface MoveRecord extends MoveInput {
  ply: number; color: ChessColor; san: string; before: string; after: string;
}
export type ResultReason = 'checkmate' | 'stalemate' | 'insufficient_material' | 'dead_position' | 'fivefold'
  | 'seventy_five_moves' | DrawClaim | 'resignation' | 'resignation_no_mating_material' | 'agreement';
export interface ChessResult {
  winner: ChessColor | null; reason: ResultReason; claimedMove?: MoveInput;
}
/** Local deterministic chess only. No identity, network, authoritative clock or settlement. */
export interface ChessState {
  initialFen: string; fen: string; pgn: string; turn: ChessColor; inCheck: boolean;
  moves: MoveRecord[]; result: ChessResult | null; drawOffer: ChessColor | null;
  repetitions: number; halfmoves: number; claimable: { threefold: boolean; fiftyMoves: boolean };
}
export type RuleErrorCode = 'ILLEGAL_MOVE' | 'WRONG_TURN' | 'GAME_OVER' | 'PROMOTION_REQUIRED'
  | 'INVALID_POSITION' | 'DRAW_NOT_CLAIMABLE' | 'INVALID_DRAW_OFFER';
export class RuleError extends Error {
  constructor(public readonly code: RuleErrorCode, message: string) { super(message); this.name = 'RuleError'; }
}
export interface PgnReplay {
  initialFen: string; fen: string; positions: string[]; moves: MoveRecord[];
  declaredResult: string; computedResult: ChessResult | null;
}
export interface RulesAdapter {
  create(fen?: string): ChessState;
  legalMoves(state: ChessState, from: string): MoveInput[];
  play(state: ChessState, actor: ChessColor, move: MoveInput): ChessState;
  claimDraw(state: ChessState, actor: ChessColor, kind: DrawClaim, intended?: MoveInput): ChessState;
  resign(state: ChessState, actor: ChessColor): ChessState;
  offerDraw(state: ChessState, actor: ChessColor): ChessState;
  respondDraw(state: ChessState, actor: ChessColor, accept: boolean): ChessState;
  replayPgn(pgn: string): PgnReplay;
}
