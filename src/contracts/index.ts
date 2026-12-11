import type { MoveInput } from '../rules';
import type { DomainErrorCode, GameConfig, MockAction, MockCommand, MockGameSnapshot } from '../domain';

export type ErrorCode = DomainErrorCode | 'INVALID_INPUT' | 'NOT_FOUND' | 'REQUEST_ID_REUSED' | 'RELATIONSHIP_REQUIRED' | 'NOT_IMPLEMENTED';
export interface ServiceError { code: ErrorCode; message: string }
export interface CommandReceipt {
  source: 'mock'; requestId: string; accepted: boolean; replayed: boolean;
  authoritativeVersion: number | null; snapshot: MockGameSnapshot | null; error: ServiceError | null;
}
/** Read-only options for one exact room version; never a commitment or a best-move hint. */
export interface MoveOptionsQuery { gameId: string; expectedVersion: number; from: string }
export interface MoveOptions { gameId: string; version: number; from: string; moves: MoveInput[] }
/** Future transport description only: no WebSocket connection is created in M2. */
export interface ServerMessage<T = unknown> {
  eventId: string; gameId: string; version: number; serverAt: number; payload: T;
}
export class InputError extends Error {
  readonly code = 'INVALID_INPUT';
  constructor(message: string) { super(message); this.name = 'InputError'; }
}
function record(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new InputError(`${name} 必须为对象`);
  return value as Record<string, unknown>;
}
function onlyKeys(data: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(data).some(key => !keys.includes(key))) throw new InputError('请求包含未定义字段');
}
function choice<T extends string>(value: unknown, values: readonly T[], name: string): T {
  if (typeof value !== 'string' || !values.includes(value as T)) throw new InputError(`${name} 不合法`);
  return value as T;
}
function identifier(value: unknown, name: string): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(value)) throw new InputError(`${name} 格式不合法`);
  return value;
}
function integer(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new InputError(`${name} 必须为非负整数`);
  return value;
}
function boolean(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') throw new InputError(`${name} 必须为布尔值`);
  return value;
}
export function parseGameConfig(value: unknown): GameConfig {
  const data = record(value, '对局配置');
  onlyKeys(data, ['relationType', 'teachingMode', 'timeControl', 'agreementMode']);
  const config: GameConfig = {
    relationType: choice(data.relationType, ['couple', 'friend'], '对战关系'),
    teachingMode: choice(data.teachingMode, ['normal', 'learning'], '对战模式'),
    timeControl: choice(data.timeControl, ['unlimited', '10m', '15m', '30m'], '棋钟'),
    agreementMode: choice(data.agreementMode, ['none', 'open', 'blind'], '约定模式'),
  };
  if (config.relationType === 'friend' && config.agreementMode !== 'none') throw new InputError('朋友局不能设置情侣约定');
  return config;
}
export function parseMoveInput(value: unknown): MoveInput {
  const data = record(value, '走法'); onlyKeys(data, ['from', 'to', 'promotion']);
  if (typeof data.from !== 'string' || typeof data.to !== 'string' || !/^[a-h][1-8]$/.test(data.from) || !/^[a-h][1-8]$/.test(data.to)) throw new InputError('棋格格式不合法');
  return { from: data.from, to: data.to, ...(data.promotion !== undefined ? { promotion: choice(data.promotion, ['q', 'r', 'b', 'n'], '升变') } : {}) };
}
export function parseMoveOptionsQuery(value: unknown): MoveOptionsQuery {
  const data = record(value, '走法查询'); onlyKeys(data, ['gameId', 'expectedVersion', 'from']);
  if (typeof data.from !== 'string' || !/^[a-h][1-8]$/.test(data.from)) throw new InputError('棋格格式不合法');
  return { gameId: identifier(data.gameId, '房间编号'), expectedVersion: integer(data.expectedVersion, '状态版本'), from: data.from };
}
export function parseMockCommand(value: unknown): MockCommand {
  const data = record(value, '命令');
  onlyKeys(data, ['requestId', 'gameId', 'actor', 'expectedVersion', 'action']);
  const payload = record(data.action, '动作');
  const type = choice(payload.type, ['ACCEPT_INVITE', 'SET_AGREEMENTS_READY', 'SET_PRESENCE', 'CONFIRM_COLOR',
    'REQUEST_SWAP', 'RESOLVE_SWAP', 'PAUSE_DEMO', 'RESUME_DEMO', 'MAKE_MOVE', 'CLAIM_DRAW', 'RESIGN', 'OFFER_DRAW', 'RESOLVE_DRAW'], '动作类型');
  let action: MockAction;
  switch (type) {
    case 'MAKE_MOVE':
      onlyKeys(payload, ['type', 'move']); action = { type, move: parseMoveInput(payload.move) }; break;
    case 'CLAIM_DRAW':
      onlyKeys(payload, ['type', 'kind', 'intended']);
      action = { type, kind: choice(payload.kind, ['threefold', 'fifty_moves'], '申请和棋类型'),
        ...(payload.intended !== undefined ? { intended: parseMoveInput(payload.intended) } : {}) }; break;
    case 'RESOLVE_DRAW':
      onlyKeys(payload, ['type', 'accept']); action = { type, accept: boolean(payload.accept, '提和处理') }; break;
    case 'SET_AGREEMENTS_READY': {
      onlyKeys(payload, ['type', 'count']);
      const count = integer(payload.count, '约定数量');
      if (count !== 0 && count !== 1 && count !== 2) throw new InputError('每人只可模拟提交 1–2 条约定');
      action = { type, count }; break;
    }
    case 'SET_PRESENCE':
      onlyKeys(payload, ['type', 'online', 'inRoom', 'synced']);
      action = { type, online: boolean(payload.online, '在线'), inRoom: boolean(payload.inRoom, '同房间'), synced: boolean(payload.synced, '同步') };
      if (action.synced && (!action.online || !action.inRoom)) throw new InputError('同步成功必须同时在线且在房间内');
      break;
    case 'CONFIRM_COLOR': case 'REQUEST_SWAP':
      onlyKeys(payload, ['type', 'colorVersion']);
      action = { type, colorVersion: integer(payload.colorVersion, '执色版本') }; break;
    case 'RESOLVE_SWAP':
      onlyKeys(payload, ['type', 'colorVersion', 'accept']);
      action = { type, colorVersion: integer(payload.colorVersion, '执色版本'), accept: boolean(payload.accept, '换边处理') }; break;
    default:
      onlyKeys(payload, ['type']); action = { type };
  }
  return { requestId: identifier(data.requestId, '请求编号'), gameId: identifier(data.gameId, '房间编号'),
    actor: choice(data.actor, ['self', 'opponent'], '模拟角色'), expectedVersion: integer(data.expectedVersion, '状态版本'), action };
}
