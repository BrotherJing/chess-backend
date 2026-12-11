import { Chess, type Square } from 'chess.js';
import { RuleError } from './types';

/** Validate observable FEN invariants; this is not a proof of historical reachability. */
export function chessFromFen(fen: string): Chess {
  try {
    if (typeof fen !== 'string' || fen.length > 200) throw new Error('Invalid FEN input');
    const fields = fen.trim().split(/\s+/);
    if (fields.length !== 6) throw new Error('Expected six FEN fields');
    const half = fields[4]!, full = fields[5]!, rights = fields[2]!;
    if (!/^\d+$/.test(half) || !/^[1-9]\d*$/.test(full)
      || !Number.isSafeInteger(Number(half)) || !Number.isSafeInteger(Number(full))) throw new Error('Invalid FEN counters');
    if (rights !== '-' && (!/^K?Q?k?q?$/.test(rights) || !rights)) throw new Error('Invalid castling flags');
    const chess = new Chess(fields.join(' '));
    const idle = chess.turn() === 'w' ? 'b' : 'w';
    const king = chess.findPiece({ color: idle, type: 'k' })[0];
    if (!king || chess.isAttacked(king, chess.turn())) throw new Error('Non-moving king is in check');
    for (const color of ['w', 'b'] as const) {
      const pieces = chess.board().flat().filter(piece => piece?.color === color);
      if (pieces.length > 16 || pieces.filter(piece => piece?.type === 'p').length > 8) throw new Error('Impossible material count');
      const rank = color === 'w' ? '1' : '8', castling = chess.getCastlingRights(color);
      for (const [side, file] of [['k', 'h'], ['q', 'a']] as const) {
        if (!castling[side]) continue;
        const k = chess.get(('e' + rank) as Square), r = chess.get((file + rank) as Square);
        if (k?.type !== 'k' || k.color !== color || r?.type !== 'r' || r.color !== color) throw new Error('Invalid castling rights');
      }
    }
    // A valid FEN may name an uncapturable EP square, but the double-pushed pawn must exist.
    const ep = fields[3]!;
    if (ep !== '-') {
      const file = ep[0]!, pawnRank = chess.turn() === 'w' ? '5' : '4';
      const originRank = chess.turn() === 'w' ? '7' : '2';
      const pawn = chess.get((file + pawnRank) as Square);
      if (pawn?.type !== 'p' || pawn.color !== idle || chess.get(ep as Square)
        || chess.get((file + originRank) as Square) || Number(half) !== 0) throw new Error('Impossible en-passant history');
    }
    return chess;
  } catch { throw new RuleError('INVALID_POSITION', 'FEN 无效或局面存在明显不合法状态'); }
}
