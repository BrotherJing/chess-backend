import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { ApiError, requireThat, version } from './input';
import { InputError, RuleError } from './shared';
import type { GameService } from './game-service';

async function jsonBody(request: IncomingMessage): Promise<unknown> {
  requireThat(request.headers['content-type']?.split(';')[0] === 'application/json', 415, 'INVALID_INPUT', '请求需要 JSON');
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const part of request) {
    const chunk = part as Buffer;
    size += chunk.length;
    requireThat(size <= 16_384, 413, 'INVALID_INPUT', '请求过大');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown; }
  catch { throw new ApiError(400, 'INVALID_INPUT', 'JSON 无效'); }
}

function reply(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed) return;
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff' });
  response.end(JSON.stringify(body));
}

export function httpServer(service: GameService): Server {
  const started = performance.now();
  let pendingLogins = 0;
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const method = request.method;
      if (method === 'GET' && (url.pathname === '/' || url.pathname === '/health'))
        return reply(response, 200, { ok: true, uptime: Math.round((performance.now() - started) / 1000) });
      if (method === 'GET' && url.pathname === '/ready') {
        try {
          await service.db.ping();
          return reply(response, 200, { ok: true });
        } catch (error) {
          console.error('数据库检查失败', error instanceof Error ? error.message : 'unknown');
          return reply(response, 503, { ok: false, code: 'DATABASE_UNAVAILABLE' });
        }
      }
      if (method === 'POST' && url.pathname === '/v1/session') {
        requireThat(pendingLogins < 16, 429, 'BUSY', '请稍后再试');
        pendingLogins++;
        try { return reply(response, 200, await service.login(await jsonBody(request))); }
        finally { pendingLogins--; }
      }
      const auth = request.headers.authorization;
      const user = await service.authenticate(auth);
      const body = async () => {
        const input = await jsonBody(request);
        await service.authenticate(auth);
        return input;
      };
      if (method === 'PUT' && url.pathname === '/v1/me/role')
        return reply(response, 200, await service.changeRole(user, await body()));
      if (method === 'GET' && url.pathname === '/v1/social')
        return reply(response, 200, await service.socialView(user));
      if (method === 'GET' && url.pathname === '/v1/invitations')
        return reply(response, 200, await service.pendingInvitations(user));
      if (method === 'POST' && url.pathname === '/v1/social')
        return reply(response, 200, await service.manageSocial(user, await body()));
      const archive = /^\/v1\/archives\/([a-f0-9-]{36})$/.exec(url.pathname);
      if (method === 'GET' && archive?.[1])
        return reply(response, 200, await service.requireSocial().archive(user.id, archive[1]));
      if (method === 'GET' && url.pathname === '/v1/me') return reply(response, 200, await service.profile(user));
      if (method === 'PUT' && url.pathname === '/v1/me') return reply(response, 200, await service.completeProfile(auth, await body()));
      if (method === 'GET' && url.pathname === '/v1/game-history') {
        const kind = url.searchParams.get('kind');
        requireThat(kind === 'active' || kind === 'history', 400, 'INVALID_INPUT', '棋局分类不合法');
        return reply(response, 200, await service.gamePage(user, kind, url.searchParams.get('before')));
      }
      if (method === 'GET' && url.pathname === '/v1/games') return reply(response, 200, await service.list(user));
      if (method === 'POST' && url.pathname === '/v1/games') {
        const input = await body();
        return reply(response, 201, await service.create(await service.authenticate(auth), input));
      }
      const game = /^\/v1\/games\/([a-f0-9-]{36})(?:\/(presence|commands|options))?$/.exec(url.pathname);
      if (game?.[1]) {
        const id = game[1];
        if (method === 'POST' && game[2] === 'presence') return reply(response, 200, await service.presence(auth!, id, await body()));
        if (method === 'POST' && game[2] === 'commands') return reply(response, 200, await service.command(auth!, id, await body()));
        if (method === 'GET' && game[2] === 'options') return reply(response, 200, await service.options(
          auth!, id, url.searchParams.get('from') ?? '', version(Number(url.searchParams.get('version') ?? NaN)),
          url.searchParams.get('visit') ?? ''));
        if (method === 'GET' && !game[2]) {
          let snapshot = await service.get(user, id);
          const after = url.searchParams.get('after');
          if (after !== null && version(Number(after)) === snapshot.version) {
            const until = performance.now() + 4000;
            while (!response.destroyed && performance.now() < until) {
              await delay(125);
              if (response.destroyed) return;
              snapshot = await service.get(await service.authenticate(auth), id);
              if (snapshot.version !== Number(after)) break;
            }
          }
          return reply(response, 200, snapshot);
        }
      }
      const invite = /^\/v1\/invites\/([A-Za-z0-9_-]{43})(?:\/(accept|decline|cancel))?$/.exec(url.pathname);
      if (invite?.[1]) {
        const [, key, action] = invite;
        if (method === 'GET' && !action) return reply(response, 200, await service.preview(user, key!));
        if (method === 'POST' && (action === 'accept' || action === 'decline' || action === 'cancel')) {
          const input = await body();
          return reply(response, 200, await service.respond(await service.authenticate(auth), key!, action, input));
        }
      }
      const receipt = /^\/v1\/receipts\/([A-Za-z0-9_-]{12,100})(\/resolve)?$/.exec(url.pathname);
      if (method === 'GET' && receipt?.[1] && !receipt[2]) return reply(response, 200, await service.receipt(user, receipt[1]));
      if (method === 'POST' && receipt?.[1] && receipt[2]) {
        await body();
        return reply(response, 200, await service.resolveReceipt(await service.authenticate(auth), receipt[1]));
      }
      throw new ApiError(404, 'NOT_FOUND', '接口不存在');
    } catch (error) {
      if (error instanceof ApiError) return reply(response, error.status, { code: error.code, message: error.message });
      if (error instanceof RuleError) return reply(response, 409, { code: error.code, message: error.message });
      if (error instanceof InputError) return reply(response, 400, { code: error.code, message: error.message });
      console.error('M3 request failed', error instanceof Error ? error.name : 'unknown');
      reply(response, 500, { code: 'INTERNAL', message: '服务暂时不可用' });
    }
  });
  server.maxConnections = 256;
  return server;
}
