require('dotenv').config();
const { Pool, types } = require('pg');

// DATE como texto 'YYYY-MM-DD' (evita corrimientos de zona horaria) y NUMERIC como número
types.setTypeParser(1082, v => v);
types.setTypeParser(1700, v => (v === null ? null : Number(v)));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
});

module.exports = { pool, query: (q, p) => pool.query(q, p) };
