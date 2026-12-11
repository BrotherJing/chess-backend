import type { GameConfig, GameStatus, PieceColor, PlayerSlot } from '../domain';
import type { ChessColor, ChessState, ResultReason } from '../rules';

export type Role = 'cat' | 'rabbit';
export interface PlayerProfile { nickname: string; role: Role }
export interface AccountProfile {
  id: string;
  version: number;
  profile: PlayerProfile | null;
  paired: boolean;
}
export interface Agreement {
  condition: 'win' | 'loss';
  executor: PlayerSlot;
  text: string;
}
export interface RoomPlayer extends PlayerProfile {
  color: PieceColor | null;
  online: boolean;
  synced: boolean;
  confirmed: boolean;
  agreementCount: number;
}
export interface RoomClock {
  remainingMs: Record<ChessColor, number | null>;
  runningSide: ChessColor | null;
  serverAt: number;
}
export interface Outcome {
  winner: ChessColor | null;
  reason: ResultReason | 'timeout' | 'voided';
  endedAt: number;
  activeMs: number;
}
export interface RoomView {
  source: 'server';
  id: string;
  version: number;
  config: GameConfig;
  status: GameStatus;
  players: { self: RoomPlayer; opponent: RoomPlayer | null };
  colorVersion: number;
  confirmationRound: number;
  swap: PlayerSlot | null;
  startedAt: number | null;
  chess: ChessState | null;
  clock: RoomClock;
  outcome: Outcome | null;
  voidRequestedBy: PlayerSlot | null;
  agreements: { own: Agreement[]; other: Agreement[] | null };
  opponentId?: string;
  growthUnlocked?: import('./m4').Milestone[];
  invite: { key: string; expiresAt: number; status: 'pending' | 'accepted' | 'declined' | 'cancelled' | 'expired' } | null;
}
export interface InviteView {
  config: GameConfig;
  creator: PlayerProfile;
  version: number;
  expiresAt: number;
  status: NonNullable<RoomView['invite']>['status'];
  owner: boolean;
  roomId: string | null;
}
