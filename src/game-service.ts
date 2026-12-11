import { randomUUID } from 'node:crypto';
import type { GameConfig, GameStatus } from './domain';
import type { AccountProfile, Agreement, InviteView, PlayerProfile, Role, RoomPlayer, RoomView } from './contracts/m3';
import type { ArchivedGame, GamePage, SocialView } from './contracts/m4';
import { SocialService, accountId } from './social';
import { hash, randomToken, type Database } from './database';
import { boolean, canonical, object, requestId, requireThat, string, version } from './input';
import { parseGameConfig, parseMoveInput, rules, validateNickname } from './shared';
import type { WeChatIdentity } from './wechat';
import { advance, both, colorAction, endAction, finish, invalidate, newMatch, other, terminal, type Match, type Seat } from './match';
import { clockView, deadline, newClock, pgnOutcome, stopClock } from './clock';

const leaseDuration = 10_000;
interface Lease { user_id: string; room_id: string; digest: string; visit: string; expires_at: number }

const json = <T>(value: unknown): T => (typeof value === 'string' ? JSON.parse(value) as T : value as T);

type InviteState = InviteView['status'];
export interface UserRow { id: string; openid: string; nickname: string | null; role: Role | null; version: number }
export interface RoomState { config: GameConfig; status: GameStatus; creator: PlayerProfile; guest: PlayerProfile | null; match: Match }
export interface RoomRow {
  id: string; creator: string; guest: string | null; target: string | null; invite_key: string;
  invite_state: Exclude<InviteState, 'expired'>; expires_at: number; version: number; state: string;
}

export class GameService {
  readonly social: SocialService | null;
  constructor(readonly db: Database, readonly wechat: WeChatIdentity, readonly now = Date.now, mode: 'm3' | 'm4' = 'm3') {
    this.social = mode === 'm4' ? new SocialService(db) : null;
  }

