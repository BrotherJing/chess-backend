import { loadConfig } from './config';
import { database } from './database';
import { GameService } from './game-service';
import { httpServer } from './http';
import { wechatIdentity } from './wechat';

async function main(): Promise<void> {
  const config = loadConfig();
  const db = database(config.database);
  await db.migrate();
  await db.run("INSERT IGNORE INTO settings (`key`,value) VALUES ('appid',?)", [config.wechat.appId]);
  const storedApp = await db.one<{ value: string }>("SELECT value FROM settings WHERE `key`='appid'");
  if (storedApp?.value !== config.wechat.appId) {
    console.error('数据库已绑定其他小程序，测试环境请使用独立数据库');
    process.exit(1);
  }
  const storedProduct = await db.one<{ value: string }>("SELECT value FROM settings WHERE `key`='product'");
  if ((storedProduct && storedProduct.value !== config.product) ||
      (!storedProduct && config.product === 'minigame' && await db.one('SELECT 1 AS found FROM rooms LIMIT 1'))) {
    console.error('数据库不属于当前客户端，请使用独立数据库');
    process.exit(1);
  }
  await db.run("INSERT IGNORE INTO settings (`key`,value) VALUES ('product',?)", [config.product]);

  const epoch = Date.now(), started = performance.now();
  const service = new GameService(db, wechatIdentity(config.wechat.appId, config.wechat.secret),
    () => Math.floor(epoch + performance.now() - started), config.product === 'minigame' ? 'm4' : 'm3');
  await service.recoverAfterRestart();
  const server = httpServer(service);
  server.listen(config.port, config.host, () => {
    console.log(`chess-backend 监听 ${config.host}:${config.port}`);
  });
  const timer = setInterval(() => {
    void service.tick().catch((error: unknown) => {
      console.error('M3 maintenance failed', error instanceof Error ? error.name : 'unknown');
    });
  }, 1000);
  server.on('close', () => { clearInterval(timer); });

  let stopping = false;
  async function shutdown(signal: string): Promise<void> {
    if (stopping) return;
    stopping = true;
    console.log(`收到 ${signal}，正在关闭服务`);
    clearInterval(timer);
    server.close();
    server.closeAllConnections();
    try {
      await db.close();
    } catch (error) {
      console.error('关闭数据库连接池失败', error instanceof Error ? error.message : 'unknown');
    }
    process.exit(0);
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

void main().catch((error: unknown) => {
  console.error('服务启动失败', error instanceof Error ? error.message : 'unknown');
  process.exit(1);
});
