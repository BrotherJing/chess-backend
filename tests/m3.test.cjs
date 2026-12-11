const test = require('node:test');
const assert = require('node:assert/strict');
const { open, reset } = require('./helper');
const { GameService } = require('../.build/game-service');
const { httpServer } = require('../.build/http');
const { wechatIdentity } = require('../.build/wechat');

const config = { relationType: 'friend', teachingMode: 'learning', timeControl: '10m', agreementMode: 'none' };
const profile = (id, nickname) => ({ requestId: id, expectedVersion: 0, nickname, role: 'cat' });
const code = name => ({ code: 'trusted-' + name });
const provider = {
  async identify(value) {
    assert.match(value, /^trusted-/);
    return value.slice(8);
  },
  async checkText(openid, text, scene) {
    assert(openid && text);
    assert([1, 3].includes(scene));
  },
};

async function freshDatabase() {
  const db = await open('m3');
  await reset(db);
  return db;
}

test('WeChat provider exchanges the code and fails closed on non-pass moderation', async () => {
  const calls = [];
  const replies = [
    { openid: 'opaque-id', session_key: 'private-value' },
    { access_token: 'access-value', expires_in: 7200 },
    { errcode: 0, result: { suggest: 'review' } },
    { errcode: 0, result: { suggest: 'pass' } },
  ];
  const identity = wechatIdentity('app-for-test', 'test-secret', async (url, init) => {
    calls.push({ path: url.pathname, query: url.searchParams, body: init.body });
    return Response.json(replies.shift());
  });
  assert.equal(await identity.identify('fresh-code'), 'opaque-id');
  await assert.rejects(identity.checkText('opaque-id', '名字', 1), { code: 'TEXT_REJECTED' });
  await identity.checkText('opaque-id', '另一个名字', 1);
  assert.deepEqual(calls.map(call => call.path), ['/sns/jscode2session', '/cgi-bin/token', '/wxa/msg_sec_check', '/wxa/msg_sec_check']);
  assert.equal(calls[0].query.get('js_code'), 'fresh-code');
  assert.equal(calls[0].query.get('secret'), 'test-secret');
  assert.deepEqual(JSON.parse(calls[2].body), { openid: 'opaque-id', content: '名字', scene: 1, version: 2 });
});

test('durable identities, immutable profiles, scoped receipts and 24h invite permissions', async t => {
  let db = await freshDatabase();
  t.after(() => db.close().catch(() => undefined));
  let at = 100;
  let service = new GameService(db, provider, () => at);
  const login = async name => 'Bearer ' + (await service.login(code(name))).token;
  const a = await login('alice');
  const b = await login('bob');
  const c = await login('carol');
  assert.notEqual((await service.authenticate(a)).id, (await service.authenticate(b)).id);
  assert.equal((await service.profile(await service.authenticate(a))).profile, null);
  await assert.rejects(service.authenticate('Bearer ' + 'a'.repeat(43)), { code: 'UNAUTHORIZED' });
  await service.completeProfile(a, profile('create-profile-a', '猫咪👩🏽‍💻'));
  await service.completeProfile(b, profile('create-profile-b', '棋友'));
  await assert.rejects(service.completeProfile(a, profile('create-profile-x', '覆盖资料')), { code: 'PROFILE_CONFLICT' });
  const userA = await service.authenticate(a), userB = await service.authenticate(b);
  await assert.rejects(service.create(userA, { requestId: 'create-couple-a', config: { ...config, relationType: 'couple' } }), { code: 'RELATIONSHIP_REQUIRED' });
  const body = { requestId: 'create-invite-a', config };
  const room = await service.create(userA, body);
  assert.deepEqual(await service.create(userA, body), room);
  await assert.rejects(service.create(userA, { ...body, config: { ...config, timeControl: '15m' } }), { code: 'REQUEST_ID_REUSED' });
  await assert.rejects(service.receipt(userB, body.requestId), { code: 'RECEIPT_NOT_FOUND' });
  await assert.rejects(service.get(userB, room.id), { code: 'NOT_FOUND' });
  assert.equal((await service.preview(userB, room.invite.key)).roomId, null);
  await assert.rejects(service.respond(userA, room.invite.key, 'accept', { requestId: 'accept-own-room', expectedVersion: 0 }), { code: 'FORBIDDEN' });
  const accepted = await service.respond(userB, room.invite.key, 'accept', { requestId: 'accept-invite-b', expectedVersion: 0 });
  assert.equal(accepted.roomId, room.id);
  assert.equal((await service.get(userB, room.id)).players.self.nickname, '棋友');
  assert.equal((await service.get(userB, room.id)).invite, null);
  await assert.rejects(service.preview(await service.authenticate(c), room.invite.key), { code: 'NOT_FOUND' });
  await assert.rejects(service.get(await service.authenticate(c), room.id), { code: 'NOT_FOUND' });
  const expired = await service.create(userA, { ...body, requestId: 'create-invite-x' });
  at += 86400_000;
  assert.equal((await service.preview(userB, expired.invite.key)).status, 'expired');
  await assert.rejects(service.respond(userB, expired.invite.key, 'accept', { requestId: 'accept-expired-x', expectedVersion: 0 }), { code: 'INVITE_CLOSED' });
  await db.close();
  db = await open('m3');
  service = new GameService(db, provider, () => at);
  assert.equal((await service.get(await service.authenticate(b), room.id)).status, 'preparing');
  const newSession = await login('alice');
  assert.equal((await service.authenticate(newSession)).id, userA.id);
  await assert.rejects(service.authenticate(a), { code: 'UNAUTHORIZED' });
});

