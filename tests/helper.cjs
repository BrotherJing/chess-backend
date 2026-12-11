const mysql = require('mysql2/promise');
const { database } = require('../.build/database');

const tables = [
  'room_events', 'outcomes', 'receipts', 'relationships', 'active_rooms', 'sessions',
  'm4_archives', 'm4_social_versions', 'm4_reports', 'm4_blocks', 'm4_friends',
  'm4_achievements', 'm4_growth_games', 'm4_private_rooms', 'm4_invite_declines',
  'm4_rooms', 'm4_couple_members', 'm4_couples', 'rooms', 'users', 'settings'
];

function settings(suffix) {
  const name = process.env.TEST_MYSQL_DATABASE || `chess_test_${suffix}`;
  if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error('TEST_MYSQL_DATABASE 只能包含字母、数字和下划线');
  return {
    host: process.env.TEST_MYSQL_HOST || '127.0.0.1',
    port: Number(process.env.TEST_MYSQL_PORT || 3306),
    user: process.env.TEST_MYSQL_USERNAME || 'root',
    password: process.env.TEST_MYSQL_PASSWORD || '',
    name
  };
}

async function open(suffix) {
  const config = settings(suffix);
  const connection = await mysql.createConnection({
    host: config.host, port: config.port, user: config.user, password: config.password
  });
  try {
    await connection.query(`CREATE DATABASE IF NOT EXISTS \`${config.name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  } finally {
    await connection.end();
  }
  const db = database(config);
  await db.migrate();
  return db;
}

async function reset(db) {
  for (const table of tables) await db.run('DELETE FROM `' + table + '`');
}

module.exports = { open, reset };
