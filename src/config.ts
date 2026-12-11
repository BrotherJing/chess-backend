export interface DatabaseConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  name: string;
}

export interface Config {
  host: string;
  port: number;
  database: DatabaseConfig;
  wechat: { appId: string; secret: string };
  product: 'minigame' | 'miniprogram';
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error(`缺少环境变量 ${key}`);
  return value;
}

function integer(value: string, key: string, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max)
    throw new Error(`环境变量 ${key} 无效`);
  return parsed;
}

function address(value: string): { host: string; port: number } {
  const first = value.split(/[;,]/, 1)[0]?.trim();
  if (!first) throw new Error('环境变量 MYSQL_ADDRESS 无效');
  const ipv6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(first);
  if (ipv6?.[1]) return { host: ipv6[1], port: ipv6[2] ? integer(ipv6[2], 'MYSQL_ADDRESS', 1, 65535) : 3306 };
  const parts = first.split(':');
  if (parts.length === 1 && parts[0]) return { host: parts[0], port: 3306 };
  if (parts.length === 2 && parts[0] && /^\d+$/.test(parts[1] ?? ''))
    return { host: parts[0], port: integer(parts[1]!, 'MYSQL_ADDRESS', 1, 65535) };
  throw new Error('环境变量 MYSQL_ADDRESS 无效');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const { host, port } = address(required(env, 'MYSQL_ADDRESS'));
  const appId = required(env, 'WECHAT_APP_ID');
  if (!/^wx[a-f0-9]{16}$/i.test(appId)) throw new Error('环境变量 WECHAT_APP_ID 无效');
  const product = env.CHESS_PRODUCT?.trim() || 'minigame';
  if (product !== 'minigame' && product !== 'miniprogram')
    throw new Error('CHESS_PRODUCT 必须为 minigame 或 miniprogram');
  return {
    host: env.M3_HOST?.trim() || '127.0.0.1',
    port: integer(env.M3_PORT?.trim() || env.PORT?.trim() || '80', 'M3_PORT', 1, 65535),
    database: {
      host,
      port,
      user: required(env, 'MYSQL_USERNAME'),
      password: required(env, 'MYSQL_PASSWORD'),
      name: env.MYSQL_DATABASE?.trim() || 'nodejs_demo'
    },
    wechat: { appId, secret: required(env, 'WECHAT_APP_SECRET') },
    product
  };
}