test('HTTP exposes authenticated profiles and hides upstream credentials', async t => {
  const db = await freshDatabase();
  const server = httpServer(new GameService(db, provider));
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await db.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const unauth = await fetch(origin + '/v1/me');
  assert.equal(unauth.status, 401);
  await unauth.json();
  const auth = await fetch(origin + '/v1/session', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(code('alice')),
  });
  assert.equal(auth.status, 200);
  const session = await auth.json();
  assert.deepEqual(Object.keys(session).sort(), ['account', 'expiresAt', 'token']);
  const me = await fetch(origin + '/v1/me', { headers: { Authorization: 'Bearer ' + session.token } });
  assert.deepEqual(await me.json(), session.account);
});

async function roomFixture(t, overrides = {}) {
  let db = await freshDatabase();
  t.after(() => db.close().catch(() => undefined));
  let now = 100_000;
  let service = new GameService(db, provider, () => now);
  const login = async name => 'Bearer ' + (await service.login(code(name))).token;
  const a = await login('alice'), b = await login('bob');
  await service.completeProfile(a, profile('prepare-profile-a', '猫咪'));
  await service.completeProfile(b, { ...profile('prepare-profile-b', '兔兔'), role: 'rabbit' });
  if (overrides.relationType === 'couple') {
    const alice = await service.authenticate(a), bob = await service.authenticate(b);
    await db.run('INSERT INTO relationships (cat,rabbit) VALUES (?,?)', [alice.id, bob.id]);
  }
  const room = await service.create(await service.authenticate(a), { requestId: 'prepare-invite-a', config: { ...config, ...overrides } });
  const id = room.id;
  await service.respond(await service.authenticate(b), room.invite.key, 'accept', { requestId: 'prepare-accept-b', expectedVersion: room.version });
  let seq = 0;
  const visits = { [a]: 'prepare-visit-a', [b]: 'prepare-visit-b' };
  const get = async auth => service.get(await service.authenticate(auth), id);
  const presence = async (auth, action, seenVersion) => service.presence(auth, id, {
    visit: visits[auth], action, seenVersion: seenVersion === undefined ? (await get(auth)).version : seenVersion });
  const send = async (auth, action, expectedVersion, requestId) => service.command(auth, id,
    { requestId: requestId ?? 'prepare-command-' + ++seq, visit: visits[auth],
      expectedVersion: expectedVersion === undefined ? (await get(auth)).version : expectedVersion, action });
  const color = async (auth, type = 'confirm', extras = {}) =>
    send(auth, { type, colorVersion: (await get(auth)).colorVersion, ...extras });
  const sync = async () => {
    await presence(a, 'join');
    await presence(b, 'join');
    await presence(a, 'heartbeat');
    await presence(b, 'heartbeat');
  };
  return { get db() { return db; }, get service() { return service; }, a, b, id, get, presence, send, color, sync, visits,
    advanceTime: ms => { now += ms; },
    async restart() {
      await db.close();
      db = await open('m3');
      service = new GameService(db, provider, () => now);
      await service.recoverAfterRestart();
    },
  };
}

