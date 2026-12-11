const test = require('node:test');
const assert = require('node:assert/strict');
const { open, reset } = require('./helper');
const { GameService } = require('../.build/game-service');

const identity = {
  async identify(code) { assert.match(code, /^test-/); return code; },
  async checkText(_id, text) { if (text === '拦截昵称') throw Object.assign(new Error('blocked'), { code: 'TEXT_REJECTED' }); },
};
const standard = { relationType: 'friend', teachingMode: 'normal', timeControl: 'unlimited', agreementMode: 'none' };
let serial = 0;
const rid = () => 'm4-fixture-' + ++serial;

async function freshDatabase() {
  const db = await open('m4');
  await reset(db);
  return db;
}

async function fixture(t) {
  let db = await freshDatabase();
  t.after(() => db.close().catch(() => undefined));
  let at = 100_000;
  let service = new GameService(db, identity, () => at, 'm4');
  const users = {}, rows = {};
  for (const [label, nick] of Object.entries({ alice: '棋友甲', bob: '棋友乙', clara: '棋友丙', dave: '棋友丁' })) {
    const auth = 'Bearer ' + (await service.login({ code: 'test-' + label })).token;
    await service.completeProfile(auth, { requestId: rid(), expectedVersion: 0, nickname: nick, role: 'cat' });
    users[label] = auth;
    rows[label] = await service.authenticate(auth);
  }
  const user = label => rows[label];
  const create = async (host, relationType, peerId) => service.create(user(host), {
    requestId: rid(), config: { ...standard, relationType }, ...(peerId ? { peerId } : {}),
  });
  const respond = async (guest, room, action = 'accept', requestId = rid()) =>
    service.respond(user(guest), room.invite.key, action, { requestId, expectedVersion: (await service.preview(user(guest), room.invite.key)).version });
  const get = async (person, id) => service.get(user(person), id);
  const social = async person => service.socialView(user(person));
  const manage = async (person, action, id, extras = {}) => service.manageSocial(user(person), {
    requestId: rid(), expectedVersion: (await social(person)).version, action, id, ...extras,
  });
  const command = async (person, id, action, extras = {}) => service.command(users[person], id, {
    requestId: rid(), expectedVersion: (await get(person, id)).version, visit: 'fixture-visit-' + person, action, ...extras,
  });
  const populate = async (id, host = 'alice', guest = 'bob') => {
    const p = async (name, action) => service.presence(users[name], id, {
      visit: 'fixture-visit-' + name, action, seenVersion: (await get(name, id)).version,
    });
    await p(host, 'join'); await p(guest, 'join'); await p(host, 'heartbeat'); await p(guest, 'heartbeat');
    assert.equal((await get(host, id)).status, 'color_confirmation');
    await command(host, id, { type: 'confirm', colorVersion: (await get(host, id)).colorVersion });
    assert.equal((await get(host, id)).status, 'color_confirmation');
    await command(guest, id, { type: 'confirm', colorVersion: (await get(guest, id)).colorVersion });
    assert.equal((await get(host, id)).status, 'running');
    return { heartbeat: async () => { await p(host, 'heartbeat'); await p(guest, 'heartbeat'); } };
  };
  return { user, users, create, respond, get, social, manage, populate, command, at: () => at, advance: ms => { at += ms; },
    get db() { return db; }, get service() { return service; },
    async restart() {
      await db.close();
      db = await open('m4');
      service = new GameService(db, identity, () => at, 'm4');
      await service.recoverAfterRestart();
    },
  };
}

