import { createServer, type Server, type ServerResponse } from 'node:http';

function reply(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed) return;
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(JSON.stringify(body));
}

export function httpServer(ready: () => Promise<void>): Server {
  const started = performance.now();
  const server = createServer(
    { requestTimeout: 10_000, headersTimeout: 5_000 },
    async (request, response) => {
      try {
        const url = new URL(request.url ?? '/', 'http://localhost');
        const method = request.method;
        if (method === 'GET' && (url.pathname === '/' || url.pathname === '/health'))
          return reply(response, 200, { ok: true, uptime: Math.round((performance.now() - started) / 1000) });
        if (method === 'GET' && url.pathname === '/ready') {
          try {
            await ready();
            return reply(response, 200, { ok: true });
          } catch (error) {
            console.error('数据库检查失败', error instanceof Error ? error.message : 'unknown');
            return reply(response, 503, { ok: false, code: 'DATABASE_UNAVAILABLE' });
          }
        }
        return reply(response, 404, { code: 'NOT_FOUND', message: '接口不存在' });
      } catch (error) {
        console.error('请求处理失败', error instanceof Error ? error.message : 'unknown');
        return reply(response, 500, { code: 'INTERNAL', message: '服务暂时不可用' });
      }
    }
  );
  server.maxConnections = 256;
  return server;
}
