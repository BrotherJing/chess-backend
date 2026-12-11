import { rules } from '../rules';
import {
  DomainError, PLAYER_SLOTS, cloneSnapshot, isPresent, otherPlayer,
  type GameConfig, type MockCommand, type MockGameSnapshot, type MockPlayer, type PlayerSlot,
} from './types';

export interface MockTransitionContext { now: number; whitePlayer: PlayerSlot }

function player(accepted: boolean): MockPlayer {
  return { accepted, agreementCount: 0, color: null, confirmation: null,
    presence: { online: accepted, inRoom: accepted, synced: accepted, sessionVersion: 1 } };
}
export function createMockGame(id: string, config: GameConfig): MockGameSnapshot {
  if (config.relationType === 'friend' && config.agreementMode !== 'none') {
    throw new DomainError('INVALID_CONFIG', '朋友局不能设置情侣约定');
  }
  return { source: 'mock', id, config: { ...config }, status: 'inviting', version: 0,
    colorVersion: 0, confirmationRound: 0, players: { self: player(true), opponent: player(false) },
    swap: null, startEventCount: 0, startedAt: null, pauseReason: null, chess: null };
}
export function bothPresent(game: MockGameSnapshot): boolean {
  return PLAYER_SLOTS.every(slot => isPresent(game.players[slot].presence));
}
export function agreementsReady(game: MockGameSnapshot): boolean {
  return game.config.agreementMode === 'none' || PLAYER_SLOTS.every(slot => {
    const n = game.players[slot].agreementCount;
    return n >= 1 && n <= 2;
  });
}
export function hasValidConfirmation(game: MockGameSnapshot, slot: PlayerSlot): boolean {
  const p = game.players[slot];
  const c = p.confirmation;
  return c !== null && c.colorVersion === game.colorVersion && c.round === game.confirmationRound
    && c.sessionVersion === p.presence.sessionVersion && isPresent(p.presence);
}
function invalidateConfirmations(game: MockGameSnapshot): void {
  game.confirmationRound += 1;
  for (const slot of PLAYER_SLOTS) game.players[slot].confirmation = null;
}
function confirm(game: MockGameSnapshot, slot: PlayerSlot): void {
  game.players[slot].confirmation = { colorVersion: game.colorVersion,
    sessionVersion: game.players[slot].presence.sessionVersion, round: game.confirmationRound };
}
function requireColorPhase(game: MockGameSnapshot, colorVersion: number): void {
  if (game.status !== 'color_confirmation') throw new DomainError('INVALID_STATE', '当前不处于执色确认阶段');
  if (game.colorVersion !== colorVersion) throw new DomainError('STALE_COLOR_VERSION', '执色版本已更新，请重新确认');
}
function advancePreparation(game: MockGameSnapshot, context: MockTransitionContext): void {
  if (game.status === 'preparing' && agreementsReady(game) && bothPresent(game)) {
    game.players[context.whitePlayer].color = 'white';
    game.players[otherPlayer(context.whitePlayer)].color = 'black';
    game.colorVersion += 1;
    game.status = 'color_confirmation';
  }
  if (game.status === 'color_confirmation' && !game.swap && agreementsReady(game)
    && bothPresent(game) && PLAYER_SLOTS.every(slot => hasValidConfirmation(game, slot))) {
    if (game.startEventCount !== 0) throw new DomainError('INVALID_STATE', '模拟开局事件已产生');
    game.status = 'running';
    game.startEventCount = 1;
    game.startedAt = context.now;
    game.chess = rules.create();
  }
}
/** Local preparation simulation + real chess rules; never a production authority or clock. */
export function transitionMockGame(current: MockGameSnapshot, command: MockCommand,
  context: MockTransitionContext): MockGameSnapshot {
  if (command.gameId !== current.id) throw new DomainError('FORBIDDEN', '房间不匹配');
  if (command.expectedVersion !== current.version) throw new DomainError('STALE_VERSION', '房间状态已更新，请重试');
  const game = cloneSnapshot(current);
  const actor = game.players[command.actor];
  const action = command.action;
  switch (action.type) {
    case 'ACCEPT_INVITE':
      if (game.status !== 'inviting' || command.actor !== 'opponent') throw new DomainError('INVALID_STATE', '不能接受此模拟邀请');
      actor.accepted = true;
      game.status = 'preparing';
      break;
    case 'SET_AGREEMENTS_READY':
      if (!['inviting', 'preparing'].includes(game.status) || game.config.agreementMode === 'none') {
        throw new DomainError('INVALID_STATE', '当前无需模拟约定提交');
      }
      if (![0, 1, 2].includes(action.count)) throw new DomainError('INVALID_CONFIG', '每人需要 1–2 条约定');
      actor.agreementCount = action.count;
      break;
    case 'SET_PRESENCE': {
      if (['completed', 'voided', 'terminated'].includes(game.status)) throw new DomainError('INVALID_STATE', '模拟房间已结束');
      const wasPresent = isPresent(actor.presence);
      if (action.synced && (!action.online || !action.inRoom)) throw new DomainError('INVALID_CONFIG', '离线或离开房间时不能完成同步');
      actor.presence = { online: action.online, inRoom: action.inRoom, synced: action.synced,
        sessionVersion: actor.presence.sessionVersion + (wasPresent && (!action.online || !action.inRoom || !action.synced) ? 1 : 0) };
      if (game.status === 'color_confirmation' && !isPresent(actor.presence)) invalidateConfirmations(game);
      if (game.status === 'running' && !isPresent(actor.presence)) {
        game.status = 'paused';
        game.pauseReason = 'presence_lost';
      }
      // Only a previously started demo may resume automatically. Pre-start confirmations never do.
      if (game.status === 'paused' && game.pauseReason === 'presence_lost' && bothPresent(game)) {
        game.status = 'running';
        game.pauseReason = null;
      }
      break;
    }
    case 'CONFIRM_COLOR':
      requireColorPhase(game, action.colorVersion);
      if (game.swap) throw new DomainError('SWAP_PENDING', '请先处理换边申请');
      if (!bothPresent(game)) throw new DomainError('PRESENCE_REQUIRED', '请等待双方回到同一房间并同步');
      confirm(game, command.actor);
      break;
    case 'REQUEST_SWAP':
      requireColorPhase(game, action.colorVersion);
      if (game.swap) throw new DomainError('SWAP_PENDING', '已有待处理换边申请');
      if (!isPresent(actor.presence)) throw new DomainError('PRESENCE_REQUIRED', '请先回到准备房间');
      actor.confirmation = null;
      game.swap = { requestedBy: command.actor, colorVersion: game.colorVersion, round: game.confirmationRound };
      break;
    case 'RESOLVE_SWAP': {
      requireColorPhase(game, action.colorVersion);
      const swap = game.swap;
      if (!swap || swap.requestedBy === command.actor) throw new DomainError('FORBIDDEN', '仅另一位玩家可以处理换边申请');
      if (action.accept) {
        const color = game.players.self.color;
        game.players.self.color = game.players.opponent.color;
        game.players.opponent.color = color;
        game.colorVersion += 1;
        game.players.self.confirmation = null;
        game.players.opponent.confirmation = null;
        // A stale request after presence loss cannot double as a fresh confirmation.
        if (swap.round === game.confirmationRound && bothPresent(game)) {
          for (const slot of PLAYER_SLOTS) confirm(game, slot);
        }
      } else {
        game.players[swap.requestedBy].confirmation = null;
      }
      game.swap = null;
      break;
    }
    case 'MAKE_MOVE': case 'CLAIM_DRAW': case 'RESIGN': case 'OFFER_DRAW': case 'RESOLVE_DRAW': {
      if (!game.chess || !['running', 'paused'].includes(game.status)) throw new DomainError('INVALID_STATE', '当前棋局不能执行走棋操作');
      if (game.status !== 'running' && action.type !== 'RESIGN') throw new DomainError('INVALID_STATE', '棋局已暂停，请恢复后操作');
      if (game.status === 'running' && !bothPresent(game)) throw new DomainError('PRESENCE_REQUIRED', '请先恢复同房间同步');
      if (!actor.color) throw new DomainError('FORBIDDEN', '尚未分配执色');
      const color = actor.color === 'white' ? 'w' : 'b';
      if (action.type === 'MAKE_MOVE') game.chess = rules.play(game.chess, color, action.move);
      else if (action.type === 'CLAIM_DRAW') game.chess = rules.claimDraw(game.chess, color, action.kind, action.intended);
      else if (action.type === 'RESIGN') game.chess = rules.resign(game.chess, color);
      else if (action.type === 'OFFER_DRAW') game.chess = rules.offerDraw(game.chess, color);
      else game.chess = rules.respondDraw(game.chess, color, action.accept);
      if (game.chess.result) { game.status = 'completed'; game.pauseReason = null; }
      break;
    }
    case 'PAUSE_DEMO':
      if (game.status !== 'running') throw new DomainError('INVALID_STATE', '仅运行中的模拟局可暂停');
      game.status = 'paused'; game.pauseReason = 'demo_control';
      break;
    case 'RESUME_DEMO':
      if (game.status !== 'paused') throw new DomainError('INVALID_STATE', '模拟局未暂停');
      if (!bothPresent(game)) throw new DomainError('PRESENCE_REQUIRED', '双方同房间同步后才能恢复模拟');
      game.status = 'running'; game.pauseReason = null;
      break;
  }
  advancePreparation(game, context);
  game.version += 1;
  return game;
}