test('M4 invitation establishes one durable binding, classifies others, and preserves immutable room profile snapshots', async t => {
  const f = await fixture(t);
  const proposal = await f.create('alice', 'couple');
  const conflicting = await f.create('alice', 'couple');
  assert.equal((await f.service.preview(f.user('bob'), proposal.invite.key)).roomId, null);
  // Both attempts target the same write boundary. Only one may bind.
  const results = await Promise.allSettled([
    Promise.resolve().then(() => f.respond('bob', proposal)),
    Promise.resolve().then(() => f.respond('clara', conflicting)),
  ]);
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'rejected']);
  const pair = (await f.social('alice')).couple;
  assert.equal(pair.partner.id, f.user('bob').id);
  assert.equal((await f.social('bob')).couple.id, pair.id);
  assert.equal((await f.social('clara')).couple, null);
  assert.equal((await f.social('alice')).friends.length, 0);
  const invitationForPartner = await f.create('alice', 'friend', f.user('bob').id);
  assert.equal((await f.get('alice', invitationForPartner.id)).config.relationType, 'couple');
  assert.equal((await f.service.pendingInvitations(f.user('bob')))[0].key, invitationForPartner.invite.key);
  await assert.rejects(f.service.preview(f.user('dave'), invitationForPartner.invite.key), { code: 'NOT_FOUND' });
  const inviteForOther = await f.create('alice', 'friend');
  await f.respond('clara', inviteForOther);
  assert.equal((await f.get('alice', inviteForOther.id)).config.relationType, 'friend');
  await assert.rejects(f.service.create(f.user('alice'), { config: { ...standard, relationType: 'couple', agreementMode: 'blind' }, requestId: rid() }),
    { code: 'INVALID_INPUT' });
  const version = f.user('alice').version;
  const edit = { expectedVersion: version, role: 'rabbit', requestId: rid() };
  assert.equal((await f.service.changeRole(f.user('alice'), edit)).profile.role, 'rabbit');
  assert.equal((await f.service.changeRole(f.user('alice'), edit)).version, version + 1);
  await assert.rejects(f.service.changeRole(f.user('alice'), { ...edit, requestId: rid() }), { code: 'PROFILE_CONFLICT' });
  assert.equal((await f.get('alice', proposal.id)).players.self.role, 'cat');
  assert.equal((await f.social('bob')).couple.partner.role, 'rabbit');
  await f.restart();
  assert.equal((await f.social('alice')).couple.id, pair.id);
  assert.equal((await f.get('alice', proposal.id)).players.self.role, 'cat');
});

test('M4 formal results establish one friendship and settle authoritative growth once; voiding writes neither', async t => {
  const f = await fixture(t);
  const voidRoom = await f.create('clara', 'friend');
  await f.respond('dave', voidRoom);
  await f.populate(voidRoom.id, 'clara', 'dave');
  await f.command('clara', voidRoom.id, { type: 'request-void' });
  await f.command('dave', voidRoom.id, { type: 'resolve-void', accept: true });
  assert.equal((await f.social('clara')).friends.length, 0);
  assert.equal((await f.db.one('SELECT count(*) AS total FROM outcomes')).total, 0);
  const room = await f.create('alice', 'couple');
  await f.respond('bob', room);
  const match = await f.populate(room.id);
  assert.equal((await f.social('alice')).friends.length, 0);
  for (let index = 0; index < 150; index++) { f.advance(8000); await match.heartbeat(); }
  const extras = { requestId: rid(), expectedVersion: (await f.get('bob', room.id)).version };
  const first = await f.command('bob', room.id, { type: 'resign' }, extras);
  await f.command('bob', room.id, { type: 'resign' }, extras);
  assert.equal(first.outcome.activeMs, 1_200_000);
  assert.deepEqual((await f.social('alice')).couple.achievements, ['20m']);
  assert.equal((await f.social('bob')).couple.title, '20m');
  assert.equal((await f.social('alice')).couple.wins, 1);
  assert.equal((await f.social('alice')).friends[0].id, f.user('bob').id);
  assert.equal((await f.social('bob')).friends[0].id, f.user('alice').id);
  const again = await f.create('alice', 'friend', f.user('bob').id);
  await f.respond('bob', again);
  await f.populate(again.id);
  const white = (await f.get('alice', again.id)).players.self.color === 'white' ? 'alice' : 'bob';
  const black = white === 'alice' ? 'bob' : 'alice';
  await f.command(white, again.id, { type: 'move', move: { from: 'e2', to: 'e4' } });
  await f.command(black, again.id, { type: 'move', move: { from: 'e7', to: 'e5' } });
  await f.command(white, again.id, { type: 'offer-draw' });
  await f.command(black, again.id, { type: 'resolve-draw', accept: true });
  assert.equal((await f.social('alice')).couple.draws, 1);
  assert.equal((await f.social('alice')).friends.length, 1);
  assert.equal((await f.db.one('SELECT count(*) AS total FROM m4_growth_games')).total, 2);
  await f.restart();
  assert.equal((await f.social('alice')).couple.activeMs, 1_200_000);
  assert.equal((await f.service.gamePage(f.user('alice'), 'history', null)).games.length, 2);
});

