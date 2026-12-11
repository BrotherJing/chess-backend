import { createPool, type Pool } from 'mysql2/promise';
import type { DatabaseConfig } from './config';

export interface Database {
  pool: Pool;
  ping(): Promise<void>;
  close(): Promise<void>;
}

export function database(config: DatabaseConfig): Database {
  const pool = createPool({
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
  return {
    pool,
    async ping() {
      const connection = await pool.getConnection();
      try {
        await connection.query('SELECT 1');
      } finally {
        connection.release();
      }
    },
    async close() {
      await pool.end();
    }
  };
}