  private async user(id: string): Promise<UserRow> {
    const user = await this.db.one<UserRow>('SELECT * FROM users WHERE id=?', [id]);
    requireThat(user, 401, 'UNAUTHORIZED', '请重新识别微信身份');
    return user;
  }
  private async partner(user: UserRow): Promise<string | null> {
    if (this.social) return (await this.social.pair(user.id))?.partner ?? null;
    if (!user.role) return null;
    const field = user.role === 'cat' ? 'cat' : 'rabbit';
    const peer = field === 'cat' ? 'rabbit' : 'cat';
    const row = await this.db.one<{ id: string }>(
      `SELECT users.id FROM relationships JOIN users ON users.id=relationships.${peer}
       WHERE relationships.${field}=? AND users.role=? AND users.nickname IS NOT NULL`,
      [user.id, peer]);
    return row ? String(row.id) : null;
  }
  async profile(user: UserRow): Promise<AccountProfile> {
    return { id: user.id, version: user.version, paired: await this.partner(user) !== null,
      profile: user.role && user.nickname ? { role: user.role, nickname: user.nickname } : null };
  }
  async authenticate(authorization: unknown): Promise<UserRow> {
    requireThat(typeof authorization === 'string' && /^Bearer [A-Za-z0-9_-]{43}$/.test(authorization), 401, 'UNAUTHORIZED', '请先识别微信身份');
    const session = await this.db.one<{ user_id: string }>(
      'SELECT user_id FROM sessions WHERE digest=? AND expires_at>?', [hash(authorization.slice(7)), this.now()]);
    requireThat(session, 401, 'UNAUTHORIZED', '会话已失效，请重新识别微信身份');
    return this.user(session.user_id);
  }
  async login(input: unknown) {
    const body = object(input, ['code']);
    const code = string(body.code, /^[A-Za-z0-9_-]{6,256}$/);
    const openid = await this.wechat.identify(code);
    const at = this.now();
    await this.tick(at);
    return this.db.transaction(async () => {
      await this.db.run('INSERT IGNORE INTO users (id,openid) VALUES (?,?)', [randomUUID(), openid]);
      const user = await this.db.one<UserRow>('SELECT * FROM users WHERE openid=?', [openid]);
      requireThat(user, 500, 'INTERNAL', '账号不可用');
      const token = randomToken();
      const expiresAt = this.now() + 7 * 86400_000;
      await this.dropActive(user.id, at, 'session-replaced');
      await this.db.run('DELETE FROM sessions WHERE user_id=? OR expires_at<=?', [user.id, this.now()]);
      await this.db.run('INSERT INTO sessions (digest,user_id,expires_at) VALUES (?,?,?)', [hash(token), user.id, expiresAt]);
      return { token, expiresAt, account: await this.profile(user) };
    });
  }
  private async prior<T>(user: UserRow, id: string, fingerprint: string): Promise<T | undefined> {
    const previous = await this.db.one<{ fingerprint: string; response: string }>(
      'SELECT fingerprint,response FROM receipts WHERE user_id=? AND request_id=?', [user.id, id]);
    if (!previous) return;
    requireThat(previous.fingerprint !== 'closed', 409, 'REQUEST_CLOSED', '原请求已确认未提交');
    requireThat(previous.fingerprint === fingerprint, 409, 'REQUEST_ID_REUSED', '请求编号已经使用');
    return JSON.parse(String(previous.response)) as T;
  }
  async write<T>(user: UserRow, id: string, fingerprint: string, operation: () => Promise<T> | T): Promise<T> {
    return this.db.transaction(async () => {
      const previous = await this.prior<T>(user, id, fingerprint);
      if (previous !== undefined) return previous;
      const result = await operation();
      await this.db.run('INSERT INTO receipts (user_id,request_id,fingerprint,response) VALUES (?,?,?,?)',
        [user.id, id, fingerprint, JSON.stringify(result)]);
      return result;
    });
  }
  async receipt(user: UserRow, id: string): Promise<unknown> {
    const result = await this.db.one<{ fingerprint: string; response: string }>(
      'SELECT fingerprint,response FROM receipts WHERE user_id=? AND request_id=?', [user.id, requestId(id)]);
    requireThat(result && result.fingerprint !== 'closed', 404, 'RECEIPT_NOT_FOUND', '暂未查到已提交的请求');
    return JSON.parse(String(result.response)) as unknown;
  }
  async resolveReceipt(user: UserRow, id: string): Promise<{ state: 'committed'; response: unknown } | { state: 'not_committed' }> {
    return this.db.transaction(async () => {
      const result = await this.db.one<{ fingerprint: string; response: string }>(
        'SELECT fingerprint,response FROM receipts WHERE user_id=? AND request_id=?', [user.id, requestId(id)]);
      if (result && result.fingerprint !== 'closed')
        return { state: 'committed', response: JSON.parse(String(result.response)) as unknown };
      if (!result)
        await this.db.run("INSERT INTO receipts (user_id,request_id,fingerprint,response) VALUES (?,?,'closed','null')",
          [user.id, id]);
      return { state: 'not_committed' };
    });
  }
  async completeProfile(authorization: unknown, input: unknown): Promise<AccountProfile> {
    const user = await this.authenticate(authorization);
    const body = object(input, ['requestId', 'expectedVersion', 'nickname', 'role']);
    const id = requestId(body.requestId);
    const expected = version(body.expectedVersion);
    const raw = string(body.nickname, /^[\s\S]{1,4096}$/u);
    const role = string(body.role, /^(cat|rabbit)$/) as Role;
    const name = validateNickname(raw);
    requireThat(name.ok, 400, name.ok ? 'INVALID_INPUT' : name.code, name.ok ? '昵称不合法' : name.message);
    const fingerprint = hash(canonical(['profile', expected, name.value, role]));
    const previous = await this.prior<AccountProfile>(user, id, fingerprint);
    if (previous) return previous;
    requireThat(user.version === expected && !user.role, 409, 'PROFILE_CONFLICT', '资料已存在或版本已更新，请重新读取');
    await this.wechat.checkText(user.openid, name.value, 1);
    return this.write(await this.authenticate(authorization), id, fingerprint, async () => {
      const changed = await this.db.run(
        'UPDATE users SET nickname=?,role=?,version=version+1 WHERE id=? AND version=? AND role IS NULL',
        [name.value, role, user.id, expected]);
      requireThat(changed === 1, 409, 'PROFILE_CONFLICT', '资料已存在或版本已更新，请重新读取');
      return this.profile(await this.user(user.id));
    });
  }
  async changeRole(user: UserRow, input: unknown): Promise<AccountProfile> {
    this.requireSocial();
    const body = object(input, ['role', 'requestId', 'expectedVersion']);
    const role = string(body.role, /^(cat|rabbit)$/);
    const expected = version(body.expectedVersion);
    await this.write(user, requestId(body.requestId), hash(canonical(['role', expected, role])), async () => {
      const changed = await this.db.run(
        'UPDATE users SET role=?,version=version+1 WHERE id=? AND version=? AND nickname IS NOT NULL',
        [role, user.id, expected]);
      requireThat(changed === 1, 409, 'PROFILE_CONFLICT', '资料已更新，请刷新后重试');
      return {};
    });
    return this.profile(await this.user(user.id));
  }
  requireSocial(): SocialService {
    requireThat(this.social, 404, 'NOT_FOUND', '接口不可用');
    return this.social;
  }
  async socialView(user: UserRow): Promise<SocialView> {
    const social = this.requireSocial();
    return social.view(user.id, async pair => {
      const stats = { completed: 0, wins: 0, draws: 0, losses: 0, activeMs: 0 };
      for (const row of await social.pairRooms(pair.id)) {
        const match = this.state(row).match;
        const outcome = match.outcome;
        if (!outcome || outcome.reason === 'voided') continue;
        const color = match.players[row.creator === user.id ? 'creator' : 'guest'].color;
        stats.completed++;

        if (!outcome.winner) stats.draws++;
        else if (outcome.winner === (color === 'white' ? 'w' : 'b')) stats.wins++;
        else stats.losses++;
      }
      stats.activeMs = await social.growthTime(pair.id);
      return stats;
    });
  }
  async pendingInvitations(user: UserRow) {
    const social = this.requireSocial();
    const rows = await this.db.all<RoomRow>(
      "SELECT * FROM rooms WHERE target=? AND invite_state='pending' AND expires_at>? ORDER BY updated_at DESC LIMIT 100",
      [user.id, this.now()]);
    const result: ({ key: string } & InviteView)[] = [];
    for (const row of rows) {
      if (await social.visible(row.id) && !(await social.blocked(row.creator, user.id)))
        result.push({ key: row.invite_key, ...await this.preview(user, row.invite_key) });
    }
    return result;
  }
  async manageSocial(user: UserRow, input: unknown): Promise<SocialView> {
    const social = this.requireSocial();
    const envelope = object(input, ['requestId', 'expectedVersion', 'action', 'id', 'category']);
    const action = string(envelope.action, /^(unbind|retain|delete|remove|block|unblock|report)$/);
    const id = string(envelope.id, accountId);
    const expected = version(envelope.expectedVersion);
    const category = action === 'report' ? string(envelope.category, /^(harassment|inappropriate|other)$/) : undefined;
    const at = this.now();
    if (action === 'unbind') await this.tick(at);
    await this.write(user, requestId(envelope.requestId), hash(canonical(['social', action, id, expected, category ?? null])), async () => {
      await social.assertVersion(user.id, expected);
      if (action === 'unbind') {
        const pair = await social.pair(user.id);
        requireThat(pair?.id === id, 404, 'NOT_FOUND', '情侣关系不可用');
        const rooms = await social.pairRooms(pair.id);
        const archived: ArchivedGame[] = [];
        for (const room of rooms) {
          const state = this.state(room);
          const match = state.match;
          if (state.status === 'completed' && match.chess && match.outcome) {
            const color = match.players[room.creator === pair.partner ? 'creator' : 'guest'].color;
            if (color) archived.push({ id: room.id, selfColor: color, outcome: match.outcome,
              chess: { ...match.chess, pgn: pgnOutcome(match.chess.pgn, match.outcome) } });
          }
          if (!terminal(state.status)) {
            invalidate(state, at);
            state.status = 'terminated';
            for (const player of Object.values(match.players)) player.online = player.synced = false;
            match.voidSeat = null;
            await this.save(room, state, at, 'unbind');
            await this.db.run("UPDATE rooms SET invite_state='cancelled' WHERE id=? AND invite_state='pending'", [room.id]);
            await this.db.run('DELETE FROM active_rooms WHERE room_id=?', [room.id]);
          }
        }
        await social.endPair(pair.id, pair.partner, at,
          { games: archived, ...await social.growth(pair.id), activeMs: await social.growthTime(pair.id) });
        // The retained copy has chess facts only. Clear the original room payload, where
        // identity snapshots and the old invite otherwise survive the access revocation.
        for (const room of rooms) {
          await this.db.run('UPDATE rooms SET state=?,invite_key=? WHERE id=?', ['{}', randomToken(), room.id]);
          await this.db.run('DELETE FROM outcomes WHERE room_id=?', [room.id]);
        }
        await this.db.run('DELETE FROM m4_achievements WHERE couple_id=?', [pair.id]);
        await this.db.run('DELETE FROM m4_growth_games WHERE couple_id=?', [pair.id]);
      } else if (action === 'retain' || action === 'delete') {
        await social.decideArchive(user.id, id, action === 'retain');
      } else if (action === 'remove' || action === 'block' || action === 'unblock' || action === 'report') {
        await social.manageFriend(user.id, id, action, at, category);
      }
      return {};
    });
    return this.socialView(user);
  }
  private async requiredProfile(user: UserRow): Promise<PlayerProfile> {
    const profile = (await this.profile(user)).profile;
    requireThat(profile, 409, 'PROFILE_REQUIRED', '请先完成正式资料设置');
    return profile;
  }
  async roomRow(id: string): Promise<RoomRow> {
    const row = await this.db.one<RoomRow>('SELECT * FROM rooms WHERE id=?', [id]);
    requireThat(row, 404, 'NOT_FOUND', '棋局不可用');
    return row;
  }
  async slot(row: RoomRow, user: UserRow): Promise<'creator' | 'guest'> {
    requireThat(this.social ? await this.social.visible(row.id) : true, 404, 'NOT_FOUND', '棋局不可用');
    requireThat(row.creator === user.id || row.guest === user.id, 404, 'NOT_FOUND', '棋局不可用');
    return row.creator === user.id ? 'creator' : 'guest';
  }
  inviteStatus(row: RoomRow): InviteState {
    return row.invite_state === 'pending' && Number(row.expires_at) <= this.now() ? 'expired' : row.invite_state;
  }
  async view(row: RoomRow, user: UserRow): Promise<RoomView> {
    const slot = await this.slot(row, user);
    const state = this.state(row);
    const match = state.match;
    const player = (seat: Seat): RoomPlayer | null => {
      const profile = state[seat];
      const { color, online, synced, confirmed, agreements } = match.players[seat];
      return profile && { ...profile, color, online, synced, confirmed, agreementCount: agreements.length };
    };
    const self = player(slot);
    requireThat(self, 500, 'INTERNAL', '棋局资料暂不可用');
    const chess = match.chess && match.outcome ? { ...match.chess, pgn: pgnOutcome(match.chess.pgn, match.outcome) } : match.chess;
    const own = match.players[slot].agreements;
    const peer = match.players[other(slot)].agreements;
    const growthUnlocked = this.social && state.status === 'completed' && state.config.relationType === 'couple'
      ? await this.social.unlockedBy(row.id) : undefined;
    return {
      source: 'server', id: row.id, version: row.version, config: state.config, status: state.status,
      players: { self, opponent: player(other(slot)) },
      colorVersion: match.colorVersion, confirmationRound: match.confirmationRound,
      swap: match.swap ? match.swap.seat === slot ? 'self' : 'opponent' : null,
      startedAt: match.startedAt, chess, outcome: match.outcome,
      voidRequestedBy: match.voidSeat ? match.voidSeat === slot ? 'self' : 'opponent' : null,
      clock: clockView(match.clock, chess?.turn ?? null, this.now()),
      agreements: { own, other: state.status === 'completed' || (state.config.agreementMode === 'open' && own.length && peer.length) ? peer : null },
      ...(growthUnlocked !== undefined ? { growthUnlocked } : {}),
      ...(this.social && row.guest ? { opponentId: slot === 'creator' ? row.guest : row.creator } : {}),
      invite: slot === 'creator' ? { key: row.invite_key, expiresAt: Number(row.expires_at), status: this.inviteStatus(row) } : null,
    };
  }
  async create(user: UserRow, input: unknown): Promise<RoomView | { id: string }> {
    const social = this.social;
    const body = object(input, social ? ['requestId', 'config', 'peerId'] : ['requestId', 'config']);
    const config = parseGameConfig(body.config);
    const id = requestId(body.requestId);
    const peer = body.peerId === undefined ? null : string(body.peerId, accountId);
    if (social) requireThat(config.agreementMode === 'none', 400, 'INVALID_INPUT', '当前版本仅支持标准对局设置');
    const fingerprint = hash(canonical(['create', config, ...(social ? [peer] : [])]));
    const result = await this.write<{ id: string } | RoomView>(user, id, fingerprint, async () => {
      const creator = await this.requiredProfile(user);
      const partner = await this.partner(await this.user(user.id));
      let target = config.relationType === 'couple' ? partner : null;
      let actual = config;
      if (social) {
        if (peer) {
          requireThat(peer !== user.id && (await social.isFriend(user.id, peer) || partner === peer) && !(await social.blocked(user.id, peer)),
            404, 'NOT_FOUND', '该邀请不可用');
          target = peer;
          actual = { ...config, relationType: peer === partner ? 'couple' : 'friend' };
        }
      } else requireThat(config.relationType === 'friend' || target, 409, 'RELATIONSHIP_REQUIRED', '情侣局需要有效正式关系，请选择朋友对战');
      const gameId = randomUUID();
      const state: RoomState = { config: actual, status: 'inviting', creator, guest: null, match: newMatch(config.timeControl) };
      const at = this.now();
      await this.db.run(`INSERT INTO rooms
        (id,creator,target,invite_key,expires_at,invite_state,version,state,updated_at) VALUES (?,?,?,?,?,'pending',0,?,?)`,
        [gameId, user.id, target, randomToken(), at + 86400_000, JSON.stringify(state), at]);
      if (social) await social.tagRoom(gameId, actual.relationType === 'couple' ? (await social.pair(user.id))?.id ?? null : null);
      await this.record(gameId, 0, 'create', at, state.status);
      return social ? { id: gameId } : await this.view(await this.roomRow(gameId), user);
    });
    if (social) return this.get(user, (result as { id: string }).id);
    return result as RoomView;
  }
  private async invitation(user: UserRow, key: string): Promise<RoomRow> {
    const row = await this.db.one<RoomRow>('SELECT * FROM rooms WHERE invite_key=?', [string(key, /^[A-Za-z0-9_-]{43}$/)]);
    requireThat(row, 404, 'NOT_FOUND', '邀请不可用');
    requireThat((this.social ? await this.social.visible(row.id) : true) &&
      (row.creator === user.id || !this.social || !(await this.social.blocked(user.id, row.creator))) &&
      (!row.target || [row.creator, row.target].includes(user.id)), 404, 'NOT_FOUND', '邀请不可用');
    if (this.social && row.creator !== user.id && row.invite_state !== 'pending' && row.invite_state !== 'accepted') {
      const declined = row.invite_state === 'declined' && !!(await this.db.one(
        'SELECT 1 AS found FROM m4_invite_declines WHERE room_id=? AND user_id=?', [row.id, user.id]));
      requireThat(declined, 404, 'NOT_FOUND', '邀请不可用');
    }
    requireThat(row.invite_state !== 'accepted' || [row.creator, row.guest].includes(user.id), 404, 'NOT_FOUND', '邀请不可用');
    return row;
  }
  async preview(user: UserRow, key: string): Promise<InviteView> {
    const row = await this.invitation(user, key);
    const state = this.state(row);
    const pair = this.social ? await this.social.pair(user.id) : undefined;
    const config = this.social && pair?.partner === row.creator && row.invite_state === 'pending'
      ? { ...state.config, relationType: 'couple' as const } : state.config;
    return { config, creator: state.creator, version: row.version,
      expiresAt: Number(row.expires_at), status: this.inviteStatus(row), owner: row.creator === user.id,
      roomId: row.creator === user.id || row.guest === user.id ? row.id : null };
  }
  async respond(user: UserRow, key: string, action: 'accept' | 'decline' | 'cancel', input: unknown): Promise<InviteView> {
    const body = object(input, ['requestId', 'expectedVersion']);
    const id = requestId(body.requestId), expected = version(body.expectedVersion);
    const social = this.social;
    const result = await this.write<InviteView | null>(user, id, hash(canonical(['invitation', key, action, expected])), async () => {
      const row = await this.invitation(user, key);
      requireThat((action === 'cancel') === (row.creator === user.id), 403, 'FORBIDDEN', '无权处理该邀请');
      const state = this.state(row);
      if (action === 'accept' && row.guest === user.id && row.invite_state === 'accepted') return social ? null : await this.preview(user, key);
      requireThat(this.inviteStatus(row) === 'pending', 409, 'INVITE_CLOSED', '邀请已处理或过期');
      requireThat(row.version === expected, 409, 'STALE_VERSION', '邀请状态已更新，请重新读取');
      if (action === 'accept') {
        state.guest = await this.requiredProfile(user);
        if (social) {
          const pair = await social.pair(row.creator);
          const existing = await social.gameCouple(row.id);
          let coupleId: string | null = null;
          if (pair?.partner === user.id) {
            requireThat(!existing || pair.id === existing, 409, 'RELATIONSHIP_CONFLICT', '邀请关系已失效');
            coupleId = pair.id;
          } else if (state.config.relationType === 'couple') {
            requireThat(!existing && !pair && !(await social.pair(user.id)), 409, 'RELATIONSHIP_CONFLICT', '双方关系状态已变化，请重新发起邀请');
            coupleId = await social.bind(row.creator, user.id, this.now());
            const competing = await this.db.all<RoomRow>(
              "SELECT * FROM rooms WHERE id<>? AND creator IN (?,?) AND invite_state='pending'",
              [row.id, row.creator, user.id]);
            for (const invitation of competing) {
              const candidate = this.state(invitation);
              if (candidate.config.relationType !== 'couple') continue;
              candidate.status = 'terminated';
              await this.save(invitation, candidate, this.now(), 'relationship-changed');
              await this.db.run("UPDATE rooms SET invite_state='cancelled' WHERE id=?", [invitation.id]);
              await this.db.run('DELETE FROM active_rooms WHERE room_id=?', [invitation.id]);
            }
          }
          state.config = { ...state.config, relationType: coupleId ? 'couple' : 'friend' };
          await social.tagRoom(row.id, coupleId);
        } else requireThat(!row.target || await this.partner(user) === row.creator, 409, 'RELATIONSHIP_REQUIRED', '正式情侣关系不可用');
        state.status = 'preparing';
      }
      else state.status = 'terminated';
      const next = action === 'accept' ? 'accepted' : action === 'cancel' ? 'cancelled' : 'declined';
      const at = this.now();
      await this.db.run('UPDATE rooms SET guest=?,invite_state=?,version=version+1,state=?,updated_at=? WHERE id=?',
        [action === 'accept' ? user.id : null, next, JSON.stringify(state), at, row.id]);
      if (social && action === 'decline')
        await this.db.run('INSERT IGNORE INTO m4_invite_declines (room_id,user_id) VALUES (?,?)', [row.id, user.id]);
      await this.record(row.id, row.version + 1, action, at, state.status);
      if (action !== 'accept') await this.db.run('DELETE FROM active_rooms WHERE room_id=?', [row.id]);
      return social ? null : await this.preview(user, key);
    });
    return result ?? this.preview(user, key);
  }
  state(row: RoomRow): RoomState {
    const state = JSON.parse(row.state) as RoomState;
    state.match ??= newMatch(state.config.timeControl);
    if (!state.match.clock) {
      state.match.clock = newClock(state.config.timeControl);
      if (state.status === 'running') state.match.clock.runningSince = this.now();
    }
    state.match.outcome ??= null;
    state.match.voidSeat ??= null;
    return state;
  }
  private async record(id: string, version: number, kind: string, at: number, status: GameStatus): Promise<void> {
    await this.db.run('INSERT INTO room_events (room_id,version,kind,at,status) VALUES (?,?,?,?,?)',
      [id, version, kind, at, status]);
  }
  private async save(row: RoomRow, state: RoomState, at: number, kind: string): Promise<void> {
    const { clock, chess, outcome } = state.match;
    const changed = await this.db.run('UPDATE rooms SET version=version+1,state=?,updated_at=?,deadline=? WHERE id=? AND version=?',
      [JSON.stringify(state), at, deadline(clock, chess?.turn ?? null), row.id, row.version]);
    requireThat(changed === 1, 409, 'STALE_VERSION', '棋局已更新，请重新读取');
    await this.record(row.id, row.version + 1, kind, at, state.status);
    if (outcome) {
      if (outcome.reason !== 'voided') {
        await this.db.run('INSERT INTO outcomes (room_id,outcome) VALUES (?,?)', [row.id, JSON.stringify(outcome)]);
        if (this.social && row.guest) {
          const pair = await this.social.gameCouple(row.id);
          if (pair) await this.social.settleGrowth(row.id, pair, outcome.activeMs, outcome.endedAt);
          await this.social.complete(row.creator, row.guest, pair);
        }
      }
      await this.db.run('DELETE FROM active_rooms WHERE room_id=?', [row.id]);
    }
  }
  private async active(userId: string): Promise<Lease | undefined> {
    return this.db.one<Lease>('SELECT * FROM active_rooms WHERE user_id=?', [userId]);
  }
  private async dropActive(userId: string, at: number, kind: string): Promise<void> {
    const active = await this.active(userId);
    if (!active) return;
    await this.db.run('DELETE FROM active_rooms WHERE user_id=?', [userId]);
    const row = await this.roomRow(active.room_id);
    const state = this.state(row);
    const player = state.match.players[row.creator === userId ? 'creator' : 'guest'];
    player.online = player.synced = false;
    if (terminal(state.status)) return;
    invalidate(state, at);
    await this.save(row, state, at, kind);
  }
  async recoverAfterRestart(): Promise<void> {
    const at = this.now();
    await this.db.transaction(async () => {
      const leases = await this.db.all<{ room_id: string; expires_at: number | string }>(
        'SELECT room_id, MIN(expires_at) AS expires_at FROM active_rooms GROUP BY room_id');
      for (const lease of leases) {
        const row = await this.roomRow(String(lease.room_id));
        const state = this.state(row);
        await this.db.run('DELETE FROM active_rooms WHERE room_id=?', [row.id]);
        if (terminal(state.status)) continue;
        const cutoff = Math.min(at, Number(lease.expires_at));
        const side = state.match.chess?.turn ?? null;
        const due = deadline(state.match.clock, side);
        if (due !== null && side && due <= cutoff) {
          finish(state, side === 'w' ? 'b' : 'w', 'timeout', due);
          await this.save(row, state, due, 'timeout');
        } else {
          for (const p of Object.values(state.match.players)) p.online = p.synced = false;
          invalidate(state, cutoff);
          await this.save(row, state, cutoff, 'service-restart');
        }
      }
    });
  }
  async tick(at = this.now()): Promise<void> {
    await this.db.transaction(async () => {
      const rows = await this.db.all<RoomRow & { deadline: number | string }>(
        'SELECT * FROM rooms WHERE deadline<=? ORDER BY deadline,id', [at]);
      for (const row of rows) {
        const due = Number(row.deadline);
        const state = this.state(row), side = state.match.chess?.turn;
        requireThat(state.status === 'running' && side, 500, 'INTERNAL', '时钟状态不可用');
        finish(state, side === 'w' ? 'b' : 'w', 'timeout', due);
        await this.save(row, state, due, 'timeout');
      }
      const leases = await this.db.all<{ user_id: string }>(`SELECT active_rooms.user_id FROM active_rooms
        LEFT JOIN sessions ON sessions.digest=active_rooms.digest
        WHERE active_rooms.expires_at<=? OR sessions.digest IS NULL OR sessions.expires_at<=?`, [at, at]);
      for (const { user_id } of leases)
        await this.dropActive(String(user_id), at, 'lease-expired');
    });
  }
  async presence(authorization: string, roomId: string, input: unknown): Promise<RoomView> {
    const body = object(input, ['visit', 'action', 'seenVersion']);
    const visit = requestId(body.visit);
    const action = string(body.action, /^(join|heartbeat|leave)$/);
    const seen = body.seenVersion === undefined ? undefined : version(body.seenVersion);
    const digest = hash(authorization.slice(7));
    const user = await this.authenticate(authorization);
    const at = this.now();
    await this.tick(at);
    return this.db.transaction(async () => {
      let row = await this.roomRow(roomId);
      const seat = await this.slot(row, user);
      const current = this.state(row).status;
      if (terminal(current) || this.social && current === 'inviting') return this.view(row, user);
      const active = await this.active(user.id);
      const sameVisit = active?.room_id === roomId && active.digest === digest && active.visit === visit;
      if (action === 'leave') {
        if (sameVisit) await this.dropActive(user.id, at, 'leave');
        return this.get(user, roomId);
      }
      requireThat(action === 'join' || sameVisit, 409, 'PRESENCE_REQUIRED', '连接已失效，请重新同步房间');
      if (!sameVisit) {
        await this.dropActive(user.id, at, 'switch-room');
        row = await this.roomRow(roomId);
      }
      await this.db.run(`INSERT INTO active_rooms (user_id,room_id,digest,visit,expires_at) VALUES (?,?,?,?,?)
        ON DUPLICATE KEY UPDATE expires_at=VALUES(expires_at)`,
        [user.id, roomId, digest, visit, at + leaseDuration]);
      const state = this.state(row), player = state.match.players[seat];
      const synced = sameVisit && (player.synced || seen === row.version);
      if (!player.online || player.synced !== synced) {
        player.online = true;
        player.synced = synced;
        advance(state, at);
        await this.save(row, state, at, action);
      }
      return this.get(user, roomId);
    });
  }
  private async requireVisit(row: RoomRow, user: UserRow, authorization: string, visit: string, at = this.now()): Promise<Seat> {
    const seat = await this.slot(row, user);
    const active = await this.active(user.id);
    requireThat(active?.room_id === row.id && active.digest === hash(authorization.slice(7)) &&
      active.visit === visit && Number(active.expires_at) > at && this.state(row).match.players[seat].synced,
      409, 'PRESENCE_REQUIRED', '请重新同步房间');
    return seat;
  }
  async command(authorization: string, roomId: string, input: unknown): Promise<RoomView> {
    const body = object(input, ['requestId', 'expectedVersion', 'visit', 'action']);
    const id = requestId(body.requestId), expected = version(body.expectedVersion), visit = requestId(body.visit);
    const fields = {
      confirm: ['colorVersion'], 'request-swap': ['colorVersion'], 'resolve-swap': ['colorVersion', 'accept'],
      'submit-agreements': ['agreements'], move: ['move'], resign: [], 'offer-draw': [],
      'resolve-draw': ['accept'], 'claim-draw': ['kind', 'intended'], 'request-void': [],
      'resolve-void': ['accept'], 'withdraw-void': [],
    };
    const raw = object(body.action, ['type', ...Object.values(fields).flat()]);
    requireThat(typeof raw.type === 'string' && Object.hasOwn(fields, raw.type), 400, 'INVALID_INPUT', '操作不合法');
    const type = raw.type as keyof typeof fields;
    requireThat(!this.social || type !== 'submit-agreements', 400, 'INVALID_INPUT', '当前版本不接受此操作');
    object(raw, ['type', ...fields[type]]);
    const user = await this.authenticate(authorization);
    const fingerprint = hash(canonical(['command', roomId, expected, raw]));
    const prior = await this.prior<{ roomId: string; version: number }>(user, id, fingerprint);
    if (prior) return this.get(user, roomId);
    let agreements: Agreement[] | undefined;
    if (type === 'submit-agreements') {
      requireThat(Array.isArray(raw.agreements) && raw.agreements.length >= 1 && raw.agreements.length <= 2,
        400, 'INVALID_INPUT', '请提交 1 至 2 项约定');
      agreements = raw.agreements.map(entry => {
        const fields = object(entry, ['condition', 'executor', 'text']);
        const condition = string(fields.condition, /^(win|loss)$/) as Agreement['condition'];
        const executor = string(fields.executor, /^(self|opponent)$/) as Agreement['executor'];
        const text = string(fields.text, /^[\s\S]{1,300}$/u).trim();
        requireThat(text, 400, 'INVALID_INPUT', '请填写约定');
        return { condition, executor, text };
      });
      requireThat(new Set(agreements.map(entry => entry.condition)).size === agreements.length, 400, 'INVALID_INPUT', '每种条件只允许一项约定');
      const row = await this.roomRow(roomId);
      await this.requireVisit(row, user, authorization, visit);
      const config = this.state(row).config;
      requireThat(config.agreementMode !== 'none', 409, 'INVALID_STATE', '本局无需约定');
      for (const agreement of agreements) await this.wechat.checkText(user.openid, agreement.text, 3);
    }
    await this.authenticate(authorization);
    const at = this.now();
    await this.tick(at);
    const receipt = await this.write(user, id, fingerprint, async () => {
      const row = await this.roomRow(roomId);
      const seat = await this.requireVisit(row, user, authorization, visit, at);
      requireThat(row.version === expected, 409, 'STALE_VERSION', '棋局已更新，请重新读取');
      const state = this.state(row);
      if (agreements) {
        requireThat(state.status === 'preparing' && state.config.agreementMode !== 'none', 409, 'INVALID_STATE', '当前不能提交约定');
        state.match.players[seat].agreements = agreements;
      } else if (type === 'move') {
        const { chess, clock } = state.match;
        requireThat(state.status === 'running' && chess && both(state.match), 409, 'INVALID_STATE', '棋局未在进行');
        const next = rules.play(chess, state.match.players[seat].color === 'white' ? 'w' : 'b', parseMoveInput(raw.move));
        stopClock(clock, chess.turn, at);
        state.match.chess = next;
        if (next.result) finish(state, next.result.winner, next.result.reason, at);
        else clock.runningSince = at;
      } else if (type === 'confirm' || type === 'request-swap' || type === 'resolve-swap') {
        colorAction(state, seat, type, version(raw.colorVersion), type === 'resolve-swap' ? boolean(raw.accept) : false);
      } else {
        endAction(state, seat, raw, at);
      }
      advance(state, at);
      await this.save(row, state, at, type);
      return { roomId, version: row.version + 1 };
    });
    return this.get(user, receipt.roomId);
  }
  async options(authorization: string, roomId: string, from: string, expected: number, visit: string) {
    const user = await this.authenticate(authorization), at = this.now();
    await this.tick(at);
    const row = await this.roomRow(roomId);
    const seat = await this.requireVisit(row, user, authorization, requestId(visit), at);
    requireThat(row.version === expected, 409, 'STALE_VERSION', '棋局已更新，请重新选择');
    const state = this.state(row);
    const chess = state.match.chess;
    requireThat(state.status === 'running' && chess && both(state.match), 409, 'INVALID_STATE', '棋局未在进行');
    const color = state.match.players[seat].color === 'white' ? 'w' : 'b';
    requireThat(chess.turn === color, 409, 'WRONG_TURN', '当前不是你的回合');
    return { gameId: roomId, version: row.version, from, moves: rules.legalMoves(chess, string(from, /^[a-h][1-8]$/)) };
  }
  async get(user: UserRow, id: string): Promise<RoomView> { return this.view(await this.roomRow(id), user); }
  async gamePage(user: UserRow, kind: 'active' | 'history', before: string | null): Promise<GamePage> {
    this.requireSocial();
    const cursor = before ? /^(\d{1,16})\.([a-f0-9-]{36})$/.exec(before) : null;
    requireThat(!before || cursor, 400, 'INVALID_INPUT', '分页位置不合法');
    const statuses = kind === 'active' ? "('inviting','preparing','color_confirmation','running','paused')"
      : "('completed','voided','terminated')";
    const limit = cursor ? Number(cursor[1]) : Number.MAX_SAFE_INTEGER;
    const entries = await this.db.all<{
      id: string; creator: string; updated_at: number | string; status: string; config: unknown; host: unknown; peer: unknown;
    }>(`
      SELECT id,creator,updated_at,JSON_UNQUOTE(JSON_EXTRACT(state,'$.status')) AS status,
        JSON_EXTRACT(state,'$.config') AS config,JSON_EXTRACT(state,'$.creator') AS host,
        JSON_EXTRACT(state,'$.guest') AS peer FROM rooms
      WHERE (creator=? OR guest=?) AND NOT EXISTS (SELECT 1 FROM m4_private_rooms WHERE room_id=rooms.id)
        AND JSON_UNQUOTE(JSON_EXTRACT(state,'$.status')) IN ${statuses}
        AND (updated_at<? OR (updated_at=? AND id<?))
      ORDER BY updated_at DESC,id DESC LIMIT 21`,
      [user.id, user.id, limit, limit, cursor?.[2] ?? '~']);
    const games = entries.slice(0, 20).map(entry => {
      const profile = entry.creator === user.id ? entry.peer : entry.host;
      return { id: String(entry.id), status: entry.status as GameStatus, updatedAt: Number(entry.updated_at),
        config: json<GameConfig>(entry.config),
        opponent: profile ? json<PlayerProfile | null>(profile) : null };
    });
    const last = games[games.length - 1];
    return { games, next: entries.length > 20 && last ? last.updatedAt + '.' + last.id : null };
  }
  async list(user: UserRow): Promise<RoomView[]> {
    const visible = this.social ? ' AND NOT EXISTS (SELECT 1 FROM m4_private_rooms WHERE room_id=rooms.id)' : '';
    const rows = await this.db.all<RoomRow>(
      'SELECT * FROM rooms WHERE (creator=? OR guest=?)' + visible + ' ORDER BY updated_at DESC LIMIT 100',
      [user.id, user.id]);
    const result: RoomView[] = [];
    for (const row of rows) result.push(await this.view(row, user));
    return result;
  }
}
