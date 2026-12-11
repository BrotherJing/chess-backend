import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import { createPool, type Pool, type PoolConnection, type ResultSetHeader } from 'mysql2/promise';
import type { DatabaseConfig } from './config';
import { ApiError } from './input';

export const randomToken = (): string => randomBytes(32).toString('base64url');
export const hash = (value: string): string => createHash('sha256').update(value).digest('hex');

interface TransactionContext { database: Database; connection: PoolConnection }
const contexts = new AsyncLocalStorage<TransactionContext>();

/**
 * MySQL access layer. Every multi-statement write runs inside transaction(),
 * which serialises writers with a database-scoped named lock because MySQL has
 * no SQLite-style BEGIN IMMEDIATE. Queries issued inside the callback share the
 * locked connection through AsyncLocalStorage.
 */
export class Database {
  readonly pool: Pool;
  private readonly lock: string;

  constructor(config: DatabaseConfig) {
    this.lock = ('chess:' + config.name).slice(0, 64);
    this.pool = createPool({
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      database: config.name,
      charset: 'utf8mb4',
      timezone: 'Z',
      connectionLimit: 5,
      connectTimeout: 5_000,
      enableKeepAlive: true,
      keepAliveInitialDelay: 10_000
    });
  }

  private resource(): Pool | PoolConnection {
    const context = contexts.getStore();
    return context?.database === this ? context.connection : this.pool;
  }

  async one<T>(sql: string, params: readonly unknown[] = []): Promise<T | undefined> {
    const [rows] = await this.resource().query(sql, params as unknown[]);
    return (rows as T[])[0];
  }