test('M3B requires a server-observed visit and current synchronization, then starts once immediately', async t => {
  const f = await roomFixture(t);
  const { a, b } = f;
  await f.presence(a, 'join');
  await f.presence(b, 'join');
  assert.equal((await f.get(a)).status, 'preparing');
  await f.presence(a, 'heartbeat', 0);
  assert.equal((await f.get(a)).players.self.synced, false);
  await f.presence(a, 'heartbeat');
  await f.presence(b, 'heartbeat');
  const ready = await f.get(a);
  assert.equal(ready.status, 'color_confirmation');
  assert.notEqual(ready.players.self.color, ready.players.opponent.color);
  await assert.rejects(f.send(b, { type: 'confirm', colorVersion: 0 }), { code: 'STALE_COLOR_VERSION' });
  await f.color(a);
  assert.equal((await f.get(a)).startedAt, null);
  const before = await f.get(b);
  const action = { type: 'confirm', colorVersion: before.colorVersion };
  const started = await f.send(b, action, before.version, 'confirm-ready-b');
  assert.equal(started.status, 'running');
  assert.equal(started.chess.moves.length, 0);
  assert.equal(started.startedAt, 100_000);
  assert.deepEqual(await f.send(b, action, before.version, 'confirm-ready-b'), started);
});

test('M3B rejects stale confirmations after lease loss and preserves valid non-requester confirmation on refusal', async t => {
  const f = await roomFixture(t);
  const { a, b } = f;
  await f.sync();
  await f.color(a);
  await f.color(b, 'request-swap');
  await assert.rejects(f.color(b, 'resolve-swap', { accept: true }), { code: 'FORBIDDEN' });
  await f.color(a, 'resolve-swap', { accept: false });
  assert.equal((await f.get(a)).players.self.confirmed, true);
  assert.equal((await f.get(a)).players.opponent.confirmed, false);
  await f.color(b, 'request-swap');
  const oldRound = (await f.get(a)).confirmationRound;
  f.advanceTime(5000);
  await f.presence(a, 'heartbeat');
  f.advanceTime(5000);
  await f.service.tick();
  assert((await f.get(a)).confirmationRound > oldRound);
  await f.color(a, 'resolve-swap', { accept: true });
  await f.presence(b, 'join');
  await f.presence(b, 'heartbeat');
  assert.equal((await f.get(a)).status, 'color_confirmation');
  assert.equal((await f.get(a)).players.self.confirmed, false);
  await f.color(a);
  await f.color(b);
  assert.equal((await f.get(a)).status, 'running');
});

test('M3B enforces two moderated agreements for blind setup, hides their contents and honors agreed swap', async t => {
  const f = await roomFixture(t, { relationType: 'couple', agreementMode: 'blind' });
  await f.sync();
  await f.send(f.a, { type: 'submit-agreements', agreements: [{ condition: 'win', text: '一起吃饭', executor: 'opponent' }] });
  assert.equal((await f.get(f.a)).status, 'preparing');
  assert.equal((await f.get(f.b)).players.opponent.agreementCount, 1);
  assert.equal((await f.get(f.b)).agreements.other, null);
  await f.send(f.b, { type: 'submit-agreements', agreements: [{ condition: 'loss', text: '选一首歌', executor: 'self' }] });
  const before = (await f.get(f.a)).players.self.color;
  await f.color(f.a, 'request-swap');
  await f.color(f.b, 'resolve-swap', { accept: true });
  assert.equal((await f.get(f.a)).status, 'running');
  assert.notEqual((await f.get(f.a)).players.self.color, before);
  assert.equal((await f.get(f.a)).agreements.other, null);
});

async function startMatch(f) {
  await f.sync();
  await f.color(f.a);
  await f.color(f.b);
  return (await f.get(f.a)).players.self.color === 'white' ? [f.a, f.b] : [f.b, f.a];
}

test('M3C two HTTP clients see the same accepted move; racing writes and retries apply it once', async t => {
  const f = await roomFixture(t);
  const [white, black] = await startMatch(f);
  const server = httpServer(f.service);
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/v1/games/' + f.id;
  const headers = auth => ({ Authorization: auth, 'Content-Type': 'application/json' });
  const v = (await f.get(white)).version;
  const options = await fetch(url + '?after=' + (v - 1), { headers: headers(black) });
  assert.equal((await options.json()).version, v);
  const waiting = fetch(url + '?after=' + v, { headers: headers(black) }).then(r => r.json());
  const post = async (auth, requestId, from, to) => {
    const r = await fetch(url + '/commands', { method: 'POST', headers: headers(auth),
      body: JSON.stringify({ requestId, expectedVersion: v, visit: f.visits[auth], action: { type: 'move', move: { from, to } } }) });
    return { status: r.status, data: await r.json() };
  };
  assert.equal((await post(black, 'move-wrong-turn', 'e7', 'e5')).data.code, 'WRONG_TURN');
  const results = await Promise.all([post(white, 'race-move-one', 'e2', 'e4'), post(white, 'race-move-two', 'd2', 'd4')]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const winner = results.findIndex(r => r.status === 200);
  const accepted = results[winner].data;
  const opponent = await waiting;
  assert.equal(accepted.chess.fen, opponent.chess.fen);
  assert.equal(opponent.chess.moves.length, 1);
  const duplicate = await (winner === 0 ? post(white, 'race-move-one', 'e2', 'e4') : post(white, 'race-move-two', 'd2', 'd4'));
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.data.chess.moves.length, 1);
  assert.equal((await f.service.receipt(await f.service.authenticate(white), winner === 0 ? 'race-move-one' : 'race-move-two')).version, v + 1);
});