test('M4 unlink isolates former history, stops an active game, and allows only the owner to decide and later clear the archive', async t => {
  const f = await fixture(t);
  const a = await f.create('alice', 'couple');
  await f.respond('bob', a);
  await f.populate(a.id);
  await f.command('bob', a.id, { type: 'resign' });
  const friend = await f.create('alice', 'friend');
  await f.respond('clara', friend);
  const active = await f.create('alice', 'couple');
  await f.respond('bob', active);
  await f.populate(active.id);
  const pair = (await f.social('alice')).couple.id;
  const before = (await f.social('alice')).version;
  await assert.rejects(f.manage('alice', 'unbind', pair, { expectedVersion: before - 1 }), { code: 'STALE_VERSION' });
  await f.manage('alice', 'unbind', pair);
  assert.equal((await f.db.one('SELECT COUNT(*) AS total FROM active_rooms WHERE room_id=?', [active.id])).total, 0);
  assert.equal((await f.db.one('SELECT deadline,state FROM rooms WHERE id=?', [active.id])).state, '{}');
  assert.equal((await f.social('alice')).archives.length, 0);
  await assert.rejects(f.get('alice', a.id), { code: 'NOT_FOUND' });
  await assert.rejects(f.get('bob', a.id), { code: 'NOT_FOUND' });
  await assert.rejects(f.service.preview(f.user('alice'), a.invite.key), { code: 'NOT_FOUND' });
  await assert.rejects(f.service.requireSocial().archive(f.user('bob').id, pair), { code: 'NOT_FOUND' });
  await assert.rejects(f.manage('clara', 'retain', pair), { code: 'NOT_FOUND' });
  assert.equal((await f.get('alice', friend.id)).status, 'preparing');
  await f.manage('bob', 'retain', pair);
  const archive = await f.service.requireSocial().archive(f.user('bob').id, pair);
  assert.equal(archive.games[0].id, a.id);
  assert.doesNotMatch(JSON.stringify(archive), /棋友甲|棋友乙|openid|opponentId/);
  await assert.rejects(f.service.requireSocial().archive(f.user('alice').id, pair), { code: 'NOT_FOUND' });
  const newer = await f.create('bob', 'couple');
  await f.respond('dave', newer);
  assert.notEqual((await f.social('bob')).couple.id, pair);
  assert.equal((await f.social('bob')).couple.completed, 0);
  await f.manage('bob', 'delete', pair);
  await assert.rejects(f.service.requireSocial().archive(f.user('bob').id, pair), { code: 'NOT_FOUND' });
  assert((await f.social('bob')).couple);
});

