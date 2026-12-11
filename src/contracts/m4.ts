import type { ChessState } from '../rules';
import type { Outcome, PlayerProfile, RoomView } from './m3';

export interface Person extends PlayerProfile {
  id: string;
  avatar: 'default';
}
export const milestones = [
  { id: '20m', ms: 20 * 60_000 },
  { id: '1h', ms: 60 * 60_000 },
  { id: '3h', ms: 3 * 60 * 60_000 },
  { id: '10h', ms: 10 * 60 * 60_000 },
  { id: '30h', ms: 30 * 60 * 60_000 },
] as const;
export type Milestone = typeof milestones[number]['id'];

export interface Growth {
  achievements: Milestone[];
  title: Milestone | null;
}

export interface Couple extends Growth {
  id: string;
  partner: Person;
  boundAt: number;
  completed: number;
  wins: number;
  draws: number;
  losses: number;
  activeMs: number;
}
export interface Archive {
  id: string;
  endedAt: number;
  status: 'pending' | 'retained';
}
export interface ArchiveDetail extends Growth {
  games: ArchivedGame[];
  activeMs: number;
}
export interface ArchivedGame {
  id: string;
  chess: ChessState;
  outcome: Outcome;
  selfColor: 'white' | 'black';
}
export interface SocialView {
  version: number;
  couple: Couple | null;
  friends: Person[];
  blocked: Person[];
  archives: Archive[];
}

export interface GameSummary {
  id: string;
  status: RoomView['status'];
  config: RoomView['config'];
  opponent: PlayerProfile | null;
  updatedAt: number;
}
export interface GamePage {
  games: GameSummary[];
  next: string | null;
}