test('M3C 10-minute clock freezes at detected disconnection; rejoin preserves moves and charges only the running side', async t => {
  const f = await roomFixture(t);
  const [white, black] = await startMatch(f);
  f.advanceTime(1000);
  await f.send(white, { type: 'move', move: { from: 'e2', to: 'e4' } });
  assert.deepEqual((await f.get(white)).clock.remainingMs, { w: 599_000, b: 600_000 });
  f.advanceTime(5000);
  await f.presence(white, 'heartbeat');
  f.advanceTime(4000);
  await f.service.tick();
  assert.equal((await f.get(white)).status, 'paused');
  const paused = (await f.get(white)).clock.remainingMs;
  assert.equal(paused.b, 591_000);
  f.advanceTime(20 * 60_000);
  await f.service.tick();
  assert.deepEqual((await f.get(white)).clock.remainingMs, paused);
  await f.sync();
  assert.equal((await f.get(black)).status, 'running');
  assert.equal((await f.get(black)).chess.moves[0].san, 'e4');
  f.advanceTime(1000);
  assert.equal((await f.get(white)).clock.remainingMs.b, paused.b - 1000);
});

test('M3C supports all time settings and resolves a due clock ahead of a later disconnection', async t => {
  const { newClock } = require('../.build/clock');
  for (const [limit, ms] of [['unlimited', null], ['10m', 600_000], ['15m', 900_000], ['30m', 1_800_000]])
    assert.deepEqual(newClock(limit).remainingMs, { w: ms, b: ms });
  const f = await roomFixture(t);
  await startMatch(f);
  for (let elapsed = 0; elapsed < 590_000; elapsed += 5000) {
    f.advanceTime(5000);
    await f.presence(f.a, 'heartbeat');
    await f.presence(f.b, 'heartbeat');
  }
  f.advanceTime(10_000);
  await f.service.tick();
  const { outcome, status, chess, clock } = await f.get(f.a);
  assert.equal(status, 'completed');
  assert.equal(outcome.reason, 'timeout');
  assert.equal(outcome.winner, 'b');
  assert.equal(outcome.activeMs, 600_000);
  assert.equal(clock.remainingMs.w, 0);
  assert.equal(clock.runningSide, null);
  assert.match(chess.pgn, /0-1$/);
  await f.service.tick();
  assert.equal((await f.db.one('SELECT count(*) AS n FROM outcomes')).n, 1);
});

test('M3D keeps one active room per account, settles a formal draw once and rejects later writes', async t => {
  const f = await roomFixture(t);
  const [white, black] = await startMatch(f);
  await f.send(white, { type: 'move', move: { from: 'e2', to: 'e4' } });
  await f.send(black, { type: 'move', move: { from: 'e7', to: 'e5' } });
  const userA = await f.service.authenticate(f.a), userB = await f.service.authenticate(f.b);
  const second = await f.service.create(userA, { requestId: 'second-room-creation', config });
  await f.service.respond(userB, second.invite.key, 'accept', { requestId: 'second-room-accepted', expectedVersion: second.version });
  await f.service.presence(f.a, second.id, { action: 'join', visit: 'second-room-visit' });
  assert.equal((await f.get(f.a)).status, 'paused');
  assert.equal((await f.db.one('SELECT count(*) AS n FROM active_rooms WHERE user_id=?', [userA.id])).n, 1);
  await f.presence(f.a, 'leave');
  assert.equal((await f.db.one('SELECT room_id FROM active_rooms WHERE user_id=?', [userA.id])).room_id, second.id);
  await f.presence(f.a, 'join');
  await f.presence(f.a, 'heartbeat');
  await f.send(white, { type: 'offer-draw' });
  const version = (await f.get(black)).version;
  const result = await f.send(black, { type: 'resolve-draw', accept: true }, version, 'final-draw-approval');
  assert.equal(result.status, 'completed');
  assert.equal(result.outcome.reason, 'agreement');
  assert.deepEqual((await f.get(white)).outcome, result.outcome);
  assert.deepEqual((await f.send(black, { type: 'resolve-draw', accept: true }, version, 'final-draw-approval')).outcome, result.outcome);
  assert.equal((await f.db.one('SELECT count(*) AS n FROM outcomes')).n, 1);
  await assert.rejects(f.send(white, { type: 'request-void' }), { code: 'PRESENCE_REQUIRED' });
});

