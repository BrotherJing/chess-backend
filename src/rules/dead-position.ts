import type { Chess, Color, PieceSymbol, Square } from 'chess.js';

interface Man { square: Square; type: PieceSymbol; color: Color; x: number; y: number }
const opposite = (color: Color): Color => color === 'w' ? 'b' : 'w';
const key = (x: number, y: number): number => y * 8 + x;
const inside = (x: number, y: number): boolean => x >= 0 && x < 8 && y >= 0 && y < 8;
function men(chess: Chess): Man[] {
  return chess.board().flatMap(row => row.flatMap(piece => piece
    ? [{ ...piece, x: piece.square.charCodeAt(0) - 97, y: Number(piece.square[1]) - 1 }] : []));
}

/** A sufficient material proof, not a forced-win evaluator or a general fortress solver. */
export function cannotMateByMaterial(chess: Chess, color: Color): boolean {
  const all = men(chess), own = all.filter(piece => piece.color === color && piece.type !== 'k');
  if (own.length === 0) return true;
  if (own.every(piece => piece.type === 'b')) {
    // Same-complex bishops cannot mate with only kings/queens/rooks/same-complex bishops as blockers.
    const complex = ((own[0]?.x ?? 0) + (own[0]?.y ?? 0)) % 2;
    return all.every(piece => piece.type !== 'p' && piece.type !== 'n'
      && (piece.type !== 'b' || (piece.x + piece.y) % 2 === complex));
  }
  // A lone knight needs a non-queen enemy man to obstruct escape squares in a possible helpmate.
  return own.length === 1 && own[0]?.type === 'n'
    && all.filter(piece => piece.color !== color).every(piece => piece.type === 'k' || piece.type === 'q');
}

/**
 * Sound static proof for sealed pawn barriers, optionally with bishops behind them.
 * Only kings/pawns/bishops are admitted. Every pawn is fixed by another pawn;
 * neither a pawn nor any mobile man can ever make the first pawn capture.
 * Reachability ignores other mobile blockers (a SUPERSET of legal motion).
 * If even this superset cannot give check, no future legal sequence can mate.
 * Returning false means unproved, never "mate is possible". No depth/time guess.
 */
export function isSealedPawnDeadPosition(chess: Chess): boolean {
  const all = men(chess);
  if (chess.isCheck() || all.some(piece => !['k', 'p', 'b'].includes(piece.type))) return false;
  if (chess.fen().split(' ')[3] !== '-') return false; // An en-passant capture could open a barrier.
  const pawns = all.filter(piece => piece.type === 'p');
  if (!pawns.length) return false;
  const occupied = new Map(pawns.map(piece => [key(piece.x, piece.y), piece]));
  const attacks: Record<Color, Set<number>> = { w: new Set(), b: new Set() };
  for (const pawn of pawns) {
    const y = pawn.y + (pawn.color === 'w' ? 1 : -1);
    if (!inside(pawn.x, y) || !occupied.has(key(pawn.x, y))) return false;
    for (const dx of [-1, 1]) if (inside(pawn.x + dx, y)) {
      const target = key(pawn.x + dx, y);
      attacks[pawn.color].add(target);
      if (occupied.get(target)?.color === opposite(pawn.color)) return false;
    }
  }
  const mobile = all.filter(piece => piece.type !== 'p');
  const regions: { man: Man; squares: Set<number>; attacks: Set<number> }[] = [];
  for (const man of mobile) {
    const squares = new Set([key(man.x, man.y)]), attacked = new Set<number>();
    const queue = [...squares];
    const directions = man.type === 'b' ? [[-1, -1], [-1, 1], [1, -1], [1, 1]]
      : [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];
    for (let i = 0; i < queue.length; i += 1) {
      const square = queue[i]!;
      for (const direction of directions) {
        const dx = direction[0]!, dy = direction[1]!;
        for (let step = 1; step <= (man.type === 'b' ? 7 : 1); step += 1) {
          const x = square % 8 + dx * step, y = Math.floor(square / 8) + dy * step;
          if (!inside(x, y)) break;
          const target = key(x, y), pawn = occupied.get(target);
          attacked.add(target);
          const safe = man.type !== 'k' || !attacks[opposite(man.color)].has(target);
          if (pawn) {
            if (pawn.color !== man.color && safe) return false; // A first pawn capture cannot be excluded.
            break;
          }
          if (!safe) continue;
          // An enemy pawn could capture this bishop, changing the supposedly fixed barrier.
          if (attacks[opposite(man.color)].has(target)) return false;
          if (!squares.has(target)) { squares.add(target); queue.push(target); }
        }
      }
    }
    if (attacks[opposite(man.color)].has(key(man.x, man.y))) return false;
    regions.push({ man, squares, attacks: attacked });
  }
  for (const king of regions.filter(region => region.man.type === 'k')) {
    for (const enemy of regions.filter(region => region.man.color !== king.man.color)) {
      if ([...king.squares].some(square => enemy.attacks.has(square))) return false;
    }
  }
  return true;
}

/**
 * Prove short forced trees, e.g. the only evasion captures the last queen and
 * leaves bare kings. EVERY legal branch must reach a proven draw/no-mate leaf.
 * A budget limit, branching frontier or cycle is UNKNOWN (false), never a draw.
 * This is rule adjudication only: no evaluation or suggested move is exposed.
 */
function proveForcedNoMate(chess: Chess, target: Color | null): boolean {
  let remaining = 32;
  const path = new Set<string>();
  function visit(depth: number): boolean {
    if (chess.isInsufficientMaterial() || isSealedPawnDeadPosition(chess)
      || (target !== null && cannotMateByMaterial(chess, target))) return true;
    if (depth >= 8 || remaining-- <= 0) return false;
    const position = chess.fen().split(' ').slice(0, 4).join(' ');
    if (path.has(position)) return false;
    const moves = chess.moves({ verbose: true });
    if (!moves.length) return !chess.isCheck() || (target !== null && opposite(chess.turn()) !== target);
    if (moves.length > 2) return false;
    path.add(position);
    try {
      for (const move of moves) {
        chess.move(move);
        let proved: boolean;
        try { proved = visit(depth + 1); } finally { chess.undo(); }
        if (!proved) return false;
      }
      return true;
    } finally { path.delete(position); }
  }
  return visit(0);
}
export const isForcedDeadPosition = (chess: Chess): boolean => proveForcedNoMate(chess, null);
export const cannotMateAfterForcedLine = (chess: Chess, color: Color): boolean => proveForcedNoMate(chess, color);
