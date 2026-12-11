import { randomUUID } from 'node:crypto';
import type { PlayerProfile } from './contracts/m3';
import { milestones, type Archive, type ArchiveDetail, type Growth, type Milestone, type Person, type SocialView } from './contracts/m4';
import type { Database } from './database';
import type { RoomRow } from './game-service';
import { requireThat } from './input';

interface Pair { id: string; bound_at: number; partner: string }
export const accountId = /^[a-f0-9-]{36}$/;
const ordered = (left: string, right: string) => left < right ? [left, right] as const : [right, left] as const;

export class SocialService {
  constructor(private readonly db: Database) {}

  async version(user: string): Promise<number> {
    const row = await this.db.one<{ version: number }>('SELECT version FROM m4_social_versions WHERE user_id=?', [user]);
    return Number(row?.version ?? 0);
  }
  async assertVersion(user: string, expected: number): Promise<void> {
    requireThat(await this.version(user) === expected, 409, 'STALE_VERSION', '状态已更新，请刷新后重试');
  }
  async changed(...users: string[]): Promise<void> {
    for (const user of new Set(users))
      await this.db.run('INSERT INTO m4_social_versions (user_id,version) VALUES (?,1) ON DUPLICATE KEY UPDATE version=version+1', [user]);
  }
  async pair(user: string): Promise<Pair | undefined> {
    return this.db.one<Pair>(`
      SELECT c.id,c.bound_at,peer.user_id AS partner FROM m4_couple_members self
      JOIN m4_couples c ON c.id=self.couple_id
      JOIN m4_couple_members peer ON peer.couple_id=c.id AND peer.user_id<>self.user_id
      WHERE self.user_id=?`, [user]);
  }
  async person(user: string): Promise<Person> {
    const row = await this.db.one<PlayerProfile & { id: string }>(
      'SELECT id,nickname,role FROM users WHERE id=? AND nickname IS NOT NULL AND role IS NOT NULL', [user]);
    requireThat(row, 404, 'NOT_FOUND', '用户资料不可用');
    return { ...row, avatar: 'default' };
  }
  async blocked(left: string, right: string): Promise<boolean> {
    return !!(await this.db.one('SELECT 1 AS found FROM m4_blocks WHERE (owner=? AND peer=?) OR (owner=? AND peer=?)',
      [left, right, right, left]));
  }
  async isFriend(left: string, right: string): Promise<boolean> {
    return !!(await this.db.one('SELECT 1 AS found FROM m4_friends WHERE low=? AND high=?', ordered(left, right)));
  }
  async complete(left: string, right: string, coupleId?: string | null): Promise<void> {
    const becameFriends = !(await this.blocked(left, right))
      && (await this.db.run('INSERT IGNORE INTO m4_friends (low,high) VALUES (?,?)', ordered(left, right))) === 1;
    if (becameFriends || coupleId) await this.changed(left, right);
  }
  async settleGrowth(roomId: string, pair: string, activeMs: number, at: number): Promise<void> {
    const inserted = await this.db.run('INSERT IGNORE INTO m4_growth_games (room_id,couple_id,active_ms) VALUES (?,?,?)',
      [roomId, pair, activeMs]);
    if (inserted === 0) return;
    const total = await this.growthTime(pair);
    for (const tier of milestones)
      if (total >= tier.ms)
        await this.db.run('INSERT IGNORE INTO m4_achievements (couple_id,tier,unlocked_at,room_id) VALUES (?,?,?,?)',
          [pair, tier.id, at, roomId]);
  }
  async unlockedBy(roomId: string): Promise<Milestone[]> {
    const rows = await this.db.all<{ tier: Milestone }>('SELECT tier FROM m4_achievements WHERE room_id=?', [roomId]);
    const values = new Set(rows.map(row => row.tier));
    return milestones.filter(tier => values.has(tier.id)).map(tier => tier.id);
  }
  async growthTime(pair: string): Promise<number> {
    const row = await this.db.one<{ total: number | string }>(
      'SELECT COALESCE(SUM(active_ms),0) AS total FROM m4_growth_games WHERE couple_id=?', [pair]);
    return Number(row?.total ?? 0);
  }
  async growth(pair: string): Promise<Growth> {
    const rows = await this.db.all<{ tier: Milestone }>('SELECT tier FROM m4_achievements WHERE couple_id=?', [pair]);
    const unlocked = new Set(rows.map(row => row.tier));
    const achievements: Milestone[] = milestones.filter(tier => unlocked.has(tier.id)).map(tier => tier.id);
    return { achievements, title: achievements.at(-1) ?? null };
  }
  async bind(left: string, right: string, at: number): Promise<string> {
    requireThat(!(await this.pair(left)) && !(await this.pair(right)), 409, 'RELATIONSHIP_CONFLICT', '双方关系状态已变化，请重新发起邀请');
    const id = randomUUID();
    await this.db.run('INSERT INTO m4_couples (id,bound_at) VALUES (?,?)', [id, at]);
    await this.db.run('INSERT INTO m4_couple_members (user_id,couple_id) VALUES (?,?)', [left, id]);
    await this.db.run('INSERT INTO m4_couple_members (user_id,couple_id) VALUES (?,?)', [right, id]);
    await this.changed(left, right);
    return id;
  }
  async gameCouple(roomId: string): Promise<string | null> {
    const row = await this.db.one<{ couple_id: string | null }>('SELECT couple_id FROM m4_rooms WHERE room_id=?', [roomId]);
    return row?.couple_id ?? null;
  }
  async tagRoom(roomId: string, coupleId: string | null): Promise<void> {
    await this.db.run('INSERT INTO m4_rooms (room_id,couple_id) VALUES (?,?) ON DUPLICATE KEY UPDATE couple_id=VALUES(couple_id)',
      [roomId, coupleId]);
  }
  async pairRooms(coupleId: string): Promise<RoomRow[]> {
    return this.db.all<RoomRow>('SELECT rooms.* FROM m4_rooms JOIN rooms ON rooms.id=m4_rooms.room_id WHERE couple_id=?',
      [coupleId]);
  }
  async visible(roomId: string): Promise<boolean> {
    return !(await this.db.one('SELECT 1 AS found FROM m4_private_rooms WHERE room_id=?', [roomId]));
  }
  async endPair(coupleId: string, peer: string, at: number, detail: ArchiveDetail): Promise<void> {
    const members = await this.db.all<{ user_id: string }>('SELECT user_id FROM m4_couple_members WHERE couple_id=?', [coupleId]);
    await this.db.run('DELETE FROM m4_couple_members WHERE couple_id=?', [coupleId]);
    await this.db.run('INSERT IGNORE INTO m4_private_rooms (room_id) SELECT room_id FROM m4_rooms WHERE couple_id=?', [coupleId]);
    await this.db.run("INSERT INTO m4_archives (id,owner,ended_at,status,games) VALUES (?,?,?,'pending',?)",
      [coupleId, peer, at, JSON.stringify(detail)]);
    await this.changed(...members.map(member => String(member.user_id)));
  }
  async decideArchive(user: string, id: string, retain: boolean): Promise<void> {
    const affected = retain
      ? await this.db.run("UPDATE m4_archives SET status='retained' WHERE id=? AND owner=? AND status='pending'", [id, user])
      : await this.db.run('DELETE FROM m4_archives WHERE id=? AND owner=?', [id, user]);
    requireThat(affected === 1, 404, 'NOT_FOUND', '关系档案不可用');
    await this.changed(user);
  }
  async archive(user: string, id: string): Promise<ArchiveDetail> {
    const row = await this.db.one<{ games: string }>(
      "SELECT games FROM m4_archives WHERE id=? AND owner=? AND status='retained'", [id, user]);
    requireThat(row, 404, 'NOT_FOUND', '关系档案不可用');
    return JSON.parse(row.games) as ArchiveDetail;
  }
  async manageFriend(user: string, peer: string, action: 'remove' | 'block' | 'unblock' | 'report', at: number, category?: string): Promise<void> {
    requireThat(user !== peer, 400, 'INVALID_INPUT', '不能操作本人');
    const isFriend = await this.isFriend(user, peer);
    const isPartner = (await this.pair(user))?.partner === peer;
    const hasPlayed = async (): Promise<boolean> => !!(await this.db.one(
      'SELECT 1 AS found FROM rooms WHERE ((creator=? AND guest=?) OR (guest=? AND creator=?)) LIMIT 1', [user, peer, user, peer]));
    const outgoingBlock = !!(await this.db.one('SELECT 1 AS found FROM m4_blocks WHERE owner=? AND peer=?', [user, peer]));
    requireThat(isFriend || isPartner || outgoingBlock || (action === 'report' || action === 'block') && await hasPlayed(),
      404, 'NOT_FOUND', '该操作不可用');
    if (action === 'report') {
      const changed = await this.db.run('INSERT IGNORE INTO m4_reports (owner,peer,category,created_at) VALUES (?,?,?,?)',
        [user, peer, category!, at]);
      if (changed) await this.changed(user);
      return;
    }
    requireThat(action !== 'block' || !isPartner, 409, 'RELATIONSHIP_CONFLICT', '请先解除情侣关系');
    if (action === 'block') await this.db.run('INSERT IGNORE INTO m4_blocks (owner,peer) VALUES (?,?)', [user, peer]);
    if (action === 'unblock') await this.db.run('DELETE FROM m4_blocks WHERE owner=? AND peer=?', [user, peer]);
    if (action === 'remove' || action === 'block') await this.db.run('DELETE FROM m4_friends WHERE low=? AND high=?', ordered(user, peer));
    await this.changed(user, peer);
  }
  async view(user: string,
    stats: (pair: Pair) => Promise<Pick<NonNullable<SocialView['couple']>, 'completed' | 'wins' | 'draws' | 'losses' | 'activeMs'>>): Promise<SocialView> {
    const pair = await this.pair(user);
    const friends = await this.db.all<{ peer: string }>(
      'SELECT CASE WHEN low=? THEN high ELSE low END AS peer FROM m4_friends WHERE low=? OR high=? ORDER BY peer', [user, user, user]);
    const blocked = await this.db.all<{ peer: string }>('SELECT peer FROM m4_blocks WHERE owner=? ORDER BY peer', [user]);
    const archives = await this.db.all<Archive>(
      'SELECT id,ended_at AS endedAt,status FROM m4_archives WHERE owner=? ORDER BY ended_at DESC', [user]);
    return { version: await this.version(user), couple: pair ? {
      id: pair.id, partner: await this.person(pair.partner), boundAt: Number(pair.bound_at), ...await stats(pair), ...await this.growth(pair.id),
    } : null, friends: await Promise.all(friends.map(row => this.person(String(row.peer)))),
    blocked: await Promise.all(blocked.map(row => this.person(String(row.peer)))), archives };
  }
}
