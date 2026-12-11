import type { ChessState, DrawClaim, MoveInput, RuleErrorCode } from '../rules';
/** Types describe future boundaries. M2 has no authenticated users or server. */
export type GameStatus = 'inviting' | 'preparing' | 'color_confirmation' | 'running' | 'paused' | 'completed' | 'voided' | 'terminated';
export type RelationType = 'couple' | 'friend';
export type TeachingMode = 'normal' | 'learning';
export type TimeControl = 'unlimited' | '10m' | '15m' | '30m';
export type AgreementMode = 'none' | 'open' | 'blind';
export type PlayerSlot = 'self' | 'opponent';
export type PieceColor = 'white' | 'black';

export interface UserProfile {
  id: string;
  nickname: string;
  mascotId: string | null;
  identitySource: 'guest' | 'mock' | 'wechat';
}
export interface Relationship {
  id: string;
  users: readonly [string, string];
  status: 'active' | 'ended';
}
export interface GameConfig {
  relationType: RelationType;
  teachingMode: TeachingMode;
  timeControl: TimeControl;
  agreementMode: AgreementMode;
}
export interface Presence {
  online: boolean;
  inRoom: boolean;
  synced: boolean;
  sessionVersion: number;
}
export interface ColorConfirmation {
  colorVersion: number;
  sessionVersion: number;
  round: number;
}
export interface MockPlayer {
  accepted: boolean;
  agreementCount: number;
  color: PieceColor | null;
  presence: Presence;
  confirmation: ColorConfirmation | null;
}
export interface MockSwapRequest {
  requestedBy: PlayerSlot;
  colorVersion: number;
  round: number;
}
/** Entire object is synthetic. Contains no agreement text, identity secret or real clock. */
export interface MockGameSnapshot {
  source: 'mock';
  chess: ChessState | null;
  id: string;
  config: GameConfig;
  status: GameStatus;
  version: number;
  colorVersion: number;
  confirmationRound: number;
  players: Record<PlayerSlot, MockPlayer>;
  swap: MockSwapRequest | null;
  startEventCount: number;
  startedAt: number | null;
  pauseReason: 'demo_control' | 'presence_lost' | null;
}
export type MockAction =
  | { type: 'ACCEPT_INVITE' }
  | { type: 'SET_AGREEMENTS_READY'; count: 0 | 1 | 2 }
  | { type: 'SET_PRESENCE'; online: boolean; inRoom: boolean; synced: boolean }
  | { type: 'CONFIRM_COLOR'; colorVersion: number }
  | { type: 'REQUEST_SWAP'; colorVersion: number }
  | { type: 'RESOLVE_SWAP'; colorVersion: number; accept: boolean }
  | { type: 'PAUSE_DEMO' }
  | { type: 'RESUME_DEMO' }
  | { type: 'MAKE_MOVE'; move: MoveInput }
  | { type: 'CLAIM_DRAW'; kind: DrawClaim; intended?: MoveInput }
  | { type: 'RESIGN' }
  | { type: 'OFFER_DRAW' }
  | { type: 'RESOLVE_DRAW'; accept: boolean };
export interface MockCommand {
  requestId: string;
  gameId: string;
  actor: PlayerSlot;
  expectedVersion: number;
  action: MockAction;
}
export type DomainErrorCode = RuleErrorCode | 'INVALID_STATE' | 'STALE_VERSION' | 'STALE_COLOR_VERSION' | 'PRESENCE_REQUIRED' | 'SWAP_PENDING' | 'FORBIDDEN' | 'INVALID_CONFIG';
export class DomainError extends Error {
  constructor(public readonly code: DomainErrorCode, message: string) {
    super(message);
    this.name = 'DomainError';
  }
}
export const PLAYER_SLOTS: readonly PlayerSlot[] = ['self', 'opponent'];
export const otherPlayer = (slot: PlayerSlot): PlayerSlot => slot === 'self' ? 'opponent' : 'self';
export const isPresent = (p: Presence): boolean => p.online && p.inRoom && p.synced;
export function cloneSnapshot(game: MockGameSnapshot): MockGameSnapshot {
  return JSON.parse(JSON.stringify(game)) as MockGameSnapshot;
}
