// Crea las tablas (idempotente)
const fs = require('fs');
const path = require('path');
const { pool } = require('../src/db');

(async () => {
  await pool.query(fs.readFileSync(path.join(__dirname, '..', 'src', 'schema.sql'), 'utf8'));
  console.log('Esquema listo');
  await pool.end();
})().catch(e => { console.error(e); process.exit(1); });
