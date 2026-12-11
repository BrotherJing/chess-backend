import { loadConfig } from './config';
import { database } from './database';
import { httpServer } from './http';

const config = loadConfig();
const db = database(config.database);
const server = httpServer(() => db.ping());

server.listen(config.port, config.host, () => {
  console.log(`chess-backend 监听 ${config.host}:${config.port}`);
});

db.ping().catch((error: unknown) => {
  console.error('数据库暂不可用', error instanceof Error ? error.message : 'unknown');
});

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`收到 ${signal}，正在关闭服务`);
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