test('M4 friendship management scopes actions and prevents invitation acceptance after blocking', async t => {
  const f = await fixture(t);
  const room = await f.create('alice', 'friend');
  await f.respond('bob', room);
  await f.populate(room.id);
  await f.command('bob', room.id, { type: 'resign' });
  const aid = f.user('alice').id, bid = f.user('bob').id;
  const pending = await f.create('alice', 'friend', bid);
  await assert.rejects(f.manage('clara', 'report', aid, { category: 'other' }), { code: 'NOT_FOUND' });
  await f.manage('bob', 'report', aid, { category: 'harassment' });
  await f.manage('bob', 'report', aid, { category: 'harassment' });
  assert.equal((await f.db.one('SELECT count(*) AS total FROM m4_reports')).total, 1);
  await f.manage('bob', 'block', aid);
  assert.equal((await f.social('alice')).friends.length, 0);
  assert.equal((await f.social('bob')).blocked[0].id, aid);
  assert.equal((await f.service.pendingInvitations(f.user('bob'))).length, 0);
  await assert.rejects(f.respond('bob', pending), { code: 'NOT_FOUND' });
  await assert.rejects(f.create('alice', 'friend', bid), { code: 'NOT_FOUND' });
  assert.equal((await f.get('bob', room.id)).status, 'completed');
  await f.manage('bob', 'unblock', aid);
  assert.equal((await f.social('bob')).friends.length, 0);
});

test('M4 additive schema preserves existing mini-program database rows when opened for checks', async t => {
  const f = await fixture(t);
  const legacy = new GameService(f.db, identity, f.at);
  const game = await legacy.create(f.user('alice'), { requestId: rid(), config: standard });
  assert.equal((await legacy.get(f.user('alice'), game.id)).status, 'inviting');
  assert.equal(legacy.social, null);
  await f.restart();
  assert.equal((await f.get('alice', game.id)).id, game.id);
  assert.equal((await f.db.one('SELECT COUNT(*) AS total FROM users')).total, 4);
});

test('M4 needs a real acceptance version and enforces expiry; an inviting host cannot mutate the invite through presence', async t => {
  const f = await fixture(t);
  const first = await f.create('alice', 'couple');
  assert.equal((await f.service.presence(f.users.alice, first.id, { visit: 'fixture-early-visit', action: 'join' })).version, first.version);
  await assert.rejects(f.service.respond(f.user('bob'), first.invite.key, 'accept',
    { expectedVersion: first.version + 1, requestId: rid() }), { code: 'STALE_VERSION' });
  f.advance(86400_000);
  await assert.rejects(f.respond('bob', first), { code: 'INVITE_CLOSED' });
  assert.equal((await f.social('alice')).couple, null);
});

test('M4 milestones unlock exactly once across all five tiers; pagination keeps tied timestamp rows', async t => {
  const f = await fixture(t);
  const first = await f.create('alice', 'couple');
  await f.respond('bob', first);
  const pair = (await f.social('alice')).couple.id;
  const social = f.service.requireSocial();
  assert.equal(typeof social.settleGrowth, 'function');
  const contributions = [20, 40, 120, 420, 1200];
  for (const [index, mins] of contributions.entries()) {
    const room = await f.create('alice', 'couple');
    await social.settleGrowth(room.id, pair, mins * 60_000, f.at());
    await social.settleGrowth(room.id, pair, mins * 60_000, f.at());
    assert.equal((await social.growth(pair)).achievements.length, index + 1);
  }
  assert.equal((await social.growth(pair)).title, '30h');
  assert.equal(await social.growthTime(pair), 30 * 3600_000);
  for (let i = 0; i < 30; i++) await f.create('alice', 'friend');
  const page1 = await f.service.gamePage(f.user('alice'), 'active', null);
  const page2 = await f.service.gamePage(f.user('alice'), 'active', page1.next);
  assert.equal(page1.games.length, 20);
  const ids = [...page1.games, ...page2.games].map(row => row.id);
  assert.equal(ids.length, 36);
  assert.equal(new Set(ids).size, 36);
  assert.equal(page2.next, null);
  await assert.rejects(f.service.gamePage(f.user('alice'), 'active', 'garbage'), { code: 'INVALID_INPUT' });
});