  async all<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    const [rows] = await this.resource().query(sql, params as unknown[]);
    return rows as T[];
  }

  /** Returns the affected row count; callers use 0 to detect ignored duplicates. */
  async run(sql: string, params: readonly unknown[] = []): Promise<number> {
    const [result] = await this.resource().query(sql, params as unknown[]);
    return (result as ResultSetHeader).affectedRows;
  }

  async transaction<T>(operation: () => Promise<T>): Promise<T> {
    const current = contexts.getStore();
    if (current) {
      if (current.database !== this) throw new Error('嵌套事务不能切换数据库');
      return operation();
    }
    const connection = await this.pool.getConnection();
    try {
      const [rows] = await connection.query('SELECT GET_LOCK(?, 5) AS acquired', [this.lock]);
      const acquired = Number((rows as Array<{ acquired: number | null }>)[0]?.acquired ?? 0);
      if (acquired !== 1) throw new ApiError(503, 'BUSY', '服务繁忙，请稍后再试');
      try {
        await connection.beginTransaction();
        try {
          const result = await contexts.run({ database: this, connection }, operation);
          await connection.commit();
          return result;
        } catch (error) {
          await connection.rollback();
          throw error;
        }
      } finally {
        await connection.query('SELECT RELEASE_LOCK(?)', [this.lock]).catch(() => undefined);
      }
    } finally {
      connection.release();
    }
  }

  async ping(): Promise<void> {
    const connection = await this.pool.getConnection();
    try {
      await connection.query('SELECT 1');
    } finally {
      connection.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async migrate(): Promise<void> {
    for (const statement of schema) await this.run(statement);
    const column = await this.one<{ total: number }>(
      "SELECT COUNT(*) AS total FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='rooms' AND COLUMN_NAME='deadline'");
    if (Number(column?.total ?? 0) === 0) await this.run('ALTER TABLE rooms ADD COLUMN deadline BIGINT NULL');
    const version = await this.one<{ value: string }>("SELECT value FROM settings WHERE `key`='m4_schema_version'");
    if (version && version.value !== '1') throw new Error('Unsupported m4 schema version');
    await this.run("INSERT IGNORE INTO settings (`key`,value) VALUES ('m4_schema_version','1')");
  }
}

export function database(config: DatabaseConfig): Database {
  return new Database(config);
}

const ascii = 'CHARACTER SET ascii COLLATE ascii_bin';
const id = `CHAR(36) ${ascii}`;

const schema: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS settings (
    \`key\` VARCHAR(64) ${ascii} NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (\`key\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS users (
    id ${id} NOT NULL,
    openid VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    nickname VARCHAR(255) NULL,
    role ENUM('cat','rabbit') NULL,
    version INT NOT NULL DEFAULT 0,
    PRIMARY KEY (id),
    UNIQUE KEY users_openid (openid)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS sessions (
    digest CHAR(64) ${ascii} NOT NULL,
    user_id ${id} NOT NULL,
    expires_at BIGINT NOT NULL,
    PRIMARY KEY (digest),
    UNIQUE KEY sessions_user (user_id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS rooms (
    id ${id} NOT NULL,
    creator ${id} NOT NULL,
    guest ${id} NULL,
    target ${id} NULL,
    invite_key VARCHAR(64) ${ascii} NOT NULL,
    expires_at BIGINT NOT NULL,
    invite_state VARCHAR(16) NOT NULL,
    version INT NOT NULL,
    state LONGTEXT NOT NULL,
    updated_at BIGINT NOT NULL,
    deadline BIGINT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY rooms_invite (invite_key),
    KEY room_creator (creator, updated_at),
    KEY room_guest (guest, updated_at),
    KEY room_deadline (deadline)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS active_rooms (
    user_id ${id} NOT NULL,
    room_id ${id} NOT NULL,
    digest CHAR(64) ${ascii} NOT NULL,
    visit VARCHAR(100) ${ascii} NOT NULL,
    expires_at BIGINT NOT NULL,
    PRIMARY KEY (user_id),
    KEY active_expiry (expires_at)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS relationships (
    cat ${id} NOT NULL,
    rabbit ${id} NOT NULL,
    UNIQUE KEY relationships_cat (cat),
    UNIQUE KEY relationships_rabbit (rabbit)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS receipts (
    user_id ${id} NOT NULL,
    request_id VARCHAR(100) ${ascii} NOT NULL,
    fingerprint VARCHAR(64) ${ascii} NOT NULL,
    response LONGTEXT NOT NULL,
    PRIMARY KEY (user_id, request_id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS outcomes (
    room_id ${id} NOT NULL,
    outcome LONGTEXT NOT NULL,
    PRIMARY KEY (room_id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS room_events (
    room_id ${id} NOT NULL,
    version INT NOT NULL,
    kind VARCHAR(64) ${ascii} NOT NULL,
    at BIGINT NOT NULL,
    status VARCHAR(32) ${ascii} NOT NULL,
    PRIMARY KEY (room_id, version)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS m4_couples (
    id ${id} NOT NULL,
    bound_at BIGINT NOT NULL,
    PRIMARY KEY (id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS m4_couple_members (
    user_id ${id} NOT NULL,
    couple_id ${id} NOT NULL,
    PRIMARY KEY (user_id),
    KEY m4_couple_members_pair (couple_id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS m4_rooms (
    room_id ${id} NOT NULL,
    couple_id ${id} NULL,
    PRIMARY KEY (room_id),
    KEY m4_rooms_couple (couple_id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS m4_invite_declines (
    room_id ${id} NOT NULL,
    user_id ${id} NOT NULL,
    PRIMARY KEY (room_id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS m4_private_rooms (
    room_id ${id} NOT NULL,
    PRIMARY KEY (room_id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS m4_growth_games (
    room_id ${id} NOT NULL,
    couple_id ${id} NOT NULL,
    active_ms BIGINT NOT NULL,
    PRIMARY KEY (room_id),
    KEY m4_growth_pair (couple_id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS m4_achievements (
    couple_id ${id} NOT NULL,
    tier VARCHAR(16) ${ascii} NOT NULL,
    unlocked_at BIGINT NOT NULL,
    room_id ${id} NOT NULL,
    PRIMARY KEY (couple_id, tier),
    KEY m4_achievements_room (room_id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS m4_friends (
    low ${id} NOT NULL,
    high ${id} NOT NULL,
    PRIMARY KEY (low, high)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS m4_blocks (
    owner ${id} NOT NULL,
    peer ${id} NOT NULL,
    PRIMARY KEY (owner, peer)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS m4_reports (
    owner ${id} NOT NULL,
    peer ${id} NOT NULL,
    category VARCHAR(32) ${ascii} NOT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (owner, peer, category)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS m4_social_versions (
    user_id ${id} NOT NULL,
    version INT NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS m4_archives (
    id ${id} NOT NULL,
    owner ${id} NOT NULL,
    ended_at BIGINT NOT NULL,
    status ENUM('pending','retained') NOT NULL,
    games LONGTEXT NOT NULL,
    PRIMARY KEY (id),
    KEY m4_archives_owner (owner)
  ) ENGINE=InnoDB`
];