test('M3D void waits for the opponent, freezes both clocks and never records a formal outcome', async t => {
  const f = await roomFixture(t, { relationType: 'couple', agreementMode: 'blind' });
  await f.sync();
  for (const auth of [f.a, f.b]) await f.send(auth, { type: 'submit-agreements',
    agreements: [{ condition: 'win', text: '一起听歌', executor: 'self' }] });
  await f.color(f.a);
  await f.color(f.b);
  f.advanceTime(1500);
  await f.send(f.a, { type: 'request-void' });
  assert.equal((await f.get(f.b)).voidRequestedBy, 'opponent');
  const time = (await f.get(f.a)).clock.remainingMs;
  f.advanceTime(3000);
  assert.deepEqual((await f.get(f.a)).clock.remainingMs, time);
  await assert.rejects(f.send(f.a, { type: 'resolve-void', accept: true }), { code: 'FORBIDDEN' });
  await f.send(f.b, { type: 'resolve-void', accept: false });
  assert.equal((await f.get(f.a)).status, 'running');
  await f.send(f.a, { type: 'request-void' });
  await f.send(f.b, { type: 'resolve-void', accept: true });
  const game = await f.get(f.a);
  assert.equal(game.status, 'voided');
  assert.equal(game.outcome.activeMs, 0);
  assert.equal(game.outcome.winner, null);
  assert.equal(game.agreements.other, null);
  assert.equal((await f.db.one('SELECT count(*) AS n FROM outcomes')).n, 0);
});

test('M3D unknown-result resolution fences a late request and retains a committed one', async t => {
  const f = await roomFixture(t);
  const user = await f.service.authenticate(f.a);
  const id = 'fenced-create-request';
  assert.deepEqual(await f.service.resolveReceipt(user, id), { state: 'not_committed' });
  await assert.rejects(f.service.create(user, { requestId: id, config }), { code: 'REQUEST_CLOSED' });
  const accepted = await f.service.resolveReceipt(user, 'prepare-invite-a');
  assert.equal(accepted.state, 'committed');
  assert.equal(accepted.response.id, f.id);
  assert.deepEqual(await f.service.resolveReceipt(await f.service.authenticate(f.b), 'prepare-invite-a'), { state: 'not_committed' });
});

test('M3D server accepts a standard threefold claim and synchronizes its terminal reason', async t => {
  const f = await roomFixture(t, { timeControl: 'unlimited' });
  const [white, black] = await startMatch(f);
  for (let i = 0; i < 2; i++) {
    for (const [auth, from, to] of [[white, 'g1', 'f3'], [black, 'g8', 'f6'], [white, 'f3', 'g1'], [black, 'f6', 'g8']])
      await f.send(auth, { type: 'move', move: { from, to } });
  }
  const outcome = (await f.send(white, { type: 'claim-draw', kind: 'threefold' })).outcome;
  assert.equal(outcome.winner, null);
  assert.equal(outcome.reason, 'threefold');
  assert.deepEqual((await f.get(black)).outcome, outcome);
});

test('M3D restart reopens persisted chess history, expires prior visits and caps downtime clock loss', async t => {
  const f = await roomFixture(t);
  const [white] = await startMatch(f);
  f.advanceTime(1000);
  await f.send(white, { type: 'move', move: { from: 'e2', to: 'e4' } });
  const before = await f.get(white);
  f.advanceTime(180_000);
  await f.restart();
  const paused = await f.get(white);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.chess.fen, before.chess.fen);
  assert.deepEqual(paused.clock.remainingMs, { w: 599_000, b: 591_000 });
  const event = await f.db.one('SELECT kind FROM room_events WHERE room_id=? ORDER BY version DESC LIMIT 1', [f.id]);
  assert.equal(event.kind, 'service-restart');
  await f.sync();
  assert.equal((await f.get(white)).status, 'running');
  assert.equal((await f.get(white)).chess.moves.length, 1);
});
