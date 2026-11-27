// Migración única del histórico: carga la hoja DATA TELECOM del maestro Excel a PostgreSQL
// Uso: npm run seed -- "ruta/al/DATOS_TELECOM.xlsx" [--reemplazar]
const { pool } = require('../src/db');
const { FIELDS } = require('../src/columns');
const { readMaster } = require('../src/excel');

(async () => {
  const file = process.argv[2];
  if (!file) throw new Error('Indica la ruta del maestro Excel');
  const { rows: [{ n }] } = await pool.query('SELECT count(*)::int n FROM data_telecom');
  if (n && !process.argv.includes('--reemplazar')) throw new Error(`La tabla ya tiene ${n} filas. Usa --reemplazar para volver a cargar el histórico.`);
  console.log('Leyendo', file);
  const rows = await readMaster(file);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (n) await client.query('TRUNCATE data_telecom, cargas RESTART IDENTITY');
    const cols = ['orden', ...FIELDS, 'cid_num', 'origen'];
    for (let i = 0; i < rows.length; i += 400) {
      const chunk = rows.slice(i, i + 400), params = [];
      const values = chunk.map(r => '(' + cols.map(c => { params.push(r[c] ?? null); return '$' + params.length; }).join(',') + ')');
      await client.query(`INSERT INTO data_telecom (${cols.join(',')}) VALUES ${values.join(',')}`, params);
    }
    await client.query('COMMIT');
    console.log(`Histórico cargado: ${rows.length} filas (última fila ${rows[rows.length - 1].orden})`);
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); await pool.end(); }
})().catch(e => { console.error(e.message); process.exit(1); });
